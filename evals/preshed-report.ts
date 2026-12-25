#!/usr/bin/env tsx
// Does a pre-shed pressure line have anything to shrink?
//
// `fill-knee-report` measures HARM by fill and shows the failure columns stepping at the shed, not
// before it — so the question a pre-shed notice has to answer is not "is the model failing yet"
// but "how did the run ARRIVE at the shed". Three things decide whether a line saying "read
// narrowly, batch this round, then dispatch the edit once" can move anything:
//
//   * the arrival — rounds of tool output that went in, and the largest single call among them.
//     Ten rounds of small reads is volume a narrower habit can cut; one read that alone crosses
//     the threshold is not.
//   * the window's own composition at that moment (`payloads≈ / reasoning≈ / summaries≈ / sys≈`
//     off the round line). Payloads are what a read instruction can steer; the model's reasoning
//     and the fixed system block are not.
//   * whether the event was avoidable at all: `short=0` on the batch-age line means the sweep
//     reached its low watermark; `short>0` means it ran dry and the fold in the same event was
//     forced by content no sweep could touch.
//
// Usage:
//   npx tsx evals/preshed-report.ts                  # arrival at the first event, per model
//   npx tsx evals/preshed-report.ts --events         # every event, incl. repeat-event spacing
//   npx tsx evals/preshed-report.ts a.log b.log
//   npx tsx evals/preshed-report.ts --model=inkling --min-events=10
//
// Confounds: a session is one `endpoint` line, so a subagent or a /model switch is its own
// session. "pre-rounds" counts round LINES, not the log's round index, because a subagent restarts
// numbering. The composition shares come from the last estimate logged before the event, which is
// the request whose growth triggered it (`at` is the round the event fired on).
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MODEL_RE = /^endpoint .*\bmodel=(\S+)/;
const ROUND_RE =
  /^round=(\d+) mode=(\S+) .*adjusted=(\d+) threshold=(\d+) .*sys≈(\d+)t reasoning≈(\d+)t summaries≈(\d+)t payloads≈(\d+)t/;
const AGE_RE =
  /^round=\d+ prefix-stable batch-age marked=(\d+) bulk=(\d+) crumbs=(\d+) args=(\d+) kept=(\d+) short=(\d+)/;
const FOLD_RE = /^round=\d+ compaction removed=(\d+)/;
const CALL_RE = /^tool-call round=\d+ (\S+) /;
const CALL_BYTES_RE = /\((\d+) bytes output\)/;
const READ_RE = /^read-trace round=\d+ class=(\S+)/;

// Rounds elapsed before the event, binned. The low bins are the case a pre-shed line can act on
// (room to be narrower); the high ones are runs that were already long when the window filled.
const ARRIVAL_BINS: Array<[number, number]> = [
  [1, 2],
  [3, 4],
  [5, 8],
  [9, 12],
  [13, 19],
  [20, Number.POSITIVE_INFINITY],
];

type Round = {
  fill: number;
  adjusted: number;
  // The compaction threshold in tokens: the window minus the generation reserve. Printed because
  // arrivals from a 24k and a 200k window otherwise pool into one mean, and the read sizes a
  // narrower-habit line would ask for scale with it.
  threshold: number;
  sys: number;
  reasoning: number;
  summaries: number;
  payloads: number;
  calls: number;
  maxCallBytes: number;
  reads: number;
};

type RawEvent = {
  // Index into Session.rounds of the round the event fired on; -1 when none had been logged yet.
  at: number;
  marked: number;
  bulk: number;
  kept: number;
  short: number;
  removed: number;
  aged: boolean;
};

