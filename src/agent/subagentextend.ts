import { READ_COST_TOKENS } from './subagentpressure.js';

// EXPERIMENT (#1137, REIKA_SUBAGENT_EXTEND=1, default off): a subagent that is still getting
// somewhere at its round cap gets a few more rounds before the report round, up to twice the cap.
// A higher fixed cap was measured and bought nothing, because subagents use whatever they are given;
// this asks for a reason to continue instead. It knows that a subagent has not stalled, never that
// it is finished. Nothing here reaches the model. Read per call so a test can toggle it.
export function subagentExtendEnabled(): boolean {
  return process.env.REIKA_SUBAGENT_EXTEND === '1';
}

export const EXTEND_ROUNDS = 3;
// The ceiling, as a multiple of the configured cap: each round holds the parent and, on one slot,
// keeps its cached prefix evicted.
export const EXTEND_MAX_FACTOR = 2;
const LOOKBACK_ROUNDS = 3;
// One read of something new is too easy to pass (90% of saved qwen4 subagents at the cap), so
// reading has to be sustained; a landed edit is strong evidence on its own. evals/subagentcap-replay.ts
// replays a change to this rule over saved sessions.
const MIN_READING_ROUNDS = 2;
// What the extension's rounds are expected to add to the prompt: the subagent pressure footer's
// per-read guess, one read a round.
export const EXTEND_GROWTH_TOKENS = EXTEND_ROUNDS * READ_COST_TOKENS;

export type RoundProgress = {
  edited: boolean;
  readNew: boolean;
  newOutput: boolean;
  trimmed?: boolean;
};

// `countOutput` also takes a command that printed something new as reading. See decideExtension.
export function isProgressing(rounds: readonly RoundProgress[], countOutput = false): boolean {
  const recent = rounds.slice(-LOOKBACK_ROUNDS);
  const reading = recent.filter(r => r.readNew || (countOutput && r.newOutput));
  return recent.some(r => r.edited) || reading.length >= MIN_READING_ROUNDS;
}

type LineRange = { lo: number; hi: number };

function covers(ranges: readonly LineRange[], lo: number, hi: number): boolean {
  let next = lo;
  for (const r of [...ranges].sort((a, b) => a.lo - b.lo)) {
    if (r.lo > next) return false;
    if (r.hi >= hi) return true;
    next = Math.max(next, r.hi + 1);
  }
  return false;
}

// What each round of a subagent added. Coverage survives an edit on purpose: re-reading a file after
// changing it is checking the change, not finding something new.
export class SubagentProgress {
  private rounds: RoundProgress[] = [];
  private seen = new Map<string, LineRange[]>();
  private outputs = new Set<string>();

  private at(round: number): RoundProgress {
    while (this.rounds.length <= round)
      this.rounds.push({ edited: false, readNew: false, newOutput: false });
    return this.rounds[round];
  }

  // A shed or a fold during this round.
  noteTrim(round: number): void {
    this.at(round).trimmed = true;
  }

  // Whether a trim landed in the rounds the progress question looks at.
  trimmedBefore(round: number): boolean {
    return this.rounds.slice(Math.max(0, round - LOOKBACK_ROUNDS), round).some(r => r.trimmed);
  }

  noteEdit(round: number): void {
    this.at(round).edited = true;
  }

  // `hi` is Infinity for a read that reached the end of the file.
  noteRead(round: number, path: string, lo: number, hi: number): void {
    const ranges = this.seen.get(path) ?? [];
    if (!covers(ranges, lo, hi)) this.at(round).readNew = true;
    ranges.push({ lo, hi });
    this.seen.set(path, ranges);
  }

  // The output of a successful command that is not a one-file read (those go to noteRead).
  noteOutput(round: number, output: string): void {
    if (!output.trim() || output.startsWith('(no output)') || this.outputs.has(output)) return;
    this.outputs.add(output);
    this.at(round).newOutput = true;
  }

  // Whether the rounds before `round` were getting somewhere.
  progressingBefore(round: number, countOutput = false): boolean {
    if (round < 1) return false;
    this.at(round - 1);
    return isProgressing(this.rounds.slice(0, round), countOutput);
  }
}

// The lines a `read` returned, off its summary: the requested limit can run past the end of the file.
export function linesReadIn(summary: string): LineRange | undefined {
  const m = / lines (\d+)-(\d+) of (\d+)/.exec(summary);
  if (!m) return undefined;
  return { lo: Number(m[1]), hi: m[2] === m[3] ? Infinity : Number(m[2]) };
}

export type ExtendReason =
  | 'progress'
  | 'new-output'
  | 'ceiling'
  | 'looping'
  | 'reads-paused'
  | 'trimmed'
  | 'full'
  | 'no-room'
  | 'stalled';

// Asked on the round that would be the report round. Context comes before progress, judged like
// progress on the last few rounds: a trim there means the subagent is still re-reading what it lost.
// One that trimmed earlier and has moved on may continue if the extension fits; otherwise it would
// shed again and spend the rounds re-reading (most capped subagents at 32k shed once, and a quarter
// were still progressing after it, #1137).
// New command output earns the first extension only. Ignored, a subagent that looked up types through
// piped greps was cut off one round before its edit; counted every time, almost any command passes
// and the cap is just higher.
export function decideExtension(o: {
  baseCap: number;
  cap: number;
  looping: boolean;
  readsPaused: boolean;
  trimmedRecently: boolean;
  trimmedEarlier: boolean;
  // Prompt estimate over the compaction threshold, now and with EXTEND_GROWTH_TOKENS added;
  // undefined with no known window.
  fill: number | undefined;
  projectedFill: number | undefined;
  progressing: boolean;
  // The same question with new command output counted as reading.
  progressingByOutput: boolean;
}): { cap: number; reason: ExtendReason } {
  const ceiling = o.baseCap * EXTEND_MAX_FACTOR;
  const keep = (reason: ExtendReason) => ({ cap: o.cap, reason });
  if (o.cap >= ceiling) return keep('ceiling');
  if (o.trimmedRecently) return keep('trimmed');
  if ((o.fill ?? 0) >= 1) return keep('full');
  if (o.trimmedEarlier && (o.projectedFill ?? 0) >= 1) return keep('no-room');
  if (o.looping) return keep('looping');
  if (o.readsPaused) return keep('reads-paused');
  const extended = Math.min(o.cap + EXTEND_ROUNDS, ceiling);
  if (o.progressing) return { cap: extended, reason: 'progress' };
  if (o.progressingByOutput && o.cap === o.baseCap) return { cap: extended, reason: 'new-output' };
  return keep('stalled');
}
