#!/usr/bin/env tsx
// Where a background-task fixture run's wall time went (#1174): the model working, tools running,
// or neither — waiting. Total elapsed is too noisy at three runs per arm to show the overlap the
// tool is for; the split is what moves. With the flag off the suite's two runs sit in `tools`
// (bash blocks); with it on, a run that overlapped moves that time out of `tools` without growing
// `wait`, and a run that launched and then waited moves it into `wait` instead.
//
// Reads the saved eval records (~/.config/reika/evals) and the REIKA_DEBUG log each run wrote
// (~/.config/reika/logs), matched by start time. Model time per round is the engine's own
// numbers from the `round=` line: prompt_ms plus completion tokens at that round's decode rate.
//
// Usage:
//   npx tsx evals/background-report.ts background-task-hinted
//   npx tsx evals/background-report.ts background-task-hinted inkling-2-mini-fast-low
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const EVALS = join(homedir(), '.config/reika/evals');
const LOGS = join(homedir(), '.config/reika/logs');
// How far a log's start may sit from the run's start (record time minus elapsed).
const MATCH_SLACK_MS = 10_000;

type Run = {
  file: string;
  flag: string;
  model: string;
  pass: boolean;
  note: string;
  wallMs: number;
  modelMs: number;
  toolMs: number;
  rounds: number;
  logFound: boolean;
};

// `2026-12-12T20-05-24-544Z-…` → that instant.
function stampOf(name: string): number {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(name);
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : NaN;
}

function modelMsFromLog(text: string): { ms: number; rounds: number } {
  let ms = 0;
  let rounds = 0;
  for (const line of text.split('\n')) {
    if (!/ round=\d+ sentEstimate=/.test(line)) continue;
    rounds++;
    const prompt = Number(/ prompt_ms=(\d+)/.exec(line)?.[1] ?? 0);
    const completion = Number(/ completion=~?(\d+)/.exec(line)?.[1] ?? 0);
    const rate =
      Number(/ decode=([\d.]+)tok\/s/.exec(line)?.[1]) ||
      Number(/ smoothed=([\d.]+)tok\/s/.exec(line)?.[1]) ||
      0;
    ms += prompt + (rate > 0 ? (completion / rate) * 1000 : 0);
  }
  return { ms, rounds };
}

function main(): void {
  const [fixture, model] = process.argv.slice(2);
  if (!fixture) {
    process.stdout.write('usage: background-report.ts <fixture> [model]\n');
    process.exit(1);
  }
  const logs = readdirSync(LOGS)
    .filter(f => f.endsWith('.log') && f !== 'latest.log')
    .map(f => ({ f, start: stampOf(f) }));
  const runs: Run[] = [];
  for (const file of readdirSync(EVALS).sort()) {
    if (!file.includes(`-${fixture}-`)) continue;
    const rec = JSON.parse(readFileSync(join(EVALS, file), 'utf8')) as {
      fixture: string;
      flags: string;
      model: string;
      elapsedMs: number;
      result: { pass: boolean; note?: string; reason?: string };
      messages: { role: string; durationMs?: number }[];
    };
    if (rec.fixture !== fixture || (model && rec.model !== model)) continue;
    const start = stampOf(file) - rec.elapsedMs;
    const log = logs
      .filter(l => Math.abs(l.start - start) < MATCH_SLACK_MS)
      .sort((a, b) => Math.abs(a.start - start) - Math.abs(b.start - start))[0];
    const timing = log ? modelMsFromLog(readFileSync(join(LOGS, log.f), 'utf8')) : undefined;
    runs.push({
      file: file.slice(0, 19),
      flag:
        (/background-task=(\S+)/.exec(rec.flags)?.[1] ?? '-') +
        '/' +
        (/background-auto=(\S+)/.exec(rec.flags)?.[1] ?? '-'),
      model: rec.model,
      pass: rec.result.pass,
      note: rec.result.note ?? rec.result.reason ?? '',
      wallMs: rec.elapsedMs,
      modelMs: timing?.ms ?? 0,
      toolMs: rec.messages.reduce((n, m) => n + (m.role === 'tool' ? (m.durationMs ?? 0) : 0), 0),
      rounds: timing?.rounds ?? 0,
      logFound: !!log,
    });
  }
  if (runs.length === 0) {
    process.stdout.write(`no runs of ${fixture}${model ? ` on ${model}` : ''}\n`);
    return;
  }
  const s = (ms: number): string => `${Math.round(ms / 1000)}s`.padStart(5);
  process.stdout.write(
    'run                  flag model                     wall model tools  wait rounds\n',
  );
  for (const r of runs) {
    const wait = r.wallMs - r.modelMs - r.toolMs;
    process.stdout.write(
      `${r.file}  ${r.flag.padEnd(4)} ${r.model.padEnd(24)} ${s(r.wallMs)} ${r.logFound ? s(r.modelMs) : '    ?'} ` +
        `${s(r.toolMs)} ${r.logFound ? s(wait) : '    ?'} ${String(r.rounds).padStart(6)}  ` +
        `${r.pass ? 'pass' : 'FAIL'}: ${r.note}\n`,
    );
  }
  for (const flag of [...new Set(runs.map(r => r.flag))].sort()) {
    const arm = runs.filter(r => r.flag === flag && r.logFound);
    if (arm.length === 0) continue;
    const mean = (f: (r: Run) => number): number => arm.reduce((n, r) => n + f(r), 0) / arm.length;
    process.stdout.write(
      `mean flag=${flag} (n=${arm.length}, ${arm.filter(r => r.pass).length} pass): ` +
        `wall ${s(mean(r => r.wallMs)).trim()}, model ${s(mean(r => r.modelMs)).trim()}, ` +
        `tools ${s(mean(r => r.toolMs)).trim()}, wait ${s(mean(r => r.wallMs - r.modelMs - r.toolMs)).trim()}\n`,
    );
  }
}

main();
