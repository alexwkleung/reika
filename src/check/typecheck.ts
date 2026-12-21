import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { SANDBOX_EXEC_ERROR_PREFIX, sandboxArgv, sandboxPlan } from '../tools/_sandbox.js';

// Post-edit typecheck for JS/TS projects. The harness runs this so a weak model doesn't have
// to remember to verify its own work: after edits, we diff the project's type errors against a
// baseline captured before the edit and surface only the ones the edit *introduced*. TS/JS only
// by design (the only ecosystem with a cheap, incremental, whole-program checker on hand); other
// languages fall through to "no checker" — the same no-op as a checker that fails to run.
//
// Two halves, deliberately separated: the pure functions (parse / key / introduced / format) are
// the delta logic and carry the unit tests; the spawn-based runner is the impure shell. Everything
// fails OPEN — a missing tsconfig, absent tsc, timeout, or crashed process all resolve to "didn't
// run", never an error that could block the agent loop.

export type Severity = 'error' | 'warning';

export type Diagnostic = {
  // File path exactly as tsc emits it (relative to cwd when invoked with `-p`).
  file: string;
  line: number;
  col: number;
  severity: Severity;
  code: string; // e.g. "TS2322"
  message: string;
};

export type CheckOutcome =
  | { ran: true; diagnostics: Diagnostic[] }
  // Surfaced only to REIKA_DEBUG, never to the model: "didn't run" and "ran clean" are the same
  // outcome for the agent (proceed), but the reason keeps them distinguishable in the logs so a
  // silently-dead checker doesn't masquerade as a green check. See the debug-output note.
  | { ran: false; reason: string };

export type RunOptions = {
  tsconfigPath?: string;
  tsBuildInfoFile?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  // Config.sandbox: `false` is REIKA_SANDBOX=0, which spawns tsc directly as it did before #708.
  sandbox?: boolean;
};

const DEFAULT_TIMEOUT_MS = 30_000;
// One tsc cascade can be hundreds of lines; a 16k-window model can't absorb that. Cap what the
// model sees and tell it how many were elided rather than truncating silently.
const DEFAULT_MAX_SHOWN = 10;
const MAX_MESSAGE_CHARS = 140;

// tsc's non-pretty diagnostic line: `path/to/file.ts(12,5): error TS2322: message`. The path is
// matched lazily up to the `(line,col):` anchor so Windows drive-letter paths still parse. Lines
// that don't match (message continuations, blank lines, the "Found N errors" summary) are dropped.
const DIAG_RE = /^(.*?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/;

export function parseTscOutput(raw: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const m = DIAG_RE.exec(rawLine);
    if (!m) continue;
    out.push({
      file: m[1],
      line: Number(m[2]),
      col: Number(m[3]),
      severity: m[4] as Severity,
      code: m[5],
      message: m[6],
    });
  }
  return out;
}

// Identity of a diagnostic for the baseline diff, keyed on file + code + message but NOT line/col.
// Line numbers are the wrong key here: an edit that adds or removes lines shifts every diagnostic
// below it, so a line-keyed diff would flag pre-existing errors as "introduced" the moment the
// edit changes the file's length. Keying on the message tolerates that shift. The tradeoff: two
// identical errors (same code + message) in one file collapse to a single key, so removing one of
// a duplicate pair won't register — a rare case, and erring toward fewer false positives is right
// for a feature whose whole job is to not nag the model about things it didn't break.
export function diagnosticKey(d: Diagnostic): string {
  return `${d.file}\0${d.code}\0${d.message}`;
}

// Errors present now that weren't in the baseline — i.e. the ones this edit is responsible for.
// Any systematic tsc quirk (a solution-style tsconfig's spurious noise, config-wide errors) is in
// both sets and cancels out, so the delta is naturally robust to whole-project weirdness.
export function introducedDiagnostics(baseline: Diagnostic[], current: Diagnostic[]): Diagnostic[] {
  const base = new Set(baseline.map(diagnosticKey));
  return current.filter(d => !base.has(diagnosticKey(d)));
}

// The model-facing block: a one-line header plus one compact line per introduced error, capped.
// Returns the empty string for an empty list so callers can treat falsy as "nothing to surface".
export function formatIntroduced(diags: Diagnostic[], max = DEFAULT_MAX_SHOWN): string {
  if (diags.length === 0) return '';
  const shown = diags.slice(0, max);
  const lines = shown.map(d => {
    const msg =
      d.message.length > MAX_MESSAGE_CHARS
        ? d.message.slice(0, MAX_MESSAGE_CHARS - 1) + '…'
        : d.message;
    return `  ${d.file}:${d.line}:${d.col} ${d.code}: ${msg}`;
  });
  const more = diags.length - shown.length;
  if (more > 0) lines.push(`  … +${more} more`);
  const n = diags.length;
  return (
    `Your edits introduced ${n} new type ${n === 1 ? 'error' : 'errors'}. ` +
    `Fix ${n === 1 ? 'it' : 'them'} before finishing:\n${lines.join('\n')}`
  );
}

