import { spawn } from 'node:child_process';
import type { Tool, ToolContext, ToolResult } from '../types.js';
import { debugLog } from '../debug.js';
import { commandTail } from '../display/commandtail.js';
import { buildCappedFooter, buildSpillFooter, spillEnabled, spillResult } from './_spill.js';
import { detectDangerousPatterns } from './_danger.js';
import { scanHeredocs, heredocSubstitutionMisparse } from './_heredoc.js';
import { remoteUrlRisk } from './_exfil.js';
import { declineSummary } from '../approval.js';
import {
  broadWorkdirNotice,
  isBroadWorkdir,
  networkAllowedFor,
  sandboxArgv,
  sandboxFooter,
  sandboxNotice,
  sandboxPlan,
  refusedWriteLine,
  isGitMetadataRefusal,
  type SandboxOptions,
} from './_sandbox.js';
import { commandEnv } from './_commandenv.js';
import { recordCapped } from './_spillstats.js';
import { GH_PLAN_READ_LIST, READ_ONLY_COMMAND_LIST, isProvablyReadOnly } from './_readonly.js';
import { withNewWorktreeNote } from './_newworktree.js';
import { type TreeSnapshot, changesSince, snapshotTree } from './_treediff.js';
import {
  AUTO_BACKGROUND_AFTER_MS,
  MOVED_OUTPUT_CHARS,
  SLOW_BASH_HINT_MS,
  backgroundAutoEnabled,
  movedToBackgroundResult,
  slowBashFooter,
} from '../agent/backgroundtasks.js';

// Two bounds, because "long-running" and "stuck" are different shapes (#408). A build or a test
// suite keeps writing for as long as it runs; a command the model should never have started — a
// dev server, `tail -f`, a prompt waiting on stdin — goes silent. So the absolute ceiling is sized
// for real work, and the idle bound is what actually catches the stuck class. Idle equals the old
// absolute default on purpose: anything that finished under it still does. Zero disables either.
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_IDLE_MS = 5 * 60_000;
// After SIGTERM to the group, how long a holdout gets before SIGKILL.
const KILL_GRACE_MS = 2_000;
// After that SIGKILL, how long a killed run waits for its pipes to close before the promise is
// settled anyway: only a process that left the group still holds them (see `stop`).
const DRAIN_GRACE_MS = 500;
const MAX_PAYLOAD_BYTES = 64 * 1024;
// Retained for the UI chip's last-lines view (display/commandtail.ts). Larger than OUTPUT_TAIL_BYTES so the slice to 10
// lines always has enough to work with even when lines are long, and small enough to be free.
const UI_TAIL_BYTES = 4 * 1024;
// How much output the spill buffer retains. Big enough that an ordinary build or test run spills
// complete; small enough that a runaway `yes` can't grow the process without bound. Only the
// retained window is held — the drain itself never stops, which is the whole point.
const SPILL_MAX_BYTES = 4 * 1024 * 1024;

export const bashTool: Tool = {
  name: 'bash',
  description:
    'Execute a shell command in the working directory. Prefer the dedicated tools (read, grep, edit, write, list) when they fit; use bash for build, test, lint, git/gh, and similar workflows.',
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'Shell command to execute. Single string, run via /bin/sh.',
      },
    },
    required: ['command'],
  },
  async run(args, ctx) {
    const command = String(args.command ?? '').trim();
    if (!command) return { summary: 'Bash failed: empty command' };

    // The same command already running in the background (#1174) is refused before approval, as
    // background_task refuses it: a second copy only competes with the first for the machine.
    const duplicate =
      ctx.background?.alreadyRunning(command, ctx.cwd) ?? ctx.background?.sleepRefusal(command);
    if (duplicate) return { summary: duplicate };
    // macOS `/bin/sh` (bash 3.2) would mis-parse this one (#446), so it is refused here and not
    // after `clearBashCommand`: an approval modal for a command that cannot run as written is its
    // own small lie, and under `bypass` there is no modal to be wrong about it — the mangle would
    // just happen. The refusal carries the same remedy the after-the-fact hint does.
    const misparse = heredocSubstitutionRefusal(command);
    if (misparse) return { summary: misparse };
    const cleared = await clearBashCommand(command, ctx);
    if ('declined' in cleared) return cleared.declined;
    const { sandbox } = cleared;

    // Bracket the run with a working-tree snapshot so an edit made through the shell (`sed -i`, a
    // heredoc, a formatter) gets the same visual diff the edit tool gives (#278). Both halves run
    // in the dispatch gap, off the model's clock, and fail open.
    const snapshot = await snapshotTree(ctx.cwd, command, ctx.sandboxWritePaths);
    const started = Date.now();
    const outcome = await runMaybeMoved(command, ctx, sandbox, snapshot);
    if ('moved' in outcome) return outcome.moved;
    const result = withSlowRunFooter(outcome.result, Date.now() - started, ctx);
    if (!snapshot) return result;
    // Without a repo the detector is the command text, which sees far less. Said once per cwd, on
    // the first shell command there, so the narrower coverage is stated before it's discovered —
    // and never in the model's context, where it could act on none of it.
    //
    // Joined to the sandbox receipt rather than replacing it: on the first command in a non-repo cwd
    // both fire, and picking one would silently drop the other — a fresh directory is exactly where
    // that happens, and it was dropping the sandbox line in the tests below. Only the first command
    // carries this line, so the concatenation cannot accumulate over a session.
    const noRepo = snapshot.root === null && !noRepoNoticed.has(ctx.cwd);
    if (noRepo) noRepoNoticed.add(ctx.cwd);
    const notice = noRepo
      ? {
          tone: result.notice?.tone ?? ('info' as const),
          content: [result.notice?.content, NO_REPO_NOTICE].filter(Boolean).join('\n'),
        }
      : result.notice;
    const { notice: _drop, ...rest } = result;
    return { ...rest, ...(notice ? { notice } : {}) };
  },
};