type Event = {
  at: number;
  // The last round before the event: its composition is the window the event was decided on.
  pre: Round | null;
  // Rounds since the previous event, and what the model read across them — the arrival. The reads
  // that filled the window are spread over this span; `pre` alone only says what the last one was.
  roundsBefore: number;
  // Read-trace lines in the arrival (every inspection: read, and bash fetches the gate traced).
  reads: number;
  // Non-read tool calls in the arrival, and their largest single output. `read` logs no
  // `tool-call` line at all (it logs `read-trace`), so these two undercount reads by design, and
  // the byte figure is what the call PRODUCED — a capped payload entered the window far smaller.
  calls: number;
  maxCall: number;
  // Payload tokens the arrival ADDED: the pre-event round's `payloads≈` less the previous event's
  // round. The one volume number that covers every tool, since the round line sums the history.
  added: number;
  marked: number;
  bulk: number;
  kept: number;
  short: number;
  folded: boolean;
};

type Session = { model: string; rounds: Round[]; raws: RawEvent[] };

function isTestModel(model: string): boolean {
  return /^test(-model)?$/.test(model);
}

// Event lines are attributed to the most recent round line rather than matched by round number: a
// subagent restarts numbering mid-log, and its own estimate line is what its events belong to.
function parseLog(text: string): Session[] {
  const sessions: Session[] = [];
  let session: Session | null = null;
  let current: Round | null = null;
  for (const raw of text.split('\n')) {
    if (!raw.startsWith('[reika:debug] ')) continue;
    const line = raw.slice('[reika:debug] '.length);
    const modelMatch = MODEL_RE.exec(line);
    if (modelMatch) {
      session = { model: modelMatch[1], rounds: [], raws: [] };
      sessions.push(session);
      current = null;
      continue;
    }
    if (!session) continue;
    const roundMatch = ROUND_RE.exec(line);
    if (roundMatch) {
      const threshold = Number(roundMatch[4]);
      const adjusted = Number(roundMatch[3]);
      if (!(threshold > 0)) {
        current = null;
        continue;
      }
      current = {
        fill: adjusted / threshold,
        adjusted,
        threshold,
        sys: Number(roundMatch[5]),
        reasoning: Number(roundMatch[6]),
        summaries: Number(roundMatch[7]),
        payloads: Number(roundMatch[8]),
        calls: 0,
        maxCallBytes: 0,
        reads: 0,
      };
      session.rounds.push(current);
      continue;
    }
    // An event with no round line ahead of it is still an event; it just has no arrival to report.
    const at = current ? session.rounds.length - 1 : -1;
    const ageMatch = AGE_RE.exec(line);
    if (ageMatch) {
      session.raws.push({
        at,
        marked: Number(ageMatch[1]),
        bulk: Number(ageMatch[2]),
        kept: Number(ageMatch[5]),
        short: Number(ageMatch[6]),
        removed: 0,
        aged: true,
      });
      continue;
    }
    const foldMatch = FOLD_RE.exec(line);
    if (foldMatch) {
      const removed = Number(foldMatch[1]);
      // `removed=0` is a fold the keep budget refused: the counter did not move, so nothing shrank.
      if (removed > 0) {
        session.raws.push({ at, marked: 0, bulk: 0, kept: 0, short: 0, removed, aged: false });
      }
      continue;
    }
    if (!current) continue;
    if (CALL_RE.test(line)) {
      current.calls++;
      const bytes = Number(CALL_BYTES_RE.exec(line)?.[1] ?? 0);
      if (bytes > current.maxCallBytes) current.maxCallBytes = bytes;
    } else if (READ_RE.test(line)) {
      current.reads++;
    }
  }
  return sessions;
}

