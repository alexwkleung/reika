#!/usr/bin/env tsx
// Controlled A/B for the resume nudge (#1214). A whole-run A/B gives each arm a different situation
// — carries land on different thoughts after different tool results — so a few runs cannot separate
// the wording from everything else. The nudge decides one thing, the round after a carry, so this
// freezes that moment from saved sessions and samples only that round, many times per arm, with the
// request byte-identical but for the nudge. The prefix is shared, so after the first sample the
// engine's cache covers it and each sample costs its generation.
//
//   pnpm exec tsx evals/nudge-replay.ts [--samples=10] [--arms=base,think,think-v2]
//     (any arm + `-reasoning` carries the tail in the reasoning channel instead of the reply)
//     [--profile=<name>] [--max-tokens=4096] [--last-only] <session.jsonl ...>
//   pnpm exec tsx evals/nudge-replay.ts --resume=<rows.jsonl>   (after ctrl-c; same arguments)
//
// Each sample is read mechanically (_nudgereplay.ts): `thought` (reasoning first), `leak` (the
// thinking went into the reply), `acted-gather` / `acted-commit` (a call with no thinking that only
// looks, or that changes something), plus `restart` (a call identical to one already made). It
// answers what the next round does, not whether the turn ends well; confirm a winner with a few
// whole runs after. Calls a model, so it cannot run in CI.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { Message, ToolCall } from '../src/types.js';
import {
  type CarryMoment,
  type SampleKind,
  type SampleReading,
  findCarryMoments,
  momentHistory,
  readSample,
} from './_nudgereplay.js';

// Pinned before the session modules load, as the eval runner pins them: the tool list (part of the
// request) must not depend on this machine's MCP servers or browser.
process.env.REIKA_MCP = '0';
process.env.REIKA_CDP_SEARCH = '0';

const { continueNudge } = await import('../src/agent/continuation.js');
const { buildRoundZeroPrefix } = await import('../src/agent/roundzero.js');
const { callModel } = await import('../src/provider/client.js');
const { createSession } = await import('../src/session.js');
const { loadSession } = await import('../src/store/sessions.js');

// The think arm without "then give your answer or call the next tool", which read as "wrap up" in
// the first whole-run A/B: two replies dropped their thinking to "just write code".
const THINK_V2 =
  '(your previous response was cut off at the token limit while you were still reasoning. the ' +
  'text above is that reasoning, your own — it ends mid-thought. pick the thought up in your ' +
  'thinking from where it stops. any earlier part was trimmed to fit; what remains is your most ' +
  'recent working. do not start over, and do not re-run tools you have already called — their ' +
  'results are above.)';
const ARMS: Record<string, string> = {
  base: continueNudge('base'),
  think: continueNudge('think'),
  'think-v2': THINK_V2,
};

// A sample is stopped once its kind is decided, so a long thought costs no more than it must.
const STOP_CONTENT_CHARS = 1500;
const STOP_REASONING_CHARS = 6000;

// --resume reads the arguments the run started with, so the plan and arm order come out the same.
const resumePath = process.argv.find(a => a.startsWith('--resume='))?.slice('--resume='.length);
const args: string[] = resumePath
  ? (JSON.parse(readFileSync(`${resumePath}.args.json`, 'utf8')) as string[])
  : process.argv.slice(2);
const opt = (name: string): string | undefined =>
  args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const samples = Number(opt('samples') ?? 10);
const arms = (opt('arms') ?? 'base,think,think-v2').split(',');
const maxTokens = Number(opt('max-tokens') ?? 4096);
const lastOnly = args.includes('--last-only');
const files = args.filter(a => !a.startsWith('--'));
// `think-reasoning` is the think nudge with the tail carried as reasoning rather than as the reply.
const armSpec = (arm: string): { nudge: string; tailIn: 'content' | 'reasoning' } =>
  arm.endsWith('-reasoning')
    ? { nudge: ARMS[arm.slice(0, -'-reasoning'.length)], tailIn: 'reasoning' }
    : { nudge: ARMS[arm], tailIn: 'content' };