// REIKA_BACKGROUND_AUTO (#1174): a command still running past the threshold is moved to the turn's
// background tasks and the call returns at once, so a shell-first model that never picks
// background_task is not held by its first slow run either. At the task cap, or with no task
// registry, it runs as it always has. Output streams to the live region only while it is the call's.
async function runMaybeMoved(
  command: string,
  ctx: ToolContext,
  sandbox: SandboxRequest | undefined,
  snapshot: TreeSnapshot | null,
): Promise<{ result: ToolResult } | { moved: ToolResult }> {
  const tasks = ctx.background;
  if (!backgroundAutoEnabled() || !tasks?.canAdopt()) {
    const run = withNewWorktreeNote(command, ctx, () => execStream(command, ctx, sandbox));
    return { result: await withTreeChanges(run, snapshot) };
  }
  let output = '';
  let foreground = true;
  const onProgress = (chunk: string): void => {
    output += chunk;
    if (output.length > MOVED_OUTPUT_CHARS * 4) output = output.slice(-MOVED_OUTPUT_CHARS * 2);
    if (foreground) ctx.onProgress?.(chunk);
  };
  const outcome = await tasks.runOrMove(
    command,
    signal =>
      withTreeChanges(
        withNewWorktreeNote(command, ctx, () =>
          execStream(command, { ...ctx, onProgress, signal }, sandbox),
        ),
        snapshot,
      ),
    AUTO_BACKGROUND_AFTER_MS,
  );
  if ('result' in outcome) return outcome;
  foreground = false;
  return {
    moved: movedToBackgroundResult(command, outcome.movedId, AUTO_BACKGROUND_AFTER_MS, output),
  };
}

// The tree diff is taken when the command ends, not when the call returns: a run moved to the
// background (or started there) may write files long after its call came back (#1174).
export async function withTreeChanges(
  run: Promise<ToolResult>,
  snapshot: TreeSnapshot | null,
): Promise<ToolResult> {
  const result = await run;
  if (!snapshot) return result;
  // Display only, so a diff that throws must not turn a command that worked into a failed one.
  const changes = await changesSince(snapshot).catch((err: unknown) => {
    debugLog(`tree-diff failed: ${String(err)}`);
    return null;
  });
  return changes ? { ...result, changes } : result;
}

// Only where background_task is offered (`ctx.background`, #1174), and only for a run that finished:
// a killed command is not one to start again, in the background or otherwise.
export function withSlowRunFooter(
  result: ToolResult,
  durationMs: number,
  ctx: ToolContext,
): ToolResult {
  if (!ctx.background || !ctx.toolNames?.has('background_task')) return result;
  if (durationMs < SLOW_BASH_HINT_MS) return result;
  if (!result.summary.startsWith('Ran: ') || result.payload === undefined) return result;
  return { ...result, payload: result.payload + slowBashFooter(durationMs) };
}

// What every shell command passes before it runs, whether `bash` waits for it or `background_task`
// does not (#1174): one gate, so the two cannot disagree about what prompts or what is sandboxed.
export async function clearBashCommand(
  command: string,
  ctx: ToolContext,
): Promise<{ declined: ToolResult } | { sandbox: SandboxRequest | undefined }> {
  // The danger scan runs whether or not there is a modal to raise, because it decides two things
  // now, not one: whether to *ask*, and whether the command runs sandboxed (#163). Hoisted out of
  // the conditional it used to sit in — under `bypass` `requestApproval` is undefined, so the scan
  // never ran, and a sandbox keyed on it would have covered nothing in exactly the autonomous
  // configuration this exists for. The signal was always computed one line before the prompt; this
  // is the same signal feeding both decisions, not a second classifier.
  const warnings = detectDangerousPatterns(command, ctx.cwd);
  // A git/gh command keeps the network unprompted (`networkAllowedFor`), so a remote the model
  // was never handed is the fetch guard's leak shape by another road (#550). Joining the warnings
  // is the whole mechanism: it prompts under `safe`, and under `bypass` a flagged command never
  // gets the network allow. `hf` is in the allow list too, but it names a repo id rather than a
  // URL, so the extraction below (`_exfil.ts`'s NETWORK_SEGMENT_RE) has nothing to read there.
  const remote = networkAllowedFor(command)
    ? remoteUrlRisk(command, ctx.sourcedUrls?.())
    : undefined;
  if (remote) warnings.push(remote);
  if (ctx.requestApproval) {
    const ok = await ctx.requestApproval({
      tool: 'bash',
      subject: ctx.cwd,
      preview: command,
      warnings: warnings.length > 0 ? warnings : undefined,
    });
    if (!ok) return { declined: { summary: declineSummary('Bash', `: ${command}`, ctx) } };
  }
  return { sandbox: decideSandbox(command, warnings, ctx) };
}

/**
 * Which commands run sandboxed, and with what (#163). One sentence: a flagged command a human just
 * cleared runs unsandboxed; everything else runs sandboxed. The flagged-and-cleared shape is the
 * only one that needs unbounded network and writes (`npm install`, `git push`, `curl | sh` — all in
 * the danger patterns), and it is exactly the one somebody looked at, which is why there is no
 * proxy layer and no package-manager allowlist here.
 *
 * "A human cleared it" is `flagged && requestApproval defined`: a flagged command forces the prompt
 * in every mode that has one (`warnings` pierces the session toggle), so if the gate existed and
 * we got past it, a human answered. The tool cannot tell a click from an auto-approval otherwise,
 * so a CLEAN command confirmed under `off` still runs sandboxed — the human saw the command's text,
 * not what the script it runs will do, and the sandbox costs it nothing it was cleared for. Under
 * `bypass` `requestApproval` is undefined and everything is sandboxed, which is the point.
 *
 * Network is decided per command (`networkAllowedFor`): an UNFLAGGED `gh`/`git`/`hf` read pipeline
 * keeps it, the rest is denied past loopback. Unflagged matters under `bypass`, where a flagged `git
 * push` or `gh pr create` reaches this sandboxed: it is outward-facing with nobody looking, so it
 * keeps the deny and the footer tells the model to ask. `ctx.sandbox === false` is REIKA_SANDBOX=0,
 * the escape hatch for a run that is measuring something about bash behavior and needs the old world
 * back.
 */
