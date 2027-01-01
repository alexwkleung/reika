import type { ToolResult } from '../types.js';
import { formatDurationMs } from '../display/format.js';
import { spillResult } from '../tools/_spill.js';
import { maskShellData } from '../tools/_readonly.js';
import { commandRunKey, lastPipelineStart } from '../tools/_runkey.js';
import { PIPEFAIL } from './plantrack.js';

// #1174 (REIKA_BACKGROUND_TASK, default on; `0` is the baseline arm): shell commands the model started with
// `background_task`, for the turn that started them. Per-turn on purpose: a result lands in the
// turn that asked for it, about the same task, with the files still in context — a result that
// arrives a turn later needs a model that can tell a stale failure from the new request. So nothing
// here outlives `runTurn`: the loop holds a turn whose model finishes early (`waitAll`) and kills
// what is left on every other way out (`killAll`).
//
// Shell only. A background model call on a single-slot server takes turns with the parent, and each
// switch evicts the other's KV prefix — a full re-prefill per interleave.

// Two, not more: on a unified-memory machine a build beside the model competes for the memory
// bandwidth decode runs on, and a third is all cost.
export const MAX_RUNNING_BACKGROUND_TASKS = 2;
// A finished task's output reaches the model in a user message, which the fit-to-window cap does
// not truncate and aging never sheds, so it is held to what a pasted URL gets. The end of the run,
// since that is where a test or build puts its verdict; the rest goes to the spill file.
export const BACKGROUND_OUTPUT_CHARS = 4096;
// A `bash` run this long gets SLOW_BASH_FOOTER-style advice in its output. Observed, never
// forecast: with no hint in the prompt the model never picked background_task (0/3 on qwen4), and
// a user who expects autonomy will not say a command is slow.
export const SLOW_BASH_HINT_MS = 30_000;
// REIKA_BACKGROUND_AUTO: the same number, so a run long enough to earn the footer is the one moved.
export const AUTO_BACKGROUND_AFTER_MS = SLOW_BASH_HINT_MS;
// What the moved call hands back of the output so far: enough to show a first failure.
export const MOVED_OUTPUT_CHARS = 2000;

export function backgroundAutoEnabled(): boolean {
  return process.env.REIKA_BACKGROUND_AUTO !== '0';
}

export type FinishedTask = {
  id: number;
  command: string;
  result: ToolResult;
  durationMs: number;
  // Rounds between the launch and the delivery, so the model can tell a run that predates its
  // later edits from one that saw them.
  roundsAgo: number;
};

type RunningTask = {
  id: number;
  command: string;
  startedAt: number;
  startedRound: number;
  controller: AbortController;
  done: Promise<void>;
};

export class BackgroundTasks {
  private nextId = 1;
  private readonly running = new Map<number, RunningTask>();
  private finished: (FinishedTask & { startedRound: number })[] = [];
  // Set by the loop at the top of every round.
  round = 0;
  // Set by the loop while the turn runs: called with how many tasks are running whenever that
  // changes, by either route (launched with the tool, or a slow `bash` the harness moved). Unlike
  // the end-of-round hold, which only exists once the model has stopped, this covers the whole
  // time a task runs, so a front end can stand a chip up while the model is still streaming.
  onRunning?: (running: number) => void;

  // Running and not stopped. A stopped task stays in `running` until its stream settles, seconds
  // later, but its result never arrives: a refusal that counts it tells the model to wait for
  // something that is not coming, and blocks the restart it may have stopped the task for.
  private live(): RunningTask[] {
    return [...this.running.values()].filter(t => !t.controller.signal.aborted);
  }

  private notifyRunning(): void {
    this.onRunning?.(this.running.size);
  }

  constructor(
    private readonly turnSignal?: AbortSignal,
    private readonly maxRunning = MAX_RUNNING_BACKGROUND_TASKS,
  ) {}

