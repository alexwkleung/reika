#!/usr/bin/env tsx
// Whole-turn check for the resume nudge (#1214), started at the carry instead of waiting for one.
// nudge-replay.ts measures the round after a carry; this runs the REST of the turn from the same
// frozen moment, with real tools, to see whether it still finishes: an edit lands, the turn ends on
// an answer, no restarts, no runaway carries. A whole run reaches a double carry only by luck and
// spends hours exploring first; this starts every run on one.
//
//   pnpm exec tsx evals/nudge-resume.ts [--runs=3] [--arms=base,base-reasoning] [--ceil=8000]
//     [--max-rounds=20] [--timeout-min=30] [--min-cuts=1] [--per-session=N] [--profile=<name>]
//     [--quiet] <session.jsonl ...>
//   pnpm exec tsx evals/nudge-resume.ts --resume=<output dir>   (after ctrl-c)
//   pnpm exec tsx evals/nudge-resume.ts --resume=<output dir> --report   (table only, no runs)
//
// Each run gets a throwaway clone of the session's repo at main as of the session's start, with the
// session's cwd rewritten to the clone in its history, so nothing it does reaches the real checkout.
// Only carry points with no change made earlier in the session qualify: the clone holds none of the
// session's own edits. Each run is a child process, because the nudge arm and the reasoning ceiling
// are read from the environment when the loop loads. Approval: unflagged calls run (sandboxed);
// flagged ones (push, installs, gh writes) are declined. Live output streams to the terminal;
// transcripts (.txt, .jsonl) and the clone's final diff are saved per run. Calls a model, so it
// cannot run in CI.
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Message, ToolCall } from '../src/types.js';
import { type CarryMoment, findCarryMoments, readRun, type RunRound } from './_nudgereplay.js';

process.env.REIKA_MCP = '0';
process.env.REIKA_CDP_SEARCH = '0';

// `--resume=<dir>` reruns with the arguments the run in that dir started with, so the plan, the
// names and the order come out the same and finished runs can be skipped.
const resumeDir = process.argv
  .slice(2)
  .find(a => a.startsWith('--resume='))
  ?.slice(9);
const args: string[] = resumeDir
  ? (JSON.parse(readFileSync(join(resumeDir, 'args.json'), 'utf8')) as string[])
  : process.argv.slice(2);
const opt = (name: string): string | undefined =>
  args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);

type Spec = {
  file: string;
  moment: number;
  arm: string;
  run: number;
  commit: string;
  origCwd: string;
  remote?: string;
  outBase: string;
  resultPath: string;
  timeoutMs: number;
  profile?: string;
  quiet: boolean;
};

type Outcome = 'answered' | 'harness-stop' | 'round-cap' | 'timeout' | 'error';
type Result = {
  file: string;
  moment: number;
  arm: string;
  run: number;
  outcome: Outcome;
  // The channel the tails rode in by the end of the run: a `-reasoning` arm falls back to content
  // on an endpoint with no `renders` note-slot verdict, which would make it a second base arm.
  tailIn?: 'content' | 'reasoning';
  rounds: number;
  edited: boolean;
  filesChanged: number;
  extraCarries: number;
  leaks: number;
  coldCommits?: number;
  restarts: number;
  elapsedS: number;
  lastReply: string;
  error?: string;
};

const CARRY_NOTICE =
  /^(Reasoning hit the length ceiling|Response cut off at the token limit) — continuing/;
const STOP_TEXT = /couldn't converge|stopped to avoid running|review them|stuck without/i;

// The run's rounds, in the shape readRun takes: its first round follows the frozen carry, a later
// one follows a new carry notice. The round-cap message is the harness's, not a round.
function collectRunRounds(emitted: Message[]): RunRound[] {
  const rounds: RunRound[] = [];
  let afterCarry = true;
  for (const m of emitted) {
    if (m.role === 'system' && CARRY_NOTICE.test(m.content)) afterCarry = true;
    else if (m.role === 'assistant' && !m.nested && !m.content.includes('(reached max turns')) {
      rounds.push({
        afterCarry,
        reasoning: m.reasoning,
        content: m.content,
        toolCalls: m.toolCalls,
      });
      afterCarry = false;
    }
  }
  return rounds;
}