export function decideSandbox(
  command: string,
  warnings: string[],
  ctx: Pick<ToolContext, 'requestApproval' | 'sandbox' | 'sandboxWritePaths'>,
): SandboxRequest | undefined {
  if (ctx.sandbox === false) return undefined;
  const flagged = warnings.length > 0;
  if (flagged && ctx.requestApproval !== undefined) return undefined;
  const network = !flagged && networkAllowedFor(command);
  return ctx.sandboxWritePaths?.length
    ? { network, writePaths: ctx.sandboxWritePaths }
    : { network };
}

export type SandboxRequest = SandboxOptions;

// Minimal mode's bash (#391). The same tool with the same behavior — only the description differs,
// because the default one opens by telling the model to "prefer the dedicated tools (read, grep,
// edit, write, list) when they fit" and in minimal mode none of those exist. That sentence rides
// the prefix on EVERY round, so it is a worse phantom pointer than the withdrawal directive's:
// that one only appears once a loop is active, this one is in front of the model from round 0.
//
// It replaces the steer rather than just deleting it. The default description's real job is
// routing — when to reach for the shell instead of something else — and in a one-tool mode the
// equivalent job is telling the model this IS the whole surface, so it doesn't spend a round
// discovering that by calling something absent. Named commands rather than a bare "you only have
// bash": a weak model handed a shell and no project context needs somewhere concrete to start,
// and these are the shapes the harness can see (tools/_writetargets.ts) when they mutate.
export const minimalBashTool: Tool = {
  ...bashTool,
  description:
    'Execute a shell command in the working directory. This is your only tool: everything — ' +
    'reading files (cat, sed -n), searching (grep, find), editing (a heredoc, sed -i, or a ' +
    'redirect), building, testing, and git — goes through it. Single string, run via /bin/sh.',
};

// Grind mode (#556). The default description steers toward grep/write/list, none of which grind
// offers, and a steer at a missing tool is the #377 phantom pointer. Names what the shell is FOR
// here — the verification steps the grind prompt asks for run through it.
export const grindBashTool: Tool = {
  ...bashTool,
  description:
    'Execute a shell command in the working directory. Use it for searching (grep, find), ' +
    'building, running tests, running quick checks you write, git, and anything read and edit do ' +
    'not cover. Single string, run via /bin/sh.',
};

const noRepoNoticed = new Set<string>();
const NO_REPO_NOTICE =
  'Not a git repo — a shell edit here shows a diff only for files the command names directly ' +
  '(redirects, sed -i, tee, cp/mv, rm); a formatter or script writing elsewhere shows nothing.';

// Plan mode's bash (#109). The same tool, admitted only for commands `isProvablyReadOnly` can PROVE
// read-only — so plan mode gains the inspection a pipeline expresses (`grep … | head`, `find`, `wc`)
// without gaining a way to mutate the repo. Keeps `name: 'bash'`, so the model needs no second
// dialect and the plan-progress command matching still keys on it, and delegates the run itself so
// spill and timeout behave identically.
//
// A refusal is an ordinary result, not an error: a small model recovers from a stated rule far better
// than from a tool that silently isn't there. It names the rule and the way out but NOT the allowlist
// — that already rides every request in the description above, and a refused model tends to retry, so
// restating 141 chars of it per refusal buys nothing and crowds a small window (cf. the loop's
// WITHDRAWAL_DIRECTIVE, which carries no content for the same reason).
export const readOnlyBashTool: Tool = {
  ...bashTool,
  description:
    'Execute a READ-ONLY shell command in the working directory. Only inspection commands run: ' +
    `${READ_ONLY_COMMAND_LIST}; GitHub reads: ${GH_PLAN_READ_LIST}; sed range prints ` +
    "(sed -n '10,40p' f, sed -n '/start/,/end/p' f); and pipelines of them. Anything that can " +
    'write or run something else is refused — redirection to a file (>), command substitution ' +
    '($(…)), awk, any other sed script, and any command not on that list. Use it for inspection ' +
    'the read/grep/glob/list tools cannot express.',
  async run(args, ctx) {
    const command = String(args.command ?? '').trim();
    if (!command) return { summary: 'Bash failed: empty command' };
    if (!isProvablyReadOnly(command)) {
      return {
        summary:
          `Bash refused (read-only mode): ${command}. It could write or run something off the ` +
          'read-only list. Use read/grep/glob/list, or rewrite it as a read-only pipeline.',
      };
    }
    // Plan mode never prompts, so a `gh api` at a remote the model built is refused rather than
    // asked about (#550) — the same leak shape agent mode stops to confirm.
    const remote = networkAllowedFor(command)
      ? remoteUrlRisk(command, ctx.sourcedUrls?.())
      : undefined;
    if (remote) {
      return {
        summary: `Bash refused (read-only mode): ${command}. ${remote}. Use a link you were given.`,
      };
    }
    // No approval prompt, deliberately. `off` is documented as "confirm every MUTATING action"
    // (types.ts AutoApproveMode), and the classifier above has just proved this command mutates
    // nothing — while plan mode's other four tools read arbitrary paths with no prompt at all.
    // Prompting only for bash would gate a capability `read` already has, and would train the user
    // to approve bash modals reflexively, weakening the prompt in agent mode where it carries the
    // real decision. The command still renders its chip in scrollback, so nothing runs unseen.
    // Straight to execStream: a command just proved read-only has no tree diff to take. Sandboxed
    // like any other unprompted command (#163) — the classifier is the guarantee plan mode makes,
    // and the kernel backing it costs nothing.
    return execStream(command, ctx, decideSandbox(command, [], ctx));
  },
};

// A bounded tail of a stream: push every chunk, retain roughly the last `max` bytes. This is what
// lets bash spill without restructuring the drain — the process keeps writing at full speed and
// only the retained window is capped, so the end of a long run survives instead of the start.
//
// Chunk-granular, not byte-exact: whole chunks are dropped off the front, and the window is only
// trimmed while it would still hold `max` bytes without the front one. So it retains between `max`
// and `max` + one chunk (~64KB against a 4MB budget, under 2% slop) and never drops the only chunk
// it has. Slicing strings on every read would buy exactness nobody can use — the boundary is
// arbitrary either way, since a chunk edge is not a line edge.
export class TailWindow {
  private chunks: string[] = [];
  bytes = 0;