for (const a of arms)
  if (!armSpec(a).nudge)
    throw new Error(`unknown arm ${a} (${Object.keys(ARMS)}, each ±-reasoning)`);
if (files.length === 0) {
  console.error('usage: nudge-replay.ts [--samples=N] [--arms=a,b] <session.jsonl ...>');
  process.exit(1);
}

// The openings ride the rows so a classification can be checked by reading what the model wrote.
const HEAD_CHARS = 400;
type Row = SampleReading & {
  file: string;
  moment: number;
  carries: number;
  arm: string;
  reasoningHead: string;
  contentHead: string;
  // Each call with its arguments, so a row can be re-read under a later rule.
  callArgs: string[];
};
const rows: Row[] = [];
const sessions = new Map<string, Awaited<ReturnType<typeof createSession>>>();

// Rows are appended as each sample lands, so an interrupted run keeps what it measured.
const outDir = join(homedir(), '.config', 'reika', 'evals');
mkdirSync(outDir, { recursive: true });
const out =
  resumePath ??
  join(outDir, `nudge-replay-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
if (!resumePath) writeFileSync(`${out}.args.json`, JSON.stringify(args));
// Samples already in the rows file, per moment and arm, are skipped on a resume.
const owed = new Map<string, number>();
const sampleKey = (file: string, moment: number, arm: string): string =>
  `${file}\0${moment}\0${arm}`;
if (resumePath)
  for (const line of readFileSync(out, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as Row;
    rows.push(row);
    const key = sampleKey(row.file, row.moment, row.arm);
    owed.set(key, (owed.get(key) ?? 0) + 1);
  }
process.on('SIGINT', () => {
  console.log(`\nstopped after ${rows.length} samples. resume with:`);
  console.log(`  pnpm exec tsx evals/nudge-replay.ts --resume=${out}`);
  process.exit(130);
});

// Every moment is found up front, so progress can say how much of the run is left.
type Plan = { file: string; cwd: string; model?: string; agent: Message[]; moments: CarryMoment[] };
const plans: Plan[] = [];
for (const file of files) {
  const header = JSON.parse(readFileSync(file, 'utf8').split('\n')[0]) as {
    cwd: string;
    model?: string;
  };
  const { agent } = await loadSession(file);
  let moments: CarryMoment[] = findCarryMoments(agent);
  if (lastOnly) moments = moments.filter((m, i) => moments[i + 1]?.start !== m.start);
  if (moments.length === 0) console.log(`${basename(file)}: no carries`);
  else plans.push({ file, cwd: header.cwd, model: header.model, agent, moments });
}
const total = plans.reduce((n, p) => n + p.moments.length, 0) * samples * arms.length;
console.log(
  `${total} samples: ${plans.length} sessions, ${samples} per arm per moment, rows → ${out}`,
);
const started = Date.now();
let done = 0;
let ranHere = 0;
const minutes = (ms: number): string =>
  ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)}h` : `${Math.round(ms / 60_000)}m`;

for (const { file, cwd, model, agent, moments } of plans) {
  const key = `${cwd}\0${opt('profile') ?? ''}`;
  let session = sessions.get(key);
  if (!session) {
    session = await createSession({ cwd, canAsk: true, profile: opt('profile') });
    sessions.set(key, session);
  }
  const cfg = session.config;
  if (model && model !== cfg.model)
    console.log(`note: session ran ${model}, replaying on ${cfg.model}`);
  const tools = session.lists.agent;

  for (const [mi, moment] of moments.entries()) {
    console.log(`${basename(file)} moment ${mi} (${moment.cuts.length} carried)`);
    for (let s = 0; s < samples; s++) {
      // Arm order rotates per sample, so a machine heating up over the run is spread across arms.
      for (let k = 0; k < arms.length; k++) {
        const arm = arms[(s + k) % arms.length];
        const key = sampleKey(basename(file), mi, arm);
        if ((owed.get(key) ?? 0) > 0) {
          owed.set(key, owed.get(key)! - 1);
          done++;
          continue;
        }
        process.stdout.write(`  [${done + 1}/${total}] ${arm.padEnd(16)} … `);
        const sampleStart = Date.now();
        const { nudge, tailIn } = armSpec(arm);
        const history = momentHistory(agent, moment, nudge, tailIn);
        const system = buildRoundZeroPrefix({
          history,
          bundle: session.bundle,
          promptMode: 'agent',
          sandbox: cfg.sandbox,
          unattended: cfg.unattended,
          sandboxWritePaths: cfg.sandboxWritePaths,
          autoApprove: cfg.autoApprove,
          tools,
          contextWindow: cfg.contextWindow,
          calibration: 1,
          minGenTokens: cfg.minGenTokens,
        });
        const stop = new AbortController();
        let reasoning = '';
        let content = '';
        const response = await callModel({
          system,
          history,
          tools,
          config: cfg,
          maxTokens,
          stampRenders: false,
          signal: stop.signal,
          onReasoningDelta: d => {
            reasoning += d;
            if (reasoning.length >= STOP_REASONING_CHARS) stop.abort();
          },
          onContentDelta: d => {
            content += d;
            if (content.length >= STOP_CONTENT_CHARS) stop.abort();
          },
        });
        const sample = {
          reasoning: response.reasoning ?? reasoning,
          content: response.content || content,
          toolCalls: response.toolCalls as ToolCall[] | undefined,
        };
        const reading = readSample(sample, history);
        const row: Row = {
          ...reading,
          file: basename(file),
          moment: mi,
          carries: moment.cuts.length,
          arm,
          reasoningHead: sample.reasoning.slice(0, HEAD_CHARS),
          contentHead: sample.content.slice(0, HEAD_CHARS),
          callArgs: (sample.toolCalls ?? []).map(c =>
            `${c.name} ${JSON.stringify(c.args)}`.slice(0, HEAD_CHARS),
          ),
        };
        rows.push(row);
        appendFileSync(out, `${JSON.stringify(row)}\n`);
        done++;
        ranHere++;
        const elapsed = Date.now() - started;
        const left = (elapsed / ranHere) * (total - done);
        console.log(
          `${reading.kind}${reading.restart ? ' (restart)' : ''} ` +
            `(${reading.reasoningChars}r/${reading.contentChars}c, ` +
            `${Math.round((Date.now() - sampleStart) / 1000)}s) · ` +
            `${minutes(elapsed)} in, ~${minutes(left)} left`,
        );
      }
    }
  }
}

// Per arm, over every moment: how the round after the nudge went.
const KINDS: SampleKind[] = [
  'thought',
  'leak',
  'acted-gather',
  'acted-commit',
  'short-reply',
  'empty',
];
console.log(
  `\n${'arm'.padEnd(18)}${['n', ...KINDS, 'restart', 'med-reason'].map(h => h.padStart(14)).join('')}`,
);
for (const arm of arms) {
  const mine = rows.filter(r => r.arm === arm);
  const reasons = mine.map(r => r.reasoningChars).sort((a, b) => a - b);
  const median = reasons.length ? reasons[Math.floor(reasons.length / 2)] : 0;
  const cells = [
    mine.length,
    ...KINDS.map(k => mine.filter(r => r.kind === k).length),
    mine.filter(r => r.restart).length,
    median,
  ];
  console.log(`${arm.padEnd(18)}${cells.map(c => String(c).padStart(14)).join('')}`);
}

console.log(`\nrows: ${out}`);
// MCP is pinned off, so no child outlives the run; exit rather than wait on idle handles.
process.exit(0);