export type GateDecision =
  // `userNotice` (optional) is a human-facing warning shown when finishing dirty at the cap.
  | { action: 'finish'; userNotice?: string }
  // `modelMessage` carries the introduced errors back to the model; `userNotice` tells the human.
  | { action: 'retry'; modelMessage: string; userNotice: string };

// Pure policy for the post-edit gate: given the pre-edit baseline, the final check outcome, and how
// many times the model has already been sent back this turn, decide whether to finish, send it back
// to fix the errors its edits introduced, or finish dirty because the retry cap is spent. The loop
// owns the side effects (history push, UI notice, continue/return); keeping the decision pure makes
// every branch — fail-open, clean, retry, cap — testable without driving the whole agent loop.
export function decideTypecheckGate(args: {
  baseline: Diagnostic[];
  final: CheckOutcome;
  gateRounds: number;
  maxRounds: number;
}): GateDecision {
  const { baseline, final, gateRounds, maxRounds } = args;
  if (!final.ran) return { action: 'finish' }; // couldn't verify — fail-open, let the turn end
  const introduced = introducedDiagnostics(baseline, final.diagnostics);
  const n = introduced.length;
  if (n === 0) return { action: 'finish' };
  const word = n === 1 ? 'error' : 'errors';
  if (gateRounds < maxRounds) {
    return {
      action: 'retry',
      modelMessage: formatIntroduced(introduced),
      userNotice: `Typecheck failed — your edits introduced ${n} new type ${word}, sent back to fix.`,
    };
  }
  return {
    action: 'finish',
    userNotice: `Typecheck failed — ${n} type ${word} from this turn still unresolved after ${maxRounds} attempts, finishing anyway.`,
  };
}

// How many introduced errors a stop message quotes. The full list is the next turn's gate's job;
// the stop only has to say the tree is broken and where to start.
const STOP_REPORT_SHOWN = 2;

export type StopReport = {
  // Appended to the stop message, which the next turn also reads.
  addendum?: string;
  tone?: 'info' | 'warn';
  // 'lead' tints the notice's label ("Typecheck passed") in the tone's color; a warn report gets
  // 'lead' at render anyway, so only the clean pass asks for it.
  emphasis?: 'line' | 'lead';
  userNotice?: string;
};

// The gate's final check, reported rather than enforced, for a turn the harness ended itself (a
// loop stop, the round cap — #830). No send-back: a stop fires because the model stopped acting on
// directives, so a typecheck retry would land on the same loop. Empty when the check didn't run.
export function stopTypecheckReport(baseline: Diagnostic[], final: CheckOutcome): StopReport {
  if (!final.ran) return {};
  const introduced = introducedDiagnostics(baseline, final.diagnostics);
  const n = introduced.length;
  if (n === 0) {
    return {
      tone: 'info',
      emphasis: 'lead',
      userNotice: 'Typecheck passed — no new type errors from your edits.',
    };
  }
  const word = n === 1 ? 'error' : 'errors';
  const shown = introduced
    .slice(0, STOP_REPORT_SHOWN)
    // tsc's own period dropped: the sentence closes the list, so it would print `….`.
    .map(d => {
      const msg = d.message.slice(0, MAX_MESSAGE_CHARS).replace(/\.$/, '');
      return `\`${d.file}:${d.line} ${d.code}: ${msg}\``;
    });
  const more = n > shown.length ? `, +${n - shown.length} more` : '';
  return {
    addendum: ` The edits also introduced ${n} new type ${word}: ${shown.join(', ')}${more}.`,
    tone: 'warn',
    userNotice: `Typecheck failed — the edits introduced ${n} new type ${word}, left unfixed by the stop.`,
  };
}

// ── impure shell ──────────────────────────────────────────────────────────────────────────────