  constructor(private readonly max: number) {}

  push(text: string): void {
    this.chunks.push(text);
    this.bytes += text.length;
    while (this.chunks.length > 1 && this.bytes - this.chunks[0].length >= this.max) {
      this.bytes -= this.chunks.shift()!.length;
    }
  }

  text(): string {
    return this.chunks.join('');
  }
}

// Process groups still running, so a reika exit takes them along: `detached` puts each command in
// its own group (that is what makes the kill below reach the whole pipeline), and a group of its own
// is one the terminal's hangup no longer sweeps up.
const liveGroups = new Set<number>();
// How long a group still alive at exit gets between SIGTERM and SIGKILL. The `exit` hook cannot
// await, so the grace is a blocking wait, and it only runs when something is still in `liveGroups`
// — an ordinary exit pays nothing. Without the follow-up a child that ignores SIGTERM outlives
// reika: `detached` keeps it out of the terminal's hangup, and a SIGKILLed reika runs no hook at
// all, so this is the one sweep that does happen.
export const EXIT_KILL_GRACE_MS = 200;
function signalGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    // Already gone.
  }
}
// Whether any process is left in the group: the leader may have exited while a child it forked is
// still in it, and `kill(-pgid, 0)` succeeds as long as one is.
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}
// What the `exit` hook runs, exported because the hook itself cannot be waited on in a test.
export function sweepLiveGroups(graceMs = EXIT_KILL_GRACE_MS): void {
  if (liveGroups.size === 0) return;
  const live = [...liveGroups];
  for (const pid of live) signalGroup(pid, 'SIGTERM');
  // Synchronous on purpose: an 'exit' listener runs once the event loop has stopped, so a timer
  // armed there never fires. Atomics.wait is the only sleep available at that point.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, graceMs);
  for (const pid of live) if (groupAlive(pid)) signalGroup(pid, 'SIGKILL');
}
process.once('exit', () => sweepLiveGroups());

type StopReason = 'ceiling' | 'idle' | 'abort';

export type ExecContext = Pick<
  ToolContext,
  | 'cwd'
  | 'onProgress'
  | 'bashTimeoutMs'
  | 'bashIdleMs'
  | 'signal'
  | 'toolNames'
  | 'requestApproval'
  | 'unattended'
>;

// The cwds whose sandbox receipt has been shown. The confinement is a property of the session, so
// it is said once per cwd (the `/cd` boundary), the way the no-repo notice is — a line under every
// chip repeating the command the chip already shows doubled the scrollback. Exported for tests.
export const sandboxNoticed = new Set<string>();
// The cwds where a refused write has been reported to the user. The model's footer says "don't
// fight it"; this line is where the user learns the flag exists — once, since a Go or Gradle build
// that needs a home-dir path will refuse on every command until they act on it.
const sandboxDenialNoticed = new Set<string>();

/** The user's line for a refused write. Git metadata stays refused inside an allowed path (#706),
 *  so naming REIKA_SANDBOX_WRITE_PATHS there would send the user to a setting that cannot help.
 *  The git line leads with a label before the em dash, like `broadWorkdirNotice`: the warn notice
 *  tints only the text before it, and "The sandbox refused a write to git metadata (see the command
 *  output):" was past NOTICE_LEAD_MAX, so the line had no lead to tint at all. */
export function sandboxDenialNotice(refusedLine: string): string {
  if (isGitMetadataRefusal(refusedLine)) {
    return (
      'Sandbox refused a git metadata write — a repo’s config or hooks, or creating a repo, stays ' +
      'refused even under REIKA_SANDBOX_WRITE_PATHS. Run that command yourself, or REIKA_SANDBOX=0 ' +
      'turns the sandbox off.'
    );
  }
  return (
    'The sandbox refused a write to a path it does not allow (see the command output). If this ' +
    'project needs a path, add it to REIKA_SANDBOX_WRITE_PATHS; REIKA_SANDBOX=0 turns the sandbox off.'
  );
}

