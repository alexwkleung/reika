#!/usr/bin/env tsx
// Runs the same scripted turns through the turn loop of two builds and prints the first thing that
// differs: requests byte for byte, every callback in order, the history and totals each turn leaves,
// the files on disk, and the debug log. The instrument for a refactor of `loop.ts` that must change
// nothing (#1435). The expected output is whatever the base build does, so it finds a CHANGE and
// says nothing about whether either build is right.
//
// The base runs twice, and a scenario whose two base runs differ is reported as unstable, so noise
// can neither pass for a regression nor hide one. Each scenario also names what its trace must
// contain: one that never reached its path fails rather than comparing equal.
//
// What it cannot see: a path no scenario drives. Before moving a block, break the old code on
// purpose (drop a write, swap a return) and check that this or the suite notices.
//
// Usage:
//   npx tsx evals/loop-compare.ts [--base=main] [--head=<ref>] [--only=<substring>] [--keep]
//
// `--head` defaults to the working tree, uncommitted changes included. `--keep` leaves the traces
// on disk. Both builds use this checkout's node_modules.
import { execFileSync, spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { MODULES, SCENARIOS, SMALL, type Scenario } from './_loopscenarios.js';

const repoRoot = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (name: string): string | undefined =>
  args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const base = flag('base') ?? 'main';
const head = flag('head');
const only = flag('only') ?? '';
const keep = args.includes('--keep');
const CHILD_TIMEOUT_MS = 60_000;

// Short and of fixed length: the build's path is in the prompt, so its length moves the payload cap.
const root = mkdtempSync('/tmp/reika-cmp-');

// What a build reads at run time; `docs` because the prompt names it when it is there.
const BUILD_PATHS = ['src', 'docs', 'skills', 'package.json', 'tsconfig.json'];

function exportBuild(dest: string, ref: string | undefined): void {
  mkdirSync(dest);
  if (ref) {
    const tar = execFileSync('git', ['-C', repoRoot, 'archive', ref, ...BUILD_PATHS], {
      maxBuffer: 1 << 30,
    });
    execFileSync('tar', ['-x', '-C', dest], { input: tar });
  } else {
    const list = ['-C', repoRoot, 'ls-files', '-z', '-co', '--exclude-standard', ...BUILD_PATHS];
    const files = execFileSync('git', list, { maxBuffer: 1 << 28 })
      .toString()
      .split('\0');
    for (const f of files) {
      // A deleted file is still listed until the deletion is staged.
      if (f && existsSync(join(repoRoot, f)))
        cpSync(join(repoRoot, f), join(dest, f), { recursive: true });
    }
  }
  symlinkSync(join(repoRoot, 'node_modules'), join(dest, 'node_modules'));
}

function writeFixture(cwd: string): void {
  const steps = (name: string): string =>
    Array.from(
      { length: 14 },
      (_, i) =>
        `export function ${name}Step${i}(input: number[]): number {\n` +
        `  // step ${i} of the ${name} pipeline folds its input into a running total\n` +
        `  return input.reduce((acc, value) => acc + value * ${i + 1}, ${i});\n}\n`,
    ).join('\n');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  for (const m of MODULES) writeFileSync(join(cwd, `src/${m}.ts`), steps(m));
  SMALL.forEach((f, i) => writeFileSync(join(cwd, `src/${f}.ts`), `export const a${i} = ${i};\n`));
}

// Only what differs between two runs of ONE build: paths, the port, and random or process ids.
function normalize(trace: string, dirs: string[]): string {
  let text = trace;
  for (const d of dirs) text = text.split(`/private${d}`).join('<dir>').split(d).join('<dir>');
  // Numbered by first appearance, so two payloads swapped for each other still show.
  const payloads = new Map<string, string>();
  return text
    .replace(/"payloadId":"(\w+)"/g, (_, id: string) => {
      if (!payloads.has(id)) payloads.set(id, `payload-${payloads.size + 1}`);
      return `"payloadId":"${payloads.get(id)}"`;
    })
    .replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:<port>')
    .replace(/reika-[0-9a-f]{6}\b/g, 'reika-<id>')
    .replace(/\bpid=\d+/g, 'pid=<pid>')
    .replace(/\bt=\d+(\.\d+)?s?/g, 't=<uptime>');
}

let slot = 100;
async function trace(build: string, scenario: Scenario, stable: string): Promise<string> {
  const dir = join(root, `w${slot++}`);
  const cwd = join(dir, 'project');
  writeFixture(cwd);
  mkdirSync(join(dir, 'home'));
  const out = join(dir, 'trace.txt');
  // Nothing from the developer's shell may switch a flag in either build.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('REIKA_')),
  );
  const child = spawn(
    join(repoRoot, 'node_modules/.bin/tsx'),
    [join(repoRoot, 'evals/_looptrace.ts'), build, scenario.name, cwd, out],
    {
      cwd,
      env: {
        ...env,
        HOME: join(dir, 'home'),
        REIKA_DEBUG: '1',
        REIKA_DEBUG_FILE: join(dir, 'debug.log'),
        REIKA_PREFIX_STABLE: stable,
        ...scenario.env,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: CHILD_TIMEOUT_MS,
    },
  );
  let stderr = '';
  child.stderr.on('data', d => (stderr += d));
  await new Promise(done => child.on('close', done));
  if (!existsSync(out)) throw new Error(`no trace from ${build}\n${stderr.slice(-1500)}`);
  const text = normalize(readFileSync(out, 'utf8'), [dir, build]);
  writeFileSync(out, text);
  return text;
}

function firstDifference(a: string, b: string): string | undefined {
  if (a === b) return undefined;
  const [x, y] = [a.split('\n'), b.split('\n')];
  let i = 0;
  while (x[i] === y[i]) i++;
  const [p, q] = [x[i] ?? '(end of trace)', y[i] ?? '(end of trace)'];
  let at = 0;
  while (at < p.length && p[at] === q[at]) at++;
  // The line's head says what the event is; the window says where inside a long one it changed.
  const show = (s: string): string =>
    at < 80 ? s.slice(0, 260) : `${s.slice(0, 50)} … ${s.slice(at - 60, at + 160)}`;
  const before = x.slice(Math.max(0, i - 2), i).map(l => `      ${l.slice(0, 140)}`);
  return [`    line ${i + 1}:`, ...before, `    - ${show(p)}`, `    + ${show(q)}`].join('\n');
}

function missedPath(scenario: Scenario, text: string): string | undefined {
  const has = (p: string | RegExp): boolean =>
    typeof p === 'string' ? text.includes(p) : p.test(text);
  const missing = scenario.reaches.filter(p => !has(p));
  const extra = (scenario.avoids ?? []).filter(has);
  if (!missing.length && !extra.length) return undefined;
  return `    missing: ${missing.join(', ') || '-'}   unexpected: ${extra.join(', ') || '-'}`;
}

async function compare(scenario: Scenario, stable: string): Promise<[string, string?]> {
  try {
    const before = await trace(join(root, 'a'), scenario, stable);
    const again = await trace(join(root, 'a'), scenario, stable);
    const after = await trace(join(root, 'b'), scenario, stable);
    const missed = missedPath(scenario, before);
    if (missed) return ['NOT REACHED', missed];
    const noise = firstDifference(before, again);
    if (noise) return ['UNSTABLE', noise];
    const diff = firstDifference(before, after);
    return diff ? ['DIFFERENT', diff] : ['same'];
  } catch (e) {
    return ['FAILED', `    ${String(e)}`];
  }
}

let bad = 0;
try {
  exportBuild(join(root, 'a'), base);
  exportBuild(join(root, 'b'), head);
  console.log(`base ${base}  vs  ${head ?? 'working tree'}\n`);
  const jobs = SCENARIOS.filter(s => s.name.includes(only)).flatMap(s =>
    ['1', '0'].map(stable => ({ s, stable })),
  );
  if (!jobs.length) throw new Error(`no scenario matches --only=${only}`);
  const queue = [...jobs];
  const worker = async (): Promise<void> => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const [verdict, detail] = await compare(job.s, job.stable);
      if (verdict !== 'same') bad++;
      console.log(`${verdict.padEnd(12)} ${job.s.name} (prefix-stable ${job.stable})`);
      if (detail) console.log(detail);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, cpus().length) }, worker));
  console.log(`\n${jobs.length - bad} of ${jobs.length} the same`);
} finally {
  if (keep) console.log(`traces: ${root}`);
  else rmSync(root, { recursive: true, force: true });
}
process.exitCode = bad ? 1 : 0;