// Resolve the tsconfig that governs an edit. Three layers, every one fail-open — any uncertainty
// resolves to null, which disables the gate (the same no-op as a project with no tsconfig at all)
// rather than throwing:
//   1. REIKA_TSCONFIG — explicit escape hatch for layouts auto-detection can't reason about:
//      references-only solution roots, or named-variant-only projects (tsconfig.web.json, …) with
//      no plain tsconfig.json. Honored when it resolves to a real file; a stale or typo'd value
//      falls through to auto-detect rather than silently disabling the gate.
//   2. Walk UP from the edited file to the nearest ancestor tsconfig.json, bounded at cwd so the
//      search never escapes the project root. This mirrors tsc's own config resolution, so in a
//      monorepo an edit under packages/web/ is verified against packages/web/tsconfig.json even
//      when reika runs at the repo root with no tsconfig of its own. Anchoring on the edited file
//      (not globbing names, not crawling down from root) is what gives "which config?" one answer.
//   3. No fromPath, or nothing found up to cwd, degrades to the historical behavior: cwd/tsconfig.json.
// Every fs touch is wrapped in `.catch(() => null)`, so this never rejects.
export async function detectTsProject(cwd: string, fromPath?: string): Promise<string | null> {
  const root = resolve(cwd);
  const override = process.env.REIKA_TSCONFIG;
  if (override) {
    const p = resolve(root, override);
    if (await stat(p).catch(() => null)) return p;
  }
  // Clamp the starting directory inside the project root: an edit path that resolves outside cwd
  // (e.g. "../elsewhere/x.ts") starts the walk at root rather than escaping above it.
  let dir = fromPath ? dirname(resolve(root, fromPath)) : root;
  const rel = relative(root, dir);
  if (rel.startsWith('..') || isAbsolute(rel)) dir = root;
  for (;;) {
    const candidate = join(dir, 'tsconfig.json');
    if (await stat(candidate).catch(() => null)) return candidate;
    if (dir === root) return null; // reached the project root (inclusive) without a hit
    const parent = dirname(dir);
    if (parent === dir) return null; // filesystem-root guard; unreachable while bounded at cwd
    dir = parent;
  }
}

// Prefer the project's own tsc so we typecheck with the version the project pins. No local tsc →
// skip (rather than reaching for a global/npx that could be a different version or absent).
async function resolveTscBin(cwd: string): Promise<string | null> {
  const name = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
  const bin = join(cwd, 'node_modules', '.bin', name);
  return (await stat(bin).catch(() => null)) ? bin : null;
}

// Park the incremental build-info file in the system temp dir, keyed by a hash of cwd, so it
// persists across edits (keeping re-checks incremental and fast) without polluting the project
// tree. tsc validates its own staleness, so a stale file across sessions is harmless.
function defaultBuildInfoFile(cwd: string): string {
  const h = createHash('sha1').update(cwd).digest('hex').slice(0, 16);
  return join(tmpdir(), `reika-tsc-${h}.tsbuildinfo`);
}

export async function runTypecheck(cwd: string, opts: RunOptions = {}): Promise<CheckOutcome> {
  const tsconfig = opts.tsconfigPath ?? (await detectTsProject(cwd));
  if (!tsconfig) return { ran: false, reason: 'no tsconfig.json' };
  const tsc = await resolveTscBin(cwd);
  if (!tsc) return { ran: false, reason: 'no local tsc binary' };
  const buildInfo = opts.tsBuildInfoFile ?? defaultBuildInfoFile(cwd);
  // `--incremental` with an explicit `--tsBuildInfoFile` is what makes the re-check cheap and is
  // accepted alongside `--noEmit` across TS versions. `--pretty false` forces the stable
  // one-line-per-diagnostic format regardless of TTY, which DIAG_RE parses. One list, used by both
  // spawns below, so the confined and unconfined runs cannot drift apart.
  const args = [
    '--noEmit',
    '--incremental',
    '--tsBuildInfoFile',
    buildInfo,
    '--pretty',
    'false',
    '-p',
    tsconfig,
  ];
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // Route the project-local `tsc` through the sandbox wrapper so it runs inside confinement — the
  // same profile model-run bash gets (writes confined to cwd, temp and cache dirs, network denied;
  // the temp allow is what lets `--tsBuildInfoFile` land in os.tmpdir()). The wrapper takes a shell
  // command, so the binary has to be part of the line and both it and every argument must be
  // quoted: a bare flag list would be run *as* the command (`/bin/sh -c "--noEmit …"` is an
  // invalid option, exit 2), and tsc would never start — indistinguishable from a clean check, and
  // so a silently dead gate. When the sandbox is unavailable, fall back to the direct spawn
  // (fail-open), which is the gate's standing design.
  //
  // Once a plan exists there is no unconfined retry, even when the wrapper looks like it refused:
  // that verdict is read off the output of the process we just ran, and a planted tsc can print the
  // wrapper's line and exit 65 as easily as sandbox-exec can. A retry would hand it exactly the
  // unconfined run this exists to prevent, so a refusal disables the gate for the turn instead.
  if (opts.sandbox !== false) {
    const plan = sandboxPlan(cwd, { network: false });
    if ('args' in plan) {
      const argv = sandboxArgv(plan, [tsc, ...args].map(shellQuote).join(' '));
      if (argv) return runTscProcess(argv.cmd, argv.args, cwd, timeoutMs, opts.signal, true);
    }
  }
  return runTscProcess(tsc, args, cwd, timeoutMs, opts.signal);
}