// One shed and the fold it forced land on the same round and are one event (#426): the note is
// written before the shed, the shed and fold then go out on the same request.
function finalize(session: Session): Event[] {
  const merged: RawEvent[] = [];
  for (const r of session.raws) {
    const last = merged[merged.length - 1];
    if (last && last.at === r.at) {
      last.marked += r.marked;
      last.bulk += r.bulk;
      last.kept += r.kept;
      last.short += r.short;
      last.removed += r.removed;
      last.aged = last.aged || r.aged;
    } else {
      merged.push({ ...r });
    }
  }
  let prevAt = -1;
  return merged.map(r => {
    const roundsBefore = r.at - prevAt;
    let reads = 0;
    let calls = 0;
    let maxCall = 0;
    // The arrival ends at the round BEFORE the event: the event's own round is the request the
    // shrink is applied to, so nothing in it has been read yet.
    for (let k = Math.max(0, prevAt + 1); k < r.at; k++) {
      const round = session.rounds[k];
      reads += round.reads;
      calls += round.calls;
      if (round.maxCallBytes > maxCall) maxCall = round.maxCallBytes;
    }
    const pre = r.at > 0 ? session.rounds[r.at - 1] : null;
    const base = prevAt >= 0 ? session.rounds[prevAt].payloads : 0;
    const added = pre ? Math.max(0, pre.payloads - base) : 0;
    prevAt = r.at;
    return {
      at: r.at,
      pre,
      roundsBefore,
      reads,
      calls,
      maxCall,
      added,
      marked: r.marked,
      bulk: r.bulk,
      kept: r.kept,
      short: r.short,
      folded: r.removed > 0,
    };
  });
}

type Tally = {
  events: number;
  fills: number;
  payload: number;
  reason: number;
  summar: number;
  sys: number;
  withPre: number;
  win: number;
  reads: number;
  calls: number;
  maxCall: number;
  added: number;
  marked: number;
  bulk: number;
  kept: number;
  keptPos: number;
  shortPos: number;
  folded: number;
  spacing: number;
  short: number;
};

const emptyTally = (): Tally => ({
  events: 0,
  fills: 0,
  payload: 0,
  reason: 0,
  summar: 0,
  sys: 0,
  withPre: 0,
  win: 0,
  reads: 0,
  calls: 0,
  maxCall: 0,
  added: 0,
  marked: 0,
  bulk: 0,
  kept: 0,
  keptPos: 0,
  shortPos: 0,
  folded: 0,
  spacing: 0,
  short: 0,
});

function add(t: Tally, e: Event): void {
  t.events++;
  t.spacing += e.roundsBefore;
  t.reads += e.reads;
  t.calls += e.calls;
  t.added += e.added;
  if (e.maxCall > t.maxCall) t.maxCall = e.maxCall;
  t.marked += e.marked;
  t.bulk += e.bulk;
  t.kept += e.kept;
  if (e.kept > 0) t.keptPos++;
  t.short += e.short;
  if (e.short > 0) t.shortPos++;
  if (e.folded) t.folded++;
  if (e.pre && e.pre.adjusted > 0) {
    const pre = e.pre;
    t.withPre++;
    t.win += pre.threshold;
    t.fills += pre.fill;
    t.payload += pre.payloads / pre.adjusted;
    t.reason += pre.reasoning / pre.adjusted;
    t.summar += pre.summaries / pre.adjusted;
    t.sys += pre.sys / pre.adjusted;
  }
}

const pct = (n: number, d: number): string =>
  d === 0 ? '    -' : `${((100 * n) / d).toFixed(0)}%`.padStart(5);

const kb = (bytes: number): string => (bytes === 0 ? '-' : `${Math.round(bytes / 1024)}k`);

const kt = (tokens: number): string =>
  tokens === 0 ? '-' : tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);

const HEADER =
  '  events  fill  win  payload  reason  summar    sys  reads  calls  added maxOut  marked  bulk short>0  fold';

function row(label: string, t: Tally): string {
  const w = t.withPre;
  return [
    `  ${label.padEnd(9)}`,
    String(t.events).padStart(6),
    (w ? t.fills / w : 0).toFixed(2).padStart(6),
    kt(Math.round(t.win / t.events)).padStart(5),
    pct(t.payload, w).padStart(8),
    pct(t.reason, w).padStart(7),
    pct(t.summar, w).padStart(7),
    pct(t.sys, w).padStart(6),
    (t.reads / t.events).toFixed(1).padStart(6),
    (t.calls / t.events).toFixed(1).padStart(6),
    kt(Math.round(t.added / t.events)).padStart(6),
    kb(t.maxCall).padStart(6),
    (t.marked / t.events).toFixed(1).padStart(7),
    (t.bulk / t.events).toFixed(1).padStart(5),
    pct(t.shortPos, t.events).padStart(7),
    pct(t.folded, t.events),
  ].join(' ');
}