export function execStream(
  command: string,
  ctx: ExecContext,
  sandbox?: SandboxRequest,
): Promise<ToolResult> {
  const timeoutMs = ctx.bashTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const idleMs = ctx.bashIdleMs ?? DEFAULT_IDLE_MS;
  // Resolved before the promise so a profile that cannot be built degrades to today's behavior
  // rather than to a failed command. `sandboxPlan` returns a reason instead of args on every
  // platform that isn't macOS (bubblewrap's `--unshare-net` gives the child its own loopback, so a
  // sandboxed command could not reach the host's model server — the issue's "Linux is a real second
  // project"). There the reason is expected and gets no notice; on macOS it is a machine fault the
  // user should hear about.
  const plan = sandbox ? sandboxPlan(ctx.cwd, sandbox) : undefined;
  const argv = plan ? sandboxArgv(plan, command) : undefined;
  // A UI receipt, never in the model's context (the agent prompt carries the model's copy). Nothing
  // otherwise announces the sandbox, so without this the user's only evidence would be a command
  // that mysteriously failed. Once per cwd, both for the receipt and for the machine-fault warning.
  // Marked shown only when a run completes with it attached (below): an aborted first command must
  // not consume the one receipt this cwd gets.
  //
  // Keyed by the reason as well when there is one: the two network settings are separate profiles,
  // and a receipt the other one already showed must not hide that this one runs unconfined.
  const noticeKey = plan && 'reason' in plan ? `${ctx.cwd}\0${plan.reason}` : ctx.cwd;
  let notice: ToolResult['notice'];
  if (plan && !sandboxNoticed.has(noticeKey)) {
    notice = argv
      ? {
          tone: 'info',
          // "Shell commands run sandboxed:" and "Broad working directory (~) —" are the labels,
          // tinted in the info color like the launch "Sandbox:" line.
          emphasis: 'lead',
          content: isBroadWorkdir(ctx.cwd)
            ? broadWorkdirNotice(ctx.cwd)
            : sandboxNotice(ctx.cwd, sandbox?.writePaths),
        }
      : process.platform === 'darwin'
        ? { tone: 'warn', content: `Not sandboxed: ${(plan as { reason: string }).reason}` }
        : undefined;
  }
  return new Promise(resolve => {
    if (ctx.signal?.aborted) {
      resolve({ summary: `Bash aborted: ${command} (not run)` });
      return;
    }
    // stdin is /dev/null, not a pipe we never write: a command that reads it (`cat`, a `read`, an
    // interactive installer's prompt) gets EOF at once instead of the idle bound five minutes on.
    //
    // Sandboxed, the argv is `sandbox-exec … /bin/sh -c command` — a different program with the same
    // pipes one level down, so exit codes, SIGTERM to the process group, streaming and both timeout
    // bounds behave identically (each verified, #163).
    const proc = argv
      ? spawn(argv.cmd, argv.args, {
          cwd: ctx.cwd,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: commandEnv({ network: sandbox?.network ?? false }),
        })
      : spawn('/bin/sh', ['-c', command], {
          cwd: ctx.cwd,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: commandEnv(false),
        });
    if (proc.pid != null) liveGroups.add(proc.pid);
    const buffer: string[] = [];
    let totalBytes = 0;
    let stopped: StopReason | null = null;
    // Read once at spawn, not per chunk: a flag flipped mid-run would otherwise spill half a
    // command's output and describe it as the whole tail.
    const spilling = spillEnabled();
    // The spill window, kept alongside the payload buffer rather than instead of it. The payload
    // still keeps the HEAD (unchanged, so the flag A/Bs cleanly); this keeps the TAIL, because the
    // case that motivates spilling bash at all — a long test or build run — puts the failure at the
    // end, which is exactly what head-truncation throws away.
    const tail = new TailWindow(SPILL_MAX_BYTES);
    // A second, tiny window for the UI chip, always on and independent of REIKA_SPILL. The chip
    // shows the END of a run (see buildCommandDisplay), and a user watching a build deserves that
    // whether or not the model's artifact was written.
    const uiTail = new TailWindow(UI_TAIL_BYTES);
    // Every byte the process wrote, retained or not. `totalBytes` stops at the payload cap, so it
    // can't answer "of how many?" once truncation kicks in.
    let rawBytes = 0;

    const append = (chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      armIdle();
      ctx.onProgress?.(text);
      rawBytes += text.length;
      uiTail.push(text);
      if (spilling) tail.push(text);
      if (totalBytes >= MAX_PAYLOAD_BYTES) return;
      const remaining = MAX_PAYLOAD_BYTES - totalBytes;
      const slice = text.length > remaining ? text.slice(0, remaining) : text;
      buffer.push(slice);
      totalBytes += slice.length;
    };

    proc.stdout.on('data', append);
    proc.stderr.on('data', append);

    // Signals go to the group, not to `sh`: `sh -c 'cd x && npm run dev'` forks, and killing only
    // the shell left the server running with our stdout pipe open — 'close' never fired, and the
    // "ceiling" was no bound at all (measured: `sleep 3; echo` killed at 100ms, resolved at 3s).
    const killGroup = (sig: NodeJS.Signals): void => {
      if (proc.pid == null) return;
      try {
        process.kill(-proc.pid, sig);
      } catch {
        try {
          proc.kill(sig);
        } catch {
          // Already gone.
        }
      }
    };
    let killId: NodeJS.Timeout | undefined;
    let drainId: NodeJS.Timeout | undefined;
    const stop = (reason: StopReason): void => {
      if (stopped) return;
      stopped = reason;
      killGroup('SIGTERM');
      killId = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS);
      // `close` fires only when every holder of the pipes is gone, and the group kill reaches only
      // the group: a grandchild that called setsid or double-forked out of it survives and keeps the
      // pipe open, so the ceiling and the idle bound both fire, `killGroup` finds nothing left to
      // kill, and `close` never comes — an unbounded hang rather than a 30-minute one. Once the
      // group has been SIGKILLed there is nothing left to wait for, so the promise settles here.
      // No false positive: this task was already being killed.
      drainId = setTimeout(() => settle(null, 'SIGKILL', true), KILL_GRACE_MS + DRAIN_GRACE_MS);
    };
    const ceilingId = timeoutMs > 0 ? setTimeout(() => stop('ceiling'), timeoutMs) : undefined;
    let idleId: NodeJS.Timeout | undefined;
    const armIdle = (): void => {
      if (idleMs <= 0) return;
      clearTimeout(idleId);
      idleId = setTimeout(() => stop('idle'), idleMs);
    };
    armIdle();
    const onAbort = (): void => stop('abort');
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = (): void => {
      clearTimeout(ceilingId);
      clearTimeout(idleId);
      clearTimeout(killId);
      clearTimeout(drainId);
      ctx.signal?.removeEventListener('abort', onAbort);
      if (proc.pid != null) liveGroups.delete(proc.pid);
    };

    // One settle per run, whether it comes from `close` or from the drain above: the work below
    // (spill, receipts, the sandbox notices) may run once and only once.
    let settled = false;
    const settle = (code: number | null, signal: NodeJS.Signals | null, drained = false): void => {
      if (settled) return;
      settled = true;
      cleanup();
      // After a drained settle the pipes are still open — that is what the drain is for — and
      // whatever holds them may write again. Nothing may come of it: a chunk past this point would
      // reach `onProgress` for a call that has already resolved (the live tool block of whichever
      // call is streaming by then), and would re-arm the idle timer `cleanup` just cleared. With no
      // listener the stream keeps flowing and discards, so the writer is not held up on a full pipe.
      proc.stdout.removeListener('data', append);
      proc.stderr.removeListener('data', append);
      const rawOutput = buffer.join('');
      const capped = totalBytes >= MAX_PAYLOAD_BYTES;
      const truncated = capped ? '\n…(truncated)' : '';
      // #723: a denial printed after the 64KB head is still a denial. The spill window holds the last
      // 4MB, so a refusal in one package of a `pnpm -r build` followed by 20KB of the others' logs is
      // still seen; with spill off only the 4KB `uiTail` is retained. Only the refused-write check
      // reads past the head: the ps and network notes stay on the output the model was shown, since
      // loose words like `ENOTFOUND` in 4MB of a red test suite would blame the sandbox for a
      // genuine failure. Joined once and reused by the spill below.
      const retained = spilling ? tail : uiTail;
      const tailText = capped ? retained.text() : '';
      // The window is chunk-granular, so its first line may be the back half of one: cut off, a prose
      // line (`we tried to open /x/y: operation not permitted`) reads as a refusal.
      const scanned = !capped
        ? rawOutput
        : retained.bytes >= rawBytes
          ? tailText
          : `${rawOutput}\n${tailText.slice(tailText.indexOf('\n') + 1)}`;
      const refusedWrite = argv ? refusedWriteLine(scanned) : null;
      // The sandbox-aware half (#163). Seatbelt's network denials never say "permission" — curl
      // reports a DNS failure, git/npm report credentials or proxy problems — so a headerless failure
      // reads to a model as a bug in its own command and sets up the classic spiral. Keyed on the
      // exit status, so a flagged (`npm install`) command that deliberately ran unsandboxed gets no
      // sandbox line to chase.
      const base =
        (rawOutput + truncated || '(no output)') +
        searchHint(command, rawOutput) +
        missingRgHint(command, rawOutput, ctx.toolNames) +
        heredocSubstitutionHint(command, code, rawOutput) +
        (argv && sandbox
          ? sandboxFooter(command, code, rawOutput, {
              ...sandbox,
              toolNames: ctx.toolNames,
              canApprove: ctx.requestApproval !== undefined && !ctx.unattended,
              refusedWrite,
            })
          : '');
      // Built from the retained tail, not the payload head: the chip is the user's answer to "how
      // did it end?", which the head cannot give once a run passes the cap.
      const display = buildCommandDisplay(command, uiTail.text(), rawBytes > uiTail.bytes);
      if (notice && plan) sandboxNoticed.add(noticeKey);
      // On the output's shape, not the exit status: `mkdir ~/x; echo ok` exits 0 with the denial in
      // its output, and the user would otherwise never learn the flag exists.
      // Keyed by kind as well: a git refusal first must not use up the line that names the setting.
      const denialKey =
        refusedWrite !== null
          ? `${ctx.cwd}\0${isGitMetadataRefusal(refusedWrite) ? 'git' : 'path'}`
          : '';
      if (refusedWrite !== null && !sandboxDenialNoticed.has(denialKey)) {
        sandboxDenialNoticed.add(denialKey);
        notice = {
          tone: 'warn',
          content: [notice?.content, sandboxDenialNotice(refusedWrite)].filter(Boolean).join('\n'),
        };
      }
      // The real size, unconditionally. `totalBytes` stops counting at the payload cap, so with
      // spill off the summary told the model a 234KB run "produced 65536 bytes" — a claim about
      // the command's output, not about how much of it we kept, and false either way. This was
      // gated on `spilling` to keep the flag a byte-identical A/B; the payload still is, and a
      // wrong number in the model's context is not worth the tidiness of that claim.
      const reported = rawBytes;
      const done = (payload: string): void => {
        if (stopped) {
          // Loud, and in the payload as well as the summary: a model that reads a killed command
          // as a slow one re-runs it as is, and the idle case is the one where that never ends.
          const [summary, note] = stoppedResult(command, stopped, timeoutMs, idleMs);
          resolve({
            summary,
            payload: `${payload}\n${note}${drained ? ESCAPED_GROUP_NOTE : ''}`,
            command: display,
            exitCode: code,
            ...(notice ? { notice } : {}),
          });
        } else {
          // The status is *surfaced*, not reclassified (#200). A non-zero exit used to read
          // `Bash failed:`, which is wrong for the many commands that exit non-zero as ordinary
          // control flow — grep with no match, diff with differences, git diff --quiet, a test
          // runner reporting red. Calling those failures teaches the model to retry a command that
          // did exactly what it was asked. It still must not read as success either, which is what
          // the old code did before the exit check existed: an added `(exit 1, …)` slot says what
          // happened without judging it. A timeout and a spawn error keep their `Bash` prefixes —
          // there the command genuinely did not run to completion.
          const status = code === 0 ? '' : signal ? `killed by ${signal}, ` : `exit ${code}, `;
          resolve({
            summary: `Ran: ${command} (${status}${reported} bytes output)`,
            payload,
            command: display,
            exitCode: code,
            ...(notice ? { notice } : {}),
          });
        }
      };
      // No retry on exit 65: `sandboxPlan` has already proved this profile loads (#738), so a 65
      // here is the command's own, and re-running it unsandboxed is what a fake refusal was after.
      // Recorded whether or not spilling is on: the question this answers is how often bash
      // output exceeds the cap at all, which is a property of the workload, not of the flag. The
      // spilling arm records below instead, after the write, so `spilled` reports whether an
      // artifact actually landed rather than whether one was intended.
      if (rawBytes > MAX_PAYLOAD_BYTES && !spilling) {
        recordCapped({ tool: 'bash', total: rawBytes, shown: totalBytes, spilled: false });
      }
      // Nothing was held back (or spilling is off): the ordinary result, byte-identical to the
      // pre-spill behavior so the flag is a clean A/B — including staying synchronous.
      if (!spilling || rawBytes <= MAX_PAYLOAD_BYTES) {
        done(base);
        return;
      }
      void (async () => {
        const complete = tail.bytes >= rawBytes;
        const ref = await spillResult('bash', tailText);
        recordCapped({
          tool: 'bash',
          total: rawBytes,
          shown: totalBytes,
          spilled: !!ref,
          // Whether the 4MB window held the whole run. A stream of `complete: false` lines is the
          // evidence that SPILL_MAX_BYTES is too small; none of them means it is generous. Only a
          // claim the run can make when the window was actually saved.
          complete: ref ? complete : undefined,
        });
        const shared = { shown: totalBytes, total: String(rawBytes), unit: 'bytes' };
        done(
          base +
            (ref
              ? buildSpillFooter({
                  ...shared,
                  ref,
                  subject: 'command',
                  saved: complete
                    ? 'Full output'
                    : `The last ${tail.bytes} bytes (the middle was dropped)`,
                  note: complete
                    ? undefined
                    : 'The output above is the start of the run; the file holds the end.',
                })
              : buildCappedFooter({
                  ...shared,
                  advice: 'narrow the output (pipe through `tail` or `grep`) and run it again',
                })),
        );
      })();
    };
    proc.on('close', (code, signal) => settle(code, signal));

    proc.on('error', err => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        summary: `Bash failed: ${command} (${err.message})`,
        payload: buffer.join('') || err.message,
        command: buildCommandDisplay(command, buffer.join('') || err.message, false),
      });
    });
  });
}