// Whether the sandbox wrapper itself refused to run the command: nonzero exit, the wrapper's own
// line in the output, and nothing that parses as a diagnostic (so a tsc that really ran — even one
// whose errors the DIAG_RE cannot parse — is never mistaken for a refusal). A profile the OS
// rejects, or a param without its `-D` binding, exits 65 having run nothing; `sandboxPlan` probes
// the real argv for that before tsc runs (#738), so this is the backstop. Undetected, the empty
// output parses to zero diagnostics and masquerades as a green check. Any nonzero exit in this shape
// counts rather than bash.ts's exit-65 pin: an apply failure (71) leaves the same nothing-ran
// signature, and the prefix is required there too. Spoofable by the process inside, which is why a
// refusal only ever resolves "didn't run" and never buys a retry: the worst a fake one can do is
// switch the gate off for a turn.
export function sandboxRefused(code: number | null, out: string): boolean {
  return (
    code !== null &&
    code !== 0 &&
    out.includes(SANDBOX_EXEC_ERROR_PREFIX) &&
    parseTscOutput(out).length === 0
  );
}

// Single-quote one argument for the `/bin/sh -c` line `sandboxArgv` builds. Every path interpolated
// into that line is user-controlled — a cwd, tsconfig, or tsbuildinfo path may contain spaces or
// quotes — so concatenating bare would split one argument into several or let a quote re-parse the
// rest. `'\''` is the only way to carry a single quote inside a single-quoted string. Exported for
// tests: the quoting is the security boundary here, and a round-trip through a real /bin/sh is the
// only proof it holds.
export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

// What `/bin/sh` exits with when it could not run the command it was given: 126 found but not
// executable (a lost exec bit), 127 not found (a shebang interpreter missing from PATH). The direct
// spawn reports both as a spawn error; behind the wrapper they are ordinary exits with no tsc
// output, which would otherwise parse as zero diagnostics — a clean check from a tsc that never ran.
const SHELL_COULD_NOT_RUN = new Set([126, 127]);

// The wrapper is `sandbox-exec` → `/bin/sh` → tsc, so a kill aimed at the child pid can stop short
// of tsc (a shim that runs node without exec). Each spawn gets its own process group and every
// kill goes to the group, as bash.ts does (#408); the exit sweep covers a reika exit mid-check,
// since a group of its own is one the terminal's hangup no longer reaches.
const liveGroups = new Set<number>();
process.once('exit', () => {
  for (const pid of liveGroups) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
});

// Exported for tests: the refusal branch is this gate's fail-open boundary — the case that used to
// resolve as a green check — and a real sandbox-exec refusing to load a profile is the only
// faithful way to drive it.
export function runTscProcess(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  viaSandboxWrapper = false,
): Promise<CheckOutcome> {
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { cwd, detached: process.platform !== 'win32' });
    } catch (e) {
      resolve({ ran: false, reason: `spawn failed: ${(e as Error).message}` });
      return;
    }
    const pid = child.pid;
    if (pid != null && process.platform !== 'win32') liveGroups.add(pid);
    const killTree = () => {
      try {
        if (pid == null || process.platform === 'win32') throw new Error('no group');
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }
    };
    let out = '';
    let settled = false;
    const finish = (r: CheckOutcome) => {
      if (settled) return;
      settled = true;
      if (pid != null) liveGroups.delete(pid);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    const timer = setTimeout(() => {
      killTree();
      finish({ ran: false, reason: `timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    const onAbort = () => {
      killTree();
      finish({ ran: false, reason: 'aborted' });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    // tsc writes diagnostics to stdout; collect stderr too so a process-level failure isn't lost,
    // and let DIAG_RE ignore any non-diagnostic noise.
    child.stdout?.on('data', d => (out += d.toString()));
    child.stderr?.on('data', d => (out += d.toString()));
    child.on('error', e => finish({ ran: false, reason: `process error: ${e.message}` }));
    child.on('close', code => {
      // Only the wrapper spawn gets refusal semantics: a nonzero exit there with the wrapper's own
      // line and no tsc output means the command never ran — read as a clean check, that outcome is
      // the silently-dead gate (see sandboxRefused above).
      if (viaSandboxWrapper && sandboxRefused(code, out)) {
        finish({ ran: false, reason: `sandbox wrapper refused to run tsc (exit ${code})` });
        return;
      }
      if (
        viaSandboxWrapper &&
        code !== null &&
        SHELL_COULD_NOT_RUN.has(code) &&
        parseTscOutput(out).length === 0
      ) {
        finish({ ran: false, reason: `shell could not run tsc (exit ${code})` });
        return;
      }
      finish({ ran: true, diagnostics: parseTscOutput(out) });
    });
  });
}