  // Asked before the approval prompt, so a launch that cannot run never asks the user to clear it.
  // The directive is stated rather than implied: a refusal that only said "keep working" left the
  // model free to re-send the same command in the next round, paying a round per refusal. Naming
  // the tool and the moment it may be started — the message carrying the results — is what a
  // small model can act on, and it is the moment it also learns whether it still wants it.
  refusal(): string | undefined {
    if (this.turnSignal?.aborted) return 'Background task not started: the turn was stopped.';
    const live = this.live();
    if (live.length < this.maxRunning) return undefined;
    const list = live.map(t => `task ${t.id} (\`${t.command}\`)`).join(', ');
    return (
      `Background task not started: ${live.length} already running (${list}), the most ` +
      'allowed at once — this command is not queued. Do not call background_task for it again: ' +
      'wait for their results, which are sent to you in a later message, then start it if it is ' +
      'still needed. Until then, work on what does not depend on it, or finish your reply — the ' +
      'turn waits for them.'
    );
  }

  // `run` gets the task's own signal: aborted by the turn's ctrl-c and by `killAll`.
  start(command: string, run: (signal: AbortSignal) => Promise<ToolResult>): number {
    const id = this.nextId++;
    const controller = new AbortController();
    const onTurnAbort = (): void => controller.abort();
    this.turnSignal?.addEventListener('abort', onTurnAbort, { once: true });
    const startedAt = Date.now();
    const startedRound = this.round;
    const done = run(controller.signal)
      .catch((err: unknown): ToolResult => ({
        summary: `Bash failed: ${command} (${String(err)})`,
      }))
      .then(result => {
        this.turnSignal?.removeEventListener('abort', onTurnAbort);
        this.running.delete(id);
        this.notifyRunning();
        // A task the harness killed on the way out has nobody left to read its result.
        if (controller.signal.aborted) return;
        this.finished.push({
          id,
          command,
          result,
          durationMs: Date.now() - startedAt,
          roundsAgo: 0,
          startedRound,
        });
      });
    this.running.set(id, { id, command, startedAt, startedRound, controller, done });
    this.notifyRunning();
    return id;
  }

  // REIKA_BACKGROUND_AUTO: run `command` as an ordinary call, and move it here only if it is still
  // running after `afterMs`. A run that finishes first is the call's own result and is never
  // delivered again; a moved one is a task like any other (ledger, delivery, the wait, the kill).
  runOrMove(
    command: string,
    run: (signal: AbortSignal) => Promise<ToolResult>,
    afterMs: number,
  ): Promise<{ result: ToolResult } | { movedId: number }> {
    return new Promise(resolve => {
      const controller = new AbortController();
      const onTurnAbort = (): void => controller.abort();
      this.turnSignal?.addEventListener('abort', onTurnAbort, { once: true });
      const startedAt = Date.now();
      const startedRound = this.round;
      let id: number | undefined;
      let settle!: () => void;
      const done = new Promise<void>(r => (settle = r));
      // Moved synchronously inside the timer, so a run settling in the same tick sees `id` set and
      // is delivered later rather than lost between the two outcomes.
      const timer = setTimeout(() => {
        id = this.nextId++;
        this.running.set(id, { id, command, startedAt, startedRound, controller, done });
        this.notifyRunning();
        resolve({ movedId: id });
      }, afterMs);
      void run(controller.signal)
        .catch((err: unknown): ToolResult => ({
          summary: `Bash failed: ${command} (${String(err)})`,
        }))
        .then(result => {
          clearTimeout(timer);
          this.turnSignal?.removeEventListener('abort', onTurnAbort);
          if (id === undefined) {
            resolve({ result });
            return;
          }
          this.running.delete(id);
          this.notifyRunning();
          if (!controller.signal.aborted) {
            this.finished.push({
              id,
              command,
              result,
              durationMs: Date.now() - startedAt,
              roundsAgo: 0,
              startedRound,
            });
          }
          settle();
        });
    });
  }