function stoppedResult(
  command: string,
  reason: StopReason,
  timeoutMs: number,
  idleMs: number,
): [summary: string, note: string] {
  switch (reason) {
    case 'ceiling':
      return [
        `Bash timeout: ${command} (killed after ${timeoutMs / 1000}s)`,
        `…(killed: hit the ${timeoutMs / 1000}s ceiling. Narrow the command or run part of it.)`,
      ];
    case 'idle':
      return [
        `Bash timeout: ${command} (no output for ${idleMs / 1000}s, killed)`,
        `…(killed: no output for ${idleMs / 1000}s — the command hangs or never exits, ` +
          'such as a server or a watcher. Do not re-run it as is.)',
      ];
    case 'abort':
      return [`Bash aborted: ${command} (killed by user)`, '…(killed by the user)'];
  }
}

// Said when the run settled on the drain rather than on `close`: the group is dead, but something
// it started outside the group still holds the pipes, so it may still be running. A fact about the
// machine, not about the command — the model's next move is the same either way.
const ESCAPED_GROUP_NOTE =
  "\n…(the command's process group was killed; anything it started in a session of its own may still be running.)";

// A bare line-search (grep/rg/etc.) returns only matching lines, never the surrounding
// code. Weak models tend to re-run the search with new flags instead of opening the file.
// When the output carries line numbers, append a one-line nudge to read those locations.
// Fires only when line numbers are present (so there's somewhere concrete to point), and is
// harmless if shown — it's a hint, not a command result.
const SEARCH_CMD_RE = /\b(?:e?grep|fgrep|rg|ag|ack)\b/;
const LINE_PREFIXED_RE = /^(?:[^\n:]*:)?\d+[:-]/m;