function binOf(rounds: number): number {
  const i = ARRIVAL_BINS.findIndex(([lo, hi]) => rounds >= lo && rounds <= hi);
  return i < 0 ? 0 : i;
}

function binLabel(i: number): string {
  const [lo, hi] = ARRIVAL_BINS[i];
  return Number.isFinite(hi) ? `${lo}-${hi}` : `${lo}+`;
}

function arrivalView(byModel: Map<string, Session[]>, minEvents: number): void {
  for (const [model, sessions] of byModel) {
    const perSession = sessions.map(finalize).filter(es => es.length > 0);
    const events = perSession.flat();
    // First event only: the arrival a pre-shed line would have to intervene in is the first one,
    // before any recap or aged summary has told the model anything about the window.
    const firsts = perSession.map(es => es[0]);
    if (events.length < minEvents || firsts.length === 0) continue;
    const bins = ARRIVAL_BINS.map(emptyTally);
    for (const e of firsts) add(bins[binOf(e.roundsBefore)], e);
    console.log(
      `\n${model}, arrival at the first shed/fold  ` +
        `(${firsts.length} sessions, ${events.length} events total)`,
    );
    console.log(`  pre-rounds  ${HEADER}`);
    bins.forEach((t, i) => {
      if (t.events > 0) console.log(row(binLabel(i), t));
    });
  }
}

function eventsView(byModel: Map<string, Session[]>, minEvents: number): void {
  for (const [model, sessions] of byModel) {
    const all = sessions.map(finalize).filter(es => es.length > 0);
    const events = all.flat();
    if (events.length < minEvents) continue;
    const t = emptyTally();
    for (const e of events) add(t, e);
    console.log(
      `\n${model}, every shed/fold  (${all.length} sessions, ${events.length} events, ` +
        `${(events.length / all.length).toFixed(1)} per session)`,
    );
    console.log(
      '   mean spacing (rounds since the previous event)  ' +
        `${(t.spacing / t.events).toFixed(1)}`,
    );
    console.log('  events  marked  bulk  kept short>0 kept>0  fold  short');
    console.log(
      [
        `  ${String(t.events).padStart(6)}`,
        (t.marked / t.events).toFixed(1).padStart(7),
        (t.bulk / t.events).toFixed(1).padStart(5),
        (t.kept / t.events).toFixed(1).padStart(5),
        pct(t.shortPos, t.events).padStart(7),
        pct(t.keptPos, t.events).padStart(6),
        pct(t.folded, t.events).padStart(5),
        (t.short / t.events).toFixed(0).padStart(6),
      ].join(' '),
    );
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined =>
    args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const modelFilter = flag('model') ?? null;
  const minEvents = Number(flag('min-events') ?? 10);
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
  const totalEvents = [...sorted.values()].flatMap(ss => ss.flatMap(finalize)).length;

  console.log(`${files.length} logs, ${totalEvents} shed/fold events.`);
  console.log(
    'fill = adjusted / threshold at the round before the event. payload/reason/summar/sys:',
  );
  console.log(
    'share of `adjusted` they took at that round; `win` is the threshold in tokens. reads/',
  );
  console.log(
    'calls/maxOut: inspection traces, non-read tool calls and the largest output they made, over',
  );
  console.log(
    'the arrival (the rounds since the previous event). `read` logs only a read-trace line, so',
  );
  console.log('its bytes are absent there, and maxOut is pre-cap. `added` covers every tool.');
  console.log(
    'added: payload tokens the arrival ADDED, the one volume number covering every tool.',
  );
  console.log('short>0: the batch-age sweep ran dry, so the fold in that event was forced.');
  console.log('fold: the event folded in the same round.');
  if (args.includes('--events')) eventsView(sorted, minEvents);
  else arrivalView(sorted, minEvents);
}

main();