  // A command already running here, by either route. Refused at the call rather than asked of the
  // model: with both flags on, qwen4 wrote that it would wait for task 2 and started the same suite
  // again in the same step. `commandRunKey` decides what counts as the same run — the same script
  // written with an output wrapper (`2>&1 | tail -20`), a `cd <cwd> &&` prefix, or another package
  // manager's spelling — and nothing more, so it never refuses a different command that only looks
  // alike (#1519). `cwd` is the project directory, needed to read a `cd … &&` prefix.
  alreadyRunning(command: string, cwd?: string): string | undefined {
    const live = this.live();
    if (live.length === 0) return undefined;
    const key = commandRunKey(command, cwd);
    const same = live.find(t => commandRunKey(t.command, cwd) === key);
    if (!same) return undefined;
    return (
      `Not run: task ${same.id} is already running \`${same.command}\` in the background. ` +
      'Its result is sent to you when it finishes; do not start it again.'
    );
  }

  // A command that only sleeps, while a task runs. The result is pushed, so there is nothing to wait
  // for: with both flags on, inkling ended 3 of 3 runs with `sleep` (twice `sleep 45`, which auto
  // then moved here as a task of its own that held the turn). Only a whole command of sleeps, so a
  // sleep that paces real work (`sleep 5 && gh pr view …`) still runs.
  sleepRefusal(command: string): string | undefined {
    const ids = this.live().map(t => t.id);
    if (ids.length === 0 || !BARE_SLEEP_RE.test(command)) return undefined;
    const which = ids.length === 1 ? `Task ${ids[0]} is` : `Tasks ${ids.join(', ')} are`;
    return (
      `Not run: nothing to wait for. ${which} running in the background, and the result is sent ` +
      'to you when it finishes. Keep working on what does not depend on it; if nothing is left, ' +
      'finish your reply and the turn waits for it.'
    );
  }

  // Whether a run may be moved here at all: the same cap a launch is held to.
  canAdopt(): boolean {
    return !this.turnSignal?.aborted && this.live().length < this.maxRunning;
  }

  runningCount(): number {
    return this.running.size;
  }

  hasFinished(): boolean {
    return this.finished.length > 0;
  }

  // What is running right now, oldest first. `stopping` marks a task that was stopped (`stop`,
  // `killAll`) and whose stream has not settled yet: it is still waited for, but nothing more will
  // happen to it — no result, nothing left to stop — so a list of what the model or the user can
  // still act on leaves it out.
  runningList(
    now = Date.now(),
  ): { id: number; command: string; elapsedMs: number; stopping: boolean }[] {
    return [...this.running.values()].map(t => ({
      id: t.id,
      command: t.command,
      elapsedMs: now - t.startedAt,
      stopping: t.controller.signal.aborted,
    }));
  }

  takeFinished(): FinishedTask[] {
    const taken = this.finished.map(({ startedRound, ...t }) => ({
      ...t,
      roundsAgo: this.round - startedRound,
    }));
    this.finished = [];
    return taken;
  }

  // Resolves when every running task has settled. Each one is bounded by bash's own ceiling and
  // idle limit, and the turn's abort reaches it through the task's signal, so this cannot hang.
  async waitAll(): Promise<void> {
    await Promise.all([...this.running.values()].map(t => t.done));
  }

  // Stops one task by id, and returns what it stopped for the receipt (#1520). The task is killed,
  // not failed: its result is never pushed to `finished` (its signal is aborted, which `start`
  // checks), so nothing is delivered for it and it does not count as finished. Undefined when the
  // id is not running — an unknown id, or one already stopped; `runningList` tells the two apart,
  // since a stopped task stays listed with `stopping: true` until its stream settles.
  stop(id: number): { id: number; command: string } | undefined {
    const t = this.running.get(id);
    if (!t || t.controller.signal.aborted) return undefined;
    t.controller.abort();
    return { id: t.id, command: t.command };
  }

  // Stops everything still running and returns what was stopped, for the user's receipt.
  // A task the turn's ctrl-c already stopped is not listed: the user stopped it and knows.
  killAll(): { id: number; command: string }[] {
    const live = this.live();
    for (const t of live) t.controller.abort();
    return live.map(t => ({ id: t.id, command: t.command }));
  }
}