// A change made before the carry is in the session but not in the clone, so the run would start on
// a tree that disagrees with its own history.
function changedBefore(scrollback: Message[], start: number): boolean {
  return scrollback
    .slice(0, start)
    .some(m => m.role === 'tool' && (m.diff != null || (m.changes?.files.length ?? 0) > 0));
}

// Session files are named by their start time: 2026-12-17T18-32-30-094Z-3d7e1f.jsonl.
function sessionStart(file: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(basename(file));
  if (!m) throw new Error(`no start time in ${basename(file)}`);
  return `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`;
}

const git = (cwd: string, ...a: string[]): string =>
  execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();

function isEditCall(c: ToolCall): boolean {
  return c.name === 'edit' || c.name === 'write';
}

if (opt('child')) await runChild(JSON.parse(readFileSync(opt('child')!, 'utf8')) as Spec);
else await runParent();

async function runParent(): Promise<void> {
  const { loadSession } = await import('../src/store/sessions.js');
  const runs = Number(opt('runs') ?? 3);
  const arms = (opt('arms') ?? 'base,think').split(',');
  const ceil = opt('ceil') ?? '8000';
  const maxRounds = opt('max-rounds') ?? '20';
  const timeoutMs = Number(opt('timeout-min') ?? 30) * 60_000;
  const quiet = args.includes('--quiet');
  // Prints the table over the runs already saved, recounted, and starts none.
  const reportOnly = process.argv.includes('--report');
  const minCuts = Number(opt('min-cuts') ?? 1);
  const perSession = Number(opt('per-session') ?? Infinity);
  const files = args.filter(a => !a.startsWith('--'));
  // `-reasoning` carries the tail in the reasoning channel (REIKA_CONTINUE_TAIL_IN, #1214).
  const ARMS = ['base', 'think', 'base-reasoning', 'think-reasoning'];
  for (const a of arms) if (!ARMS.includes(a)) throw new Error(`unknown arm ${a}`);
  if (files.length === 0) {
    console.error('usage: nudge-resume.ts [--runs=N] [--arms=base,think] <session.jsonl ...>');
    process.exit(1);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = resumeDir ?? join(homedir(), '.config', 'reika', 'evals', `nudge-resume-${stamp}`);
  mkdirSync(outDir, { recursive: true });
  if (!resumeDir) writeFileSync(join(outDir, 'args.json'), JSON.stringify(args));
  const rowsPath = join(outDir, 'rows.jsonl');

  type Plan = Omit<Spec, 'arm' | 'run' | 'outBase' | 'resultPath' | 'quiet' | 'timeoutMs'> & {
    start: number;
  };
  const plans: Plan[] = [];
  for (const file of files) {
    const header = JSON.parse(readFileSync(file, 'utf8').split('\n')[0]) as { cwd: string };
    const { agent } = await loadSession(file);
    const moments: CarryMoment[] = findCarryMoments(agent);
    // Earliest first: a carry early in the turn leaves the most of it to run.
    const eligible = moments
      .flatMap((m, i) => (changedBefore(agent, m.start) || m.cuts.length < minCuts ? [] : [i]))
      .slice(0, perSession);
    if (eligible.length === 0) {
      console.log(`${basename(file)}: no qualifying carry before the first change, skipped`);
      continue;
    }
    let commit: string;
    try {
      commit = git(header.cwd, 'rev-list', '-1', `--before=${sessionStart(file)}`, 'main');
    } catch {
      console.log(`${basename(file)}: ${header.cwd} is not a git repo with main, skipped`);
      continue;
    }
    let remote: string | undefined;
    try {
      remote = git(header.cwd, 'remote', 'get-url', 'origin');
    } catch {}
    for (const moment of eligible)
      plans.push({
        file,
        moment,
        start: moments[moment].start,
        commit,
        origCwd: header.cwd,
        remote,
        profile: opt('profile'),
      });
  }
  const total = plans.length * runs * arms.length;
  console.log(
    `${total} runs: ${plans.length} carry points × ${runs} per arm, ceil ${ceil}, ` +
      `cap ${maxRounds} rounds → ${outDir}`,
  );

  const results: Result[] = [];
  const started = Date.now();
  let ranHere = 0;
  // A parent stopped by ctrl-c waits for the child to clean up its clone, then exits.
  let interrupted = false;
  process.on('SIGINT', () => {
    interrupted = true;
  });
  const minutes = (ms: number): string =>
    ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)}h` : `${Math.round(ms / 60_000)}m`;
  for (const plan of plans) {
    for (let r = 0; r < runs; r++) {
      // Arm order rotates per run, so a machine heating up over the night is spread across arms.
      for (let k = 0; k < arms.length; k++) {
        const arm = arms[(r + k) % arms.length];
        const name = `${basename(plan.file, '.jsonl').slice(-6)}-m${plan.moment}-${arm}-r${r}`;
        const spec: Spec = {
          ...plan,
          arm,
          run: r,
          outBase: join(outDir, name),
          resultPath: join(outDir, `${name}.result.json`),
          timeoutMs,
          quiet,
        };
        if (existsSync(spec.resultPath)) {
          const earlier = JSON.parse(readFileSync(spec.resultPath, 'utf8')) as Result;
          // A run saved before readRun counted leaks on the first round after a carry only.
          if (earlier.coldCommits === undefined && existsSync(`${spec.outBase}.jsonl`)) {
            const { agent: saved } = await loadSession(`${spec.outBase}.jsonl`);
            Object.assign(earlier, readRun(collectRunRounds(saved.slice(plan.start)), []));
          }
          results.push(earlier);
          console.log(`[${results.length}/${total}] ${name}: done earlier, skipped`);
          continue;
        }
        if (reportOnly) continue;
        const specPath = join(outDir, `${name}.spec.json`);
        writeFileSync(specPath, JSON.stringify(spec));
        console.log(
          `\n━━ [${results.length + 1}/${total}] ${basename(plan.file)} carry ${plan.moment}, ` +
            `${arm}, run ${r + 1}`,
        );
        const code = await new Promise<number>(res => {
          const child = spawn(
            process.execPath,
            [...process.execArgv, process.argv[1], `--child=${specPath}`],
            {
              stdio: 'inherit',
              env: {
                ...process.env,
                REIKA_CONTINUE_NUDGE: arm.replace(/-reasoning$/, ''),
                REIKA_CONTINUE_TAIL_IN: arm.endsWith('-reasoning') ? 'reasoning' : 'content',
                REIKA_REASONING_CEIL: ceil,
                REIKA_MAX_TURNS: maxRounds,
              },
            },
          );
          child.on('exit', c => res(c ?? 1));
        });
        if (interrupted) {
          console.log(
            `\nstopped after ${results.length}/${total}. resume with:\n` +
              `  pnpm exec tsx evals/nudge-resume.ts --resume=${outDir}`,
          );
          process.exit(130);
        }
        let result: Result;
        try {
          result = JSON.parse(readFileSync(spec.resultPath, 'utf8')) as Result;
        } catch {
          result = {
            file: basename(plan.file),
            moment: plan.moment,
            arm,
            run: r,
            outcome: 'error',
            rounds: 0,
            edited: false,
            filesChanged: 0,
            extraCarries: 0,
            leaks: 0,
            restarts: 0,
            elapsedS: 0,
            lastReply: '',
            error: `child exited ${code} with no result`,
          };
        }
        results.push(result);
        appendFileSync(rowsPath, `${JSON.stringify(result)}\n`);
        ranHere++;
        const elapsed = Date.now() - started;
        console.log(
          `━━ ${result.outcome}, ${result.rounds} rounds, ` +
            `${result.edited ? `edited ${result.filesChanged} files` : 'no edit'}, ` +
            `carries +${result.extraCarries}, leaks ${result.leaks}, cold commits ${result.coldCommits ?? '?'}, ` +
            `restarts ${result.restarts}, ` +
            `${Math.round(result.elapsedS / 60)}m · ${minutes(elapsed)} in, ` +
            `~${minutes((elapsed / ranHere) * (total - results.length))} left`,
        );
      }
    }
  }

  const cols = [
    'n',
    'answered',
    'edited',
    'stopped',
    'cap',
    'timeout',
    'carries',
    'leaks',
    'cold',
    'restarts',
    'med-min',
  ];
  console.log(`\n${'arm'.padEnd(16)}${cols.map(c => c.padStart(10)).join('')}`);
  for (const arm of arms) {
    const R = results.filter(x => x.arm === arm);
    const count = (o: Outcome) => R.filter(x => x.outcome === o).length;
    const sum = (f: (x: Result) => number) => R.reduce((n, x) => n + f(x), 0);
    const mins = R.map(x => x.elapsedS / 60).sort((a, b) => a - b);
    const cells = [
      R.length,
      count('answered'),
      R.filter(x => x.edited).length,
      count('harness-stop'),
      count('round-cap'),
      count('timeout') + count('error'),
      sum(x => x.extraCarries),
      sum(x => x.leaks),
      sum(x => x.coldCommits ?? 0),
      sum(x => x.restarts),
      mins.length ? Math.round(mins[Math.floor(mins.length / 2)]) : 0,
    ];
    console.log(`${arm.padEnd(16)}${cells.map(c => String(c).padStart(10)).join('')}`);
  }
  console.log(`\nrows and transcripts: ${outDir}`);
  process.exit(0);
}

async function runChild(spec: Spec): Promise<void> {
  const { createSession } = await import('../src/session.js');
  const { tailChannel } = await import('../src/agent/continuation.js');
  const { latchesFor } = await import('../src/provider/latches.js');
  const { loadSession, modelHistoryFromScrollback } = await import('../src/store/sessions.js');
  const { buildTranscriptMeta, renderTxt, serializeJsonl } =
    await import('../src/store/transcript.js');

  // A clone, not a worktree: a worktree shares the real repo's refs, so a branch the model makes
  // would land there. node_modules is linked so tests and the typecheck gate can run.
  const clone = realpathSync(mkdtempSync(join(tmpdir(), 'reika-resume-')));
  execFileSync('git', ['clone', '-q', '--shared', '--no-checkout', spec.origCwd, clone]);
  git(clone, 'checkout', '-q', '--detach', spec.commit);
  git(clone, 'remote', 'remove', 'origin');
  if (spec.remote) git(clone, 'remote', 'add', 'origin', spec.remote);
  const modules = join(spec.origCwd, 'node_modules');
  if (existsSync(modules)) symlinkSync(modules, join(clone, 'node_modules'));

  // Interrupted, the run leaves no result, so `--resume` runs it again; only the clone is removed.
  process.on('SIGINT', () => {
    rmSync(clone, { recursive: true, force: true });
    process.exit(130);
  });
  const started = Date.now();
  const emitted: Message[] = [];
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), spec.timeoutMs);
  let result: Result | undefined;
  try {
    const { agent } = await loadSession(spec.file);
    // Every path the session wrote names its own cwd; pointed at the clone, a `cd <repo> && …`
    // from the history cannot reach the real checkout.
    const moved = JSON.parse(JSON.stringify(agent).replaceAll(spec.origCwd, clone)) as Message[];
    const moment = findCarryMoments(moved)[spec.moment];
    const history = modelHistoryFromScrollback(moved.slice(0, moment.start));
    const before = new Set(
      history.flatMap(m =>
        m.role === 'assistant'
          ? (m.toolCalls ?? []).map(c => `${c.name}:${JSON.stringify(c.args)}`)
          : [],
      ),
    );

    const session = await createSession({
      cwd: clone,
      canAsk: false,
      profile: spec.profile,
      // Nobody is watching: what would prompt is declined, as an unattended session declines it.
      requestApproval: async req => (req.warnings?.length ? false : true),
    });
    session.loadHistory({ agent: history, chat: [], basic: [] });
    // Thinking is drawn dim, opened and closed once per stretch rather than per token.
    let lastStream: 'r' | 'c' | undefined;
    const out = (t: string) => process.stdout.write(t);
    const endStream = () => {
      if (lastStream === 'r') out('\x1b[22m');
      lastStream = undefined;
    };
    const write = (kind: 'r' | 'c', t: string) => {
      if (spec.quiet) return;
      if (lastStream !== kind) {
        endStream();
        out(kind === 'r' ? '\n\x1b[2m' : '\n');
      }
      lastStream = kind;
      out(t);
    };
    await session.submit('', {
      mode: 'agent',
      resumeCarry: moment.cuts,
      signal: stop.signal,
      isUnattended: () => true,
      events: {
        onReasoningDelta: t => write('r', t),
        onContentDelta: t => write('c', t),
        onMessage: m => {
          emitted.push(m);
          endStream();
          if (m.role === 'assistant')
            for (const c of m.toolCalls ?? [])
              console.log(`\n· ${c.name} ${JSON.stringify(c.args).slice(0, 160)}`);
          else if (m.role === 'tool') console.log(`  ↳ ${m.summary.split('\n')[0].slice(0, 160)}`);
          else if (m.role === 'system')
            console.log(`  [${m.tone ?? 'info'}] ${m.content.slice(0, 200)}`);
        },
      },
    });

    const wantTail = spec.arm.endsWith('-reasoning') ? 'reasoning' : 'content';
    const tailIn = tailChannel(wantTail, latchesFor(session.config));
    if (tailIn !== wantTail)
      console.warn(
        `\nwarning: ${spec.arm} carried its tails in content — no note-slot \`renders\` verdict ` +
          `for ${session.config.model}`,
      );
    const top = emitted.filter(m => !(m.role !== 'system' && m.nested));
    const runRounds = collectRunRounds(top);
    let extraCarries = 0;
    let restarts = 0;
    for (const m of top) {
      if (m.role === 'system' && CARRY_NOTICE.test(m.content)) extraCarries++;
      else if (m.role === 'assistant') {
        restarts += (m.toolCalls ?? []).filter(c =>
          before.has(`${c.name}:${JSON.stringify(c.args)}`),
        ).length;
      }
    }
    const diff = git(clone, 'diff', 'HEAD');
    const status = git(clone, 'status', '--porcelain');
    const filesChanged = status
      ? status.split('\n').filter(l => !l.endsWith('node_modules')).length
      : 0;
    const last = [...top].reverse().find(m => m.role === 'assistant');
    const lastReply = last?.role === 'assistant' ? last.content : '';
    const outcome: Outcome = stop.signal.aborted
      ? 'timeout'
      : lastReply.includes('(reached max turns')
        ? 'round-cap'
        : STOP_TEXT.test(lastReply)
          ? 'harness-stop'
          : last?.role === 'assistant' && lastReply.trim() && !last.toolCalls?.length
            ? 'answered'
            : 'harness-stop';
    result = {
      file: basename(spec.file),
      moment: spec.moment,
      arm: spec.arm,
      run: spec.run,
      outcome,
      tailIn,
      rounds: runRounds.length,
      edited:
        filesChanged > 0 ||
        top.some(m => m.role === 'assistant' && (m.toolCalls ?? []).some(isEditCall)),
      filesChanged,
      extraCarries,
      ...readRun(runRounds, history),
      restarts,
      elapsedS: Math.round((Date.now() - started) / 1000),
      lastReply: lastReply.slice(0, 600),
    };

    const meta = buildTranscriptMeta({
      msgs: emitted,
      model: session.config.model,
      baseURL: session.config.baseURL,
      cwd: clone,
      mode: 'agent',
      status: {
        totals: session.totals,
        lastUsage: session.lastUsage ?? null,
        estimatedContext: null,
        shrink: session.shrink,
        shrinkEvents: [],
      },
      midTurn: false,
    });
    writeFileSync(`${spec.outBase}.txt`, renderTxt(emitted, meta));
    writeFileSync(
      `${spec.outBase}.jsonl`,
      serializeJsonl([...moved.slice(0, moment.start), ...emitted], meta),
    );
    writeFileSync(`${spec.outBase}.diff`, diff);
  } catch (e) {
    result = {
      file: basename(spec.file),
      moment: spec.moment,
      arm: spec.arm,
      run: spec.run,
      outcome: stop.signal.aborted ? 'timeout' : 'error',
      rounds: emitted.filter(m => m.role === 'assistant').length,
      edited: false,
      filesChanged: 0,
      extraCarries: 0,
      leaks: 0,
      restarts: 0,
      elapsedS: Math.round((Date.now() - started) / 1000),
      lastReply: '',
      error: (e as Error).message,
    };
    console.error(`run failed: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
    writeFileSync(spec.resultPath, JSON.stringify(result));
    rmSync(clone, { recursive: true, force: true });
  }
  process.exit(0);
}
