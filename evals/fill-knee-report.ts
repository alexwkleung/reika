#!/usr/bin/env tsx
// Where do models start losing track of their context: as the window fills, or once the harness
// drops content from it? Two views over REIKA_DEBUG logs, per model, of the rates that rise when a
// model loses track — failed edits, blind edits the read-first gate caught, re-reads of bytes it
// already fetched, reasoning-loop rounds, withdrawn rounds.
//
//   fill (default)  rounds binned by fill (calibrated estimate / compaction threshold), split at the
//                   session's first shed or fold. After one, the 0.7 watermark keeps fill high and an
//                   aged re-read becomes possible at all, so unsplit, the top bins would read as
//                   pressure what is only "after a shrink event".
//   --around-shed   rounds lined up by their offset from each session's first shed or fold. A
//                   session that gets harder as it goes drifts; one hurt by the content it lost steps
//                   at offset 0. `dup-live` is the column to read there: an aged re-read (`dup-aged`)
//                   cannot exist before a shed by construction.
//
// Usage:
//   npx tsx evals/fill-knee-report.ts                      # every log in ~/.config/reika/logs
//   npx tsx evals/fill-knee-report.ts a.log b.log
//   npx tsx evals/fill-knee-report.ts --around-shed --span=8
//   npx tsx evals/fill-knee-report.ts --model=inkling       # substring filter
//   npx tsx evals/fill-knee-report.ts --min-rounds=100      # skip models with fewer rounds
//
// Confounds: rounds before a shed are also early rounds (the `round` column shows how much), and a
// subagent's rounds interleave with its parent's in the same log. This is one user's history, the
// sessions that were kept, not a random sample.
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const BIN_WIDTH = 0.1;
const TOP_BIN = 10;

type Round = {
  index: number;
  fill: number;
  afterShrink: boolean;
  shrinksHere: boolean;
  edits: number;
  editFails: number;
  blindCaught: number;
  reads: number;
  dupLive: number;
  dupAged: number;
  loop: boolean;
  withdrawn: boolean;
};

type Session = { model: string; rounds: Round[] };

const ROUND_RE = /^round=(\d+) mode=\S+ .*\badjusted=(\d+) threshold=(\d+)\b/;
const MODEL_RE = /^endpoint .*\bmodel=(\S+)/;
const SHRINK_RE = /^round=\d+ (prefix-stable batch-age marked=[1-9]|compaction removed=[1-9])/;

function isTestModel(model: string): boolean {
  return /^test(-model)?$/.test(model);
}

// Event lines are attributed to the most recent round line rather than matched by round number: a
// subagent restarts numbering mid-log, and its own estimate line is what its events belong to.
function parseLog(text: string): Session[] {
  const sessions: Session[] = [];
  let session: Session | null = null;
  let shrunk = false;
  let current: Round | null = null;
  for (const raw of text.split('\n')) {
    if (!raw.startsWith('[reika:debug] ')) continue;
    const line = raw.slice('[reika:debug] '.length);
    const modelMatch = MODEL_RE.exec(line);
    if (modelMatch) {
      session = { model: modelMatch[1], rounds: [] };
      sessions.push(session);
      shrunk = false;
      current = null;
      continue;
    }
    const roundMatch = ROUND_RE.exec(line);
    if (roundMatch) {
      current = null;
      const threshold = Number(roundMatch[3]);
      if (!session || !(threshold > 0)) continue;
      current = {
        index: Number(roundMatch[1]),
        fill: Number(roundMatch[2]) / threshold,
        afterShrink: shrunk,
        shrinksHere: false,
        edits: 0,
        editFails: 0,
        blindCaught: 0,
        reads: 0,
        dupLive: 0,
        dupAged: 0,
        loop: false,
        withdrawn: false,
      };
      session.rounds.push(current);
      continue;
    }
    if (SHRINK_RE.test(line)) {
      shrunk = true;
      if (current) current.shrinksHere = true;
    }
    if (!current) continue;
    const body = line.replace(/^round=\d+ /, '');
    if (/^tool-call round=\d+ edit /.test(line)) {
      current.edits++;
      if (!/ edit Edited /.test(line)) current.editFails++;
    } else if (body.startsWith('read-first bounce ') && body.includes('would-land=no')) {
      current.blindCaught++;
    } else if (line.startsWith('read-trace round=')) {
      const cls = /class=(\S+)/.exec(line)?.[1];
      // A regrounded read follows a shell fetch of the same bytes, which the gate asked for.
      if (cls && cls !== 'regrounded') {
        current.reads++;
        if (cls === 'dup-live') current.dupLive++;
        if (cls === 'dup-aged') current.dupAged++;
      }
    } else if (line.startsWith('reasoning-loop ') && /active=true/.test(line)) {
      current.loop = true;
    } else if (body.startsWith('loop-active ') && /withdrawn=true/.test(body)) {
      current.withdrawn = true;
    }
  }
  return sessions;
}

type Tally = {
  rounds: number;
  indexSum: number;
  fillSum: number;
  edits: number;
  editFails: number;
  blindCaught: number;
  reads: number;
  dupLive: number;
  dupAged: number;
  loops: number;
  withdrawn: number;
};