// The model's copy of what is still running, in the regenerated suffix (or the trailing note), so a
// task whose launch has aged out of the window is not forgotten — and not started a second time.
// `canStop` names the stop tool (#1520), the way the slow-bash footer names background_task: a
// registry can exist without the tool being offered (REIKA_BACKGROUND_TASK=0 with the auto route
// on), and a ledger naming a tool the turn does not have is worse than one that says nothing.
export function buildBackgroundTaskLedger(
  running: { id: number; command: string; elapsedMs: number; stopping?: boolean }[],
  canStop = false,
): string | undefined {
  const live = running.filter(t => !t.stopping);
  if (live.length === 0) return undefined;
  return [
    'Background tasks still running (auto-generated — not user input):',
    ...live.map(t => `- task ${t.id}: \`${t.command}\` (running ${formatDurationMs(t.elapsedMs)})`),
    'Their results arrive in a later message when they finish. Keep working on what does not ' +
      'depend on them; do not start them again or wait for them.' +
      (canStop
        ? ' To stop one you no longer need, call stop_background_task with its task id.'
        : ''),
  ].join('\n');
}

// The harness message that hands finished tasks to the model. The output is the END of the run,
// capped (see BACKGROUND_OUTPUT_CHARS), with the whole of it in a spill file when it is longer.
export async function formatBackgroundResults(finished: FinishedTask[]): Promise<string> {
  const parts = ['Background task results (auto-generated — not user input):'];
  for (const t of finished) {
    // Neutral on purpose: whether anything changed since the launch is not known here, and the
    // first A/B's "edits made since are not in this run" was false on a run with no edits since.
    const when =
      t.roundsAgo > 0
        ? ` It started ${t.roundsAgo} round${t.roundsAgo === 1 ? '' : 's'} ago, so it ran against the files as they were then.`
        : '';
    parts.push(
      `\nTask ${t.id} finished after ${formatDurationMs(t.durationMs)}.${when} ${t.result.summary}`,
    );
    parts.push(await cappedOutput(t.result.payload ?? ''));
  }
  return parts.join('\n');
}

async function cappedOutput(payload: string): Promise<string> {
  if (payload.length <= BACKGROUND_OUTPUT_CHARS) return payload || '(no output)';
  const tail = payload.slice(-BACKGROUND_OUTPUT_CHARS);
  const cut = tail.indexOf('\n');
  const kept = cut >= 0 && cut < tail.length - 1 ? tail.slice(cut + 1) : tail;
  const ref = await spillResult('bgtask', payload);
  const marker = ref
    ? `…(earlier output omitted; the full output is saved at ${ref.path} — read it if you need more)`
    : '…(earlier output omitted)';
  return `${marker}\n${kept}`;
}

// Whether a run's `exit 0` is the last command of a pipeline's status rather than the run's own
// verdict (#1447): `npx vitest run | tail -20` reports `tail`'s 0 when the tests failed. The shell
// gives the pipeline's real status only under `pipefail`, so without it there is nothing to claim
// and the receipt leaves the status out — as a `bash` row does for a zero. A non-zero status is
// still the pipeline's own, so it is shown as ever.
function pipedSuccess(command: string): boolean {
  const masked = maskShellData(command);
  // Not `pipesOutput`, which stops at a `)`: `(cd web && npm test) | tail` is piped past its subshell.
  return !PIPEFAIL.test(masked) && masked.slice(lastPipelineStart(masked)).includes('|');
}

