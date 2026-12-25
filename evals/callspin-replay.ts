#!/usr/bin/env tsx
// Replays every saved tool call through the repeat check (`src/agent/callspin.ts`), stepped the way
// the stream is, and lists what it would stop and what came closest. Re-run it before moving either
// number, and read each listed call before deciding whether it is a loop. It reads one user's
// private history, so say whose when quoting it.
//
// Usage: npx tsx evals/callspin-replay.ts [file or directory ...]
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CALL_SPIN_DEBOUNCE,
  CALL_SPIN_MIN_CHARS,
  CALL_SPIN_RATIO,
  callSpinSignal,
} from '../src/agent/callspin.js';

const LISTED = 15;

function collectFiles(target: string, out: string[]): string[] {
  const st = statSync(target, { throwIfNoEntry: false });
  if (!st) return out;
  if (st.isFile()) {
    if (target.endsWith('.jsonl')) out.push(target);
    return out;
  }
  for (const name of readdirSync(target)) collectFiles(join(target, name), out);
  return out;
}

type Judged = { file: string; tool: string; chars: number; ratio: number; stoppedAt?: number };

function judge(file: string, tool: string, args: string): Judged {
  let ratio = 0;
  for (let n = CALL_SPIN_MIN_CHARS; ; n = Math.min(n + CALL_SPIN_DEBOUNCE, args.length)) {
    const reading = callSpinSignal(args.slice(0, n));
    ratio = Math.max(ratio, reading.ratio);
    if (reading.spinning) return { file, tool, chars: args.length, ratio, stoppedAt: n };
    if (n >= args.length) return { file, tool, chars: args.length, ratio };
  }
}

type Row = { toolCalls?: { name: string; args?: unknown }[] };

const targets = process.argv.slice(2);
const files = (targets.length ? targets : [join(homedir(), '.config', 'reika', 'history')]).flatMap(
  t => collectFiles(t, []),
);
const seen = new Set<string>();
const judged: Judged[] = [];
let total = 0;
for (const file of files) {
  let rows: Row[];
  try {
    rows = readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as Row);
  } catch {
    continue;
  }
  for (const call of rows.flatMap(r => r.toolCalls ?? [])) {
    total++;
    const args = JSON.stringify(call.args ?? {});
    // The same call is saved again by /save and by a resume.
    if (args.length < CALL_SPIN_MIN_CHARS || seen.has(args)) continue;
    seen.add(args);
    judged.push(judge(file, call.name, args));
  }
}

judged.sort((a, b) => b.ratio - a.ratio);
console.log(
  `${files.length} files, ${total} calls, ${judged.length} distinct ones of ${CALL_SPIN_MIN_CHARS}+ chars`,
);
console.log(`stopped at ratio >= ${CALL_SPIN_RATIO}: ${judged.filter(j => j.stoppedAt).length}\n`);
for (const j of judged.slice(0, LISTED)) {
  const stopped = j.stoppedAt ? `STOPPED at ${j.stoppedAt}` : '';
  console.log(
    `${j.ratio.toFixed(3)}  ${j.tool.padEnd(10)} ${String(j.chars).padStart(6)} chars  ${j.file.split('/').at(-1)}  ${stopped}`,
  );
}