function searchHint(command: string, output: string): string {
  if (!SEARCH_CMD_RE.test(command) || !LINE_PREFIXED_RE.test(output)) return '';
  return (
    '\n\n(reika: these are matching lines only, not the full file. Use the read tool at the ' +
    'listed line numbers to see the surrounding code instead of re-running the search.)'
  );
}

// A host without ripgrep (#323): `rg` is the search instinct a Claude-Code-trained model carries,
// and on a machine that has none it gets the shell's own `rg: command not found` (exit 127) and
// spends a round finding that out. Naming the alternative at the failure is the #102 move — and
// deliberately *not* a bundled binary: 3-4MB per platform to save one round in the intersection of
// (the model chose rg) × (the host lacks it), and `@vscode/ripgrep` downloads at postinstall, which
// breaks the offline installs a local-model CLI is built for.
//
// Gated on the message, never the exit status. `rg x | head` and `rg x || true` exit 0 with the
// error in their output, and a 127 only says that some word was missing, maybe a sibling of an `rg`
// that ran. The remedy follows `ctx.toolNames` the way fetch_url's spill locator does (#377):
// minimal mode's list is bash alone, where "use the grep tool" names a tool that turn lacks.
const RG_WORD_RE = /\brg\b/;
// A whole line, in the spellings a shell (`sh: rg: command not found`, `sh: 1: rg: not found`,
// `bash: line 1: rg: …`, `rg: not found`) and a program that runs rg (`xargs: rg: No such file or
// directory`, GNU's quoted `env: 'rg': …`) print. Anchored at both ends and strict about the prefix
// because no exit status backs it up: a grep hit quoting the error (`ci.log:3:sh: rg: …`), rg's own
// bad-path error (`rg: dir: … No such file or directory (os error 2)`) and `cat: rg: No such file or
// directory` must not match.
const RG_MISSING_RE =
  /^(?:(?:[\w./+-]+: )?(?:(?:line )?\d+: )?rg: (?:command )?not found|(?:[\w./+-]*\/)?(?:env|find|nice|nohup|xargs): ['‘]?rg['’]?: No such file or directory)$/m;

export function missingRgHint(
  command: string,
  output: string,
  toolNames?: ReadonlySet<string>,
): string {
  if (!RG_WORD_RE.test(command) || !RG_MISSING_RE.test(output)) return '';
  // Only a confirmed grep tool earns the named pointer (#377). Every model-issued bash call carries
  // the turn's real list (loop.ts passes `toolNames` to its one `tool.run`), so an undefined set
  // here is not an agent turn: it is shell mode's own `execStream`, whose output is held and shown
  // to the next prompt's model in whatever mode that is. Unknown therefore reads as absent, the
  // opposite of fetch.ts/sandboxFooter, where undefined can only mean the un-narrowed agent set.
  if (toolNames?.has('grep') !== true) {
    return '\n\n(reika: rg is not installed on this host. Use `grep -rn` through bash instead.)';
  }
  // The context-line half is the reason to prefer the tool over the shell's `grep -rn`, which
  // returns bare matches and is what searchHint above then has to warn about.
  return (
    '\n\n(reika: rg is not installed on this host. Use the grep tool instead — regex, ' +
    'gitignore-aware, and it returns a few lines of context around each match rather than bare ' +
    'matches — or `grep -rn` through bash.)'
  );
}