// The user's one-line receipt for a finished task. Its output is the model's; the user sees how it
// ended.
export function backgroundReceipt(t: FinishedTask): string {
  const exit = t.result.exitCode;
  const status =
    exit === undefined
      ? ''
      : exit === 0
        ? pipedSuccess(t.command)
          ? ''
          : 'exit 0, '
        : exit === null
          ? 'killed, '
          : `exit ${exit}, `;
  const files = t.result.changes?.files.map(f => f.path) ?? [];
  const more = Math.max(0, files.length - 3) + (t.result.changes?.more ?? 0);
  const changed = files.length
    ? `; changed ${files.slice(0, 3).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
    : '';
  return `Background task ${t.id} finished: ${t.command} (${status}${formatDurationMs(t.durationMs)}${changed})`;
}

// The user's one-line receipt for a task that was stopped rather than finished (#1520). Two
// spellings because who stopped it is the whole difference to the reader: the model dropping a task
// it no longer needs is news, and the user's own /bg is not. Killed, never "failed" — nothing about
// the command is known, and its result will never arrive, so nothing is delivered for it.
export function backgroundStopReceipt(
  t: { id: number; command: string },
  by: 'user' | 'model',
): string {
  return by === 'user'
    ? `Background task ${t.id} stopped by you: ${t.command} (the turn continues).`
    : `Background task ${t.id} stopped: ${t.command} (the model stopped it).`;
}

// What a stop found instead of its task: the tasks that can still be acted on, for the model's tool
// result and the user's /bg alike. A stopped task still settling is the caller's to leave out — it
// cannot be stopped again, and named beside "no task 4 is running" it reads as a contradiction.
export function backgroundRunningPhrase(running: { id: number; command: string }[]): string {
  return running.length === 0
    ? 'No background tasks are running.'
    : `Still running: ${running.map(t => `task ${t.id} (\`${t.command}\`)`).join(', ')}.`;
}

// /bg's half of a stop: every task with no argument, one with its id. Anything else stops nothing:
// dropping the argument would kill the task the user meant to keep.
export function stopBackgroundForUser(
  tasks: BackgroundTasks | null,
  args: string,
): { stopped: { id: number; command: string }[] } | { refused: string } {
  const arg = args.trim();
  const running = tasks?.runningList() ?? [];
  const listing = backgroundRunningPhrase(running.filter(t => !t.stopping));
  // After a ` — `, which ends the words the front ends tint (`noticeLead`).
  const detail = listing[0]!.toLowerCase() + listing.slice(1);
  if (arg === '') {
    const stopped = tasks?.killAll() ?? [];
    return stopped.length > 0 ? { stopped } : { refused: listing };
  }
  if (!/^\d+$/.test(arg)) {
    return { refused: `/bg takes one task id, or none for all — ${detail}` };
  }
  const id = Number(arg);
  const one = tasks?.stop(id);
  if (one) return { stopped: [one] };
  return {
    refused: running.some(t => t.id === id)
      ? `Background task ${id} was already stopped — its result will not arrive.`
      : `Background task ${id} is not running — ${detail}`,
  };
}

// The line under a slow `bash` result while background_task is offered. In the payload, never the
// summary: the summary feeds the repeat detector and survives aging, where this is advice for the
// next decision only — usually the confirming rerun the same turn.
export function slowBashFooter(durationMs: number): string {
  return (
    `\n[This command took ${formatDurationMs(durationMs)}. If you run it again while there is other ` +
    'work to do, background_task runs it without blocking you.]'
  );
}

// The result of a `bash` call the harness moved to the background. Says plainly that the verdict
// is not known: the failure this arm is measured on is a small model reporting a result it never saw.
export function movedToBackgroundResult(
  command: string,
  id: number,
  afterMs: number,
  outputSoFar: string,
): ToolResult {
  const tail =
    outputSoFar.length > MOVED_OUTPUT_CHARS
      ? `…(earlier output omitted)\n${outputSoFar.slice(-MOVED_OUTPUT_CHARS)}`
      : outputSoFar;
  return {
    summary: `Moved to background: ${command} (still running after ${formatDurationMs(afterMs)}, task ${id})`,
    payload: [
      tail.trim() ? `Output so far:\n${tail}` : 'No output so far.',
      '',
      `[Still running after ${formatDurationMs(afterMs)}, so it now runs in the background as ` +
        `task ${id}. Its result is not known yet: do not report it or act as if you have seen it. ` +
        'It is sent to you when it finishes. Keep working on what does not depend on it; if ' +
        'nothing is left, finish your reply and the turn waits for the result.]',
    ].join('\n'),
  };
}

const BARE_SLEEP_RE = /^\s*sleep\s+[\d.]+[smhd]?(\s*(;|&&)\s*sleep\s+[\d.]+[smhd]?)*\s*;?\s*$/;