const emptyTally = (): Tally => ({
  rounds: 0,
  indexSum: 0,
  fillSum: 0,
  edits: 0,
  editFails: 0,
  blindCaught: 0,
  reads: 0,
  dupLive: 0,
  dupAged: 0,
  loops: 0,
  withdrawn: 0,
});

function add(t: Tally, r: Round): void {
  t.rounds++;
  t.indexSum += r.index;
  t.fillSum += r.fill;
  t.edits += r.edits;
  t.editFails += r.editFails;
  t.blindCaught += r.blindCaught;
  t.reads += r.reads;
  t.dupLive += r.dupLive;
  t.dupAged += r.dupAged;
  if (r.loop) t.loops++;
  if (r.withdrawn) t.withdrawn++;
}

const pct = (n: number, d: number): string =>
  d === 0 ? '    -' : `${((100 * n) / d).toFixed(0)}%`.padStart(5);

const HEADER =
  '  rounds  round  fill  edits editFail blindCaught  reads dupLive dupAged  loop withdrawn';

function row(label: string, t: Tally): string {
  return [
    `  ${label.padEnd(9)}`,
    String(t.rounds).padStart(6),
    (t.indexSum / t.rounds).toFixed(0).padStart(6),
    (t.fillSum / t.rounds).toFixed(2).padStart(5),
    String(t.edits).padStart(6),
    pct(t.editFails, t.edits).padStart(8),
    pct(t.blindCaught, t.edits + t.blindCaught).padStart(11),
    String(t.reads).padStart(6),
    pct(t.dupLive, t.reads).padStart(7),
    pct(t.dupAged, t.reads).padStart(7),
    pct(t.loops, t.rounds),
    pct(t.withdrawn, t.rounds).padStart(9),
  ].join(' ');
}

function binLabel(i: number): string {
  if (i === TOP_BIN) return `>=${(TOP_BIN * BIN_WIDTH).toFixed(1)}`;
  return `${(i * BIN_WIDTH).toFixed(1)}-${((i + 1) * BIN_WIDTH).toFixed(1)}`;
}

function fillView(byModel: Map<string, Session[]>, minRounds: number): void {
  for (const [model, sessions] of byModel) {
    for (const phase of [false, true]) {
      const bins = Array.from({ length: TOP_BIN + 1 }, emptyTally);
      for (const s of sessions) {
        for (const r of s.rounds) {
          if (r.afterShrink === phase) {
            add(bins[Math.min(TOP_BIN, Math.floor(r.fill / BIN_WIDTH))], r);
          }
        }
      }
      const total = bins.reduce((n, b) => n + b.rounds, 0);
      if (total < minRounds) continue;
      console.log(`\n${model}, ${phase ? 'after' : 'before'} first shed/fold  (${total} rounds)`);
      console.log(`  fill    ${HEADER}`);
      bins.forEach((b, i) => {
        if (b.rounds > 0) console.log(row(binLabel(i), b));
      });
    }
  }
}

function aroundShedView(byModel: Map<string, Session[]>, minRounds: number, span: number): void {
  for (const [model, sessions] of byModel) {
    const offsets = new Map<number, Tally>();
    let events = 0;
    for (const s of sessions) {
      const at = s.rounds.findIndex(r => r.shrinksHere);
      if (at < 0) continue;
      events++;
      for (let k = Math.max(0, at - span); k <= Math.min(s.rounds.length - 1, at + span); k++) {
        const t = offsets.get(k - at) ?? emptyTally();
        offsets.set(k - at, t);
        add(t, s.rounds[k]);
      }
    }
    const total = [...offsets.values()].reduce((n, t) => n + t.rounds, 0);
    if (total < minRounds) continue;
    console.log(`\n${model}, around the first shed/fold  (${events} sessions, ${total} rounds)`);
    console.log(`  offset  ${HEADER}`);
    for (let k = -span; k <= span; k++) {
      const t = offsets.get(k);
      if (t) console.log(row(k > 0 ? `+${k}` : String(k), t));
    }
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined =>
    args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const modelFilter = flag('model') ?? null;
  const minRounds = Number(flag('min-rounds') ?? 50);
  const span = Number(flag('span') ?? 8);
  let files = args.filter(a => !a.startsWith('--'));
  if (files.length === 0) {
    const dir = join(homedir(), '.config', 'reika', 'logs');
    files = readdirSync(dir)
      .filter(f => f.endsWith('.log') && f !== 'latest.log')
      .map(f => join(dir, f));
  }
  const byModel = new Map<string, Session[]>();
  for (const file of files) {
    for (const s of parseLog(readFileSync(file, 'utf8'))) {
      if (isTestModel(s.model) || (modelFilter && !s.model.includes(modelFilter))) continue;
      byModel.set(s.model, [...(byModel.get(s.model) ?? []), s]);
    }
  }
  const sorted = new Map([...byModel.entries()].sort((a, b) => a[0].localeCompare(b[0])));

  console.log(`${files.length} logs. fill = calibrated estimate / compaction threshold.`);
  console.log('editFail: of edit calls. blindCaught: read-first bounces that would not have');
  console.log('landed, of edit attempts. dupLive/dupAged: of reads. loop/withdrawn: of rounds.');
  if (args.includes('--around-shed')) aroundShedView(sorted, minRounds, span);
  else fillView(sorted, minRounds);
}

main();