// The macOS /bin/sh parser bug behind the most common shape a Claude-Code-trained model uses to
// open a PR (#446). `/bin/sh` there is bash 3.2.57, whose pre-scan for the closing paren of a `$(…)`
// tokenizes the interior as ordinary shell text and does not treat a `<<'EOF'` body as opaque — so a
// single apostrophe in the body (an ordinary English "it's") is scanned as an unpaired quote, the
// *command substitution* fails to parse, and the model gets `unexpected EOF while looking for
// matching` from a command it can see is correct. Measured against /bin/sh directly: `it's` fails,
// `it's and that's` passes, a body whose apostrophes happen to pair survives — which is why this is
// a coin flip per PR body rather than a clean break, and why the failure is worth naming rather than
// letting the model re-derive it (a run that recovers in one round still spends that round).
//
// Held to the failing signal — non-zero exit, that message, and a heredoc inside a `$(…)` — so it
// costs nothing on every other command and nothing in the prompt. The issue names the observed
// command as `$(cat <<`; the test is the shape of the CAUSE instead — any heredoc `_heredoc.ts`
// reads inside a `$(…)` or backtick, whatever its reader, whitespace or delimiter form (`<<\EOF` is
// POSIX's own spelling and fails the same way) — because they are the same pre-scan, and a literal
// match would leave the neighbour of every one of those unhandled.
//
// Darwin only: `execStream` hardcodes `/bin/sh`, and on a Linux where that is bash 5 the same
// command parses — but bash 5 prints the same message for a genuinely unbalanced command, and the
// hint would then tell the model its broken command is correct and blame a platform it is not on.
const UNPAIRED_QUOTE_RE = /unexpected EOF while looking for matching/;

// One remedy for both halves of the bug: the refusal that stops the command before it runs
// (`heredocSubstitutionRefusal`, below) and the hint that names it afterwards. The exit-2 spelling
// is only the half a non-zero status can be caught on; the other half exits 0 and is why the
// refusal exists at all.
const HEREDOC_SUBSTITUTION_REMEDY =
  'Write the text to a file and pass the file instead of embedding it: `gh pr create ' +
  '--body-file`, `git commit -F`, or a heredoc outside the $(…).';

export function heredocSubstitutionHint(
  command: string,
  code: number | null,
  output: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'darwin') return '';
  // Same guard as sandboxFooter's: a signal death is not a status this message can arrive with.
  if (code === null || code === 0) return '';
  if (
    !UNPAIRED_QUOTE_RE.test(output) ||
    // Only a heredoc the pre-scan reads past: one inside a `$(…)`, closed by its `)`. A backtick
    // region that scan skips whole, apostrophe and all (measured: `` `cat <<'EOF'` `` with `it's` in
    // the body prints it), so a failure in a command holding one has another cause, and this
    // remedy would not fix it.
    !scanHeredocs(command).heredocs.some(h => h.closer === ')')
  )
    return '';
  return (
    '\n\n(reika: macOS /bin/sh is bash 3.2, which reads the inside of a $(…) as ordinary shell ' +
    'text rather than treating a <<EOF body as opaque — so an apostrophe in the body (ordinary ' +
    "English: `it's`) is scanned as an unpaired quote and the command substitution fails to parse. " +
    HEREDOC_SUBSTITUTION_REMEDY +
    ')'
  );
}

// The same bug refused BEFORE the command runs, so the two readings of the body (`_heredoc.ts`'s
// `heredocSubstitutionMisparse`) are compared rather than the wreckage inspected: the exit-2 half
// costs a round to diagnose, and the exit-0 half is the one nothing can catch afterwards — the body
// runs as shell, its backticks with it, and the call comes back a success with its text mangled.
// PR #1318's `gh pr create` returned 0 with a whole `pnpm test` run pasted into the PR body, and the
// only reason it was noticed is that the model checked the body length itself.
//
// Replayed over the saved history, the way the other guards here are: of the 19,143 distinct bash
// calls in `~/.config/reika/history`, 46 put a heredoc inside a substitution, and the guard flags 34
// of them — every one of which arrives damaged when the command is run under /bin/sh with stub
// binaries on PATH (20 as a syntax error, the rest silent: some closing the substitution early and
// running the rest of the body, some simply producing nothing) — and leaves the 12 that parse
// alone. 0 false stops, 0 misses. 1,500 bodies drawn from punctuation soup on top of that: 0 false
// stops, and the misses are the leading-`#` and backtick-soup shapes, which are left to the hint
// above rather than chased with rules the parser does not have. Darwin only, for the hint's reason:
// on a Linux where `/bin/sh` is bash 5 the command parses, and refusing it there would be a stop it
// never earned.
export function heredocSubstitutionRefusal(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'darwin') return undefined;
  if (!heredocSubstitutionMisparse(command)) return undefined;
  return (
    'Bash refused (macOS /bin/sh would mis-parse this): a `<<EOF` body inside a `$(…)` is read by ' +
    "bash 3.2's pre-scan as ordinary shell text, so a quote or a paren in the body moves the " +
    "substitution's closing paren — the command either fails to parse or, worse, runs the rest of " +
    'the body as shell and exits 0 with the text mangled. ' +
    HEREDOC_SUBSTITUTION_REMEDY
  );
}

// The chip under a command in the TUI: its last few lines, and whether anything came before them.
//
// `retained` must be the END of the run, not the head the payload keeps. It used to be fed the
// capped payload, so a truncated command showed the last 10 lines of the first 64KB — content from
// the MIDDLE of the run, presented where a reader looks for how it ended. Nothing about that was
// false (the marker did say more was omitted), but on `npm test` it meant showing test 4300 of
// 9000 instead of the failure. The end is what a human wants for the same reason the model does.
//
// `omittedEarlier` covers the bytes dropped before the retained window, which the window itself
// cannot see — without it a full 4KB window looks indistinguishable from a 4KB run.
function buildCommandDisplay(
  command: string,
  retained: string,
  omittedEarlier: boolean,
): { text: string; outputTail: string; outputTruncated: boolean } {
  return { text: command, ...commandTail(retained, omittedEarlier) };
}
