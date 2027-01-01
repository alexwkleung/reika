import type { Tool } from '../types.js';
import { clearBashCommand, execStream, withTreeChanges } from './bash.js';
import { snapshotTree } from './_treediff.js';
import { backgroundRunningPhrase, backgroundStopReceipt } from '../agent/backgroundtasks.js';

// #1174: on by default, REIKA_BACKGROUND_TASK=0 takes this tool out of agent mode's list.
// Read per call like REIKA_ASK, and only ever at session start by the tool list, which is part of
// the round-0 prefix (#69/#81): with the flag off the list is byte-identical.
export function backgroundTaskEnabled(): boolean {
  return process.env.REIKA_BACKGROUND_TASK !== '0';
}

// The same gate as `bash` (clearBashCommand: danger scan, exfil check, approval, sandbox) and the
// same spawn (execStream: both bounds, process-group kill, spill), returning at once. No tree
// snapshot: the model keeps editing while the task runs, so a diff around it would credit the
// model's own edits to the command. No status tool: the result is pushed to the model when it
// finishes (agent/backgroundtasks.ts), because a small model handed a poll calls it every round.
// The description says the turn waits for it: told nothing, one A/B run waited with `sleep 45`.
export const backgroundTaskTool: Tool = {
  name: 'background_task',
  description:
    'Start a long shell command (a full test suite, a slow build) and keep working while it runs. ' +
    'Its output is sent to you when it finishes; do not poll, sleep or start it again. If nothing ' +
    'else is left to do, finish your reply: the turn waits for the result and gives it to you. ' +
    'Use bash for anything quick, and for anything your next step needs the output of.',
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'Shell command to run in the background. Single string, run via /bin/sh.',
      },
    },
    required: ['command'],
  },
  async run(args, ctx) {
    const command = String(args.command ?? '').trim();
    if (!command) return { summary: 'Background task failed: empty command' };
    const tasks = ctx.background;
    if (!tasks) {
      return { summary: `Background task not started: ${command} (not available here; use bash)` };
    }
    const refusal =
      tasks.alreadyRunning(command, ctx.cwd) ?? tasks.sleepRefusal(command) ?? tasks.refusal();
    if (refusal) return { summary: refusal };
    const cleared = await clearBashCommand(command, ctx);
    if ('declined' in cleared) return cleared.declined;
    // No onProgress: the live region belongs to whatever the model does next.
    const snapshot = await snapshotTree(ctx.cwd, command, ctx.sandboxWritePaths);
    const id = tasks.start(command, signal =>
      withTreeChanges(
        execStream(command, { ...ctx, onProgress: undefined, signal }, cleared.sandbox),
        snapshot,
      ),
    );
    return {
      summary: `Started background task ${id}: ${command}`,
      payload:
        `Background task ${id} is running. Its output will be sent to you in a later message ` +
        'when it finishes. Continue with work that does not depend on it.',
    };
  },
};

// #1520: stopping one task. Not a status tool — the model gets the ids from the running-tasks
// ledger (`buildBackgroundTaskLedger`), and this is the one action it can take on them, so a task it
// no longer needs (a watcher, a build that will not end, a run whose answer a later edit made
// moot) does not hold the turn to the ceiling. Only ever offered beside `background_task`.
//
// No approval prompt: it kills a command the model was already allowed to start, which is strictly
// less than starting one. The wording after a kill is as careful as `refusal`'s: the task did not
// fail and its result will not arrive, so a model that reads "stopped" as a red run or as a pending
// one would start it again and spend the round the stop was meant to save.
export const stopBackgroundTaskTool: Tool = {
  name: 'stop_background_task',
  description:
    'Stop a running background task by id when its result is no longer worth waiting for. It is ' +
    'killed, not failed: its output never arrives, so do not start it again unless you still need it.',
  parameters: {
    type: 'object',
    properties: {
      id: {
        type: 'integer',
        description: 'The task id, as the running-tasks ledger names it.',
      },
    },
    required: ['id'],
  },
  async run(args, ctx) {
    const tasks = ctx.background;
    const id = Number(args.id);
    if (!tasks) {
      return {
        summary: `Not stopped: no background tasks run in this turn (asked for task ${String(args.id)})`,
      };
    }
    // What the model can still act on. A task it just stopped stays in the registry until its
    // stream settles, and is left out here: it cannot be stopped again, and named as still running
    // right after "no task 1 is running" (a second stop in the same round) it reads as a contradiction.
    const live = (): { id: number; command: string }[] =>
      tasks.runningList().filter(t => !t.stopping);
    const listing = (): string => backgroundRunningPhrase(live());
    if (!Number.isInteger(id)) {
      return {
        summary: `Not stopped: the task id must be a whole number, got ${String(args.id)}. ${listing()}`,
      };
    }
    const stopped = tasks.stop(id);
    if (!stopped) {
      // Two ways to find nothing to stop: a task this turn (or the user's /bg) already stopped, and
      // an id that never ran. The first still owes the model the rule that a stopped task is not a
      // failed one to re-send; the second, what there is to stop instead.
      const already = tasks.runningList().some(t => t.id === id && t.stopping);
      return {
        summary: already
          ? `Background task ${id} was already stopped: its result will not arrive, and do not start it again unless you still need it.`
          : `Not stopped: no background task ${id} is running. ${listing()}`,
      };
    }
    return {
      summary:
        `Stopped background task ${stopped.id}: ${stopped.command} — killed, not failed; its result ` +
        'will not arrive, and do not start it again unless you still need it.',
      notice: {
        tone: 'info',
        emphasis: 'lead',
        content: backgroundStopReceipt(stopped, 'model'),
      },
    };
  },
};
