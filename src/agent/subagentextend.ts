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

export type RoundProgress = { edited: boolean; readNew: boolean };

export function isProgressing(rounds: readonly RoundProgress[]): boolean {
  const recent = rounds.slice(-LOOKBACK_ROUNDS);
  return recent.some(r => r.edited) || recent.filter(r => r.readNew).length >= MIN_READING_ROUNDS;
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

  private at(round: number): RoundProgress {
    while (this.rounds.length <= round) this.rounds.push({ edited: false, readNew: false });
    return this.rounds[round];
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

  // Whether the rounds before `round` were getting somewhere.
  progressingBefore(round: number): boolean {
    if (round < 1) return false;
    this.at(round - 1);
    return isProgressing(this.rounds.slice(0, round));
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
  | 'ceiling'
  | 'looping'
  | 'reads-paused'
  | 'trimmed'
  | 'full'
  | 'stalled';

// Asked on the round that would be the report round. Context comes before progress: past the first
// trim a subagent is losing what it read, and a clean window is the reason it exists.
export function decideExtension(o: {
  baseCap: number;
  cap: number;
  looping: boolean;
  readsPaused: boolean;
  trims: number;
  // Prompt estimate over the compaction threshold; undefined with no known window.
  fill: number | undefined;
  progressing: boolean;
}): { cap: number; reason: ExtendReason } {
  const ceiling = o.baseCap * EXTEND_MAX_FACTOR;
  const keep = (reason: ExtendReason) => ({ cap: o.cap, reason });
  if (o.cap >= ceiling) return keep('ceiling');
  if (o.trims > 0) return keep('trimmed');
  if ((o.fill ?? 0) >= 1) return keep('full');
  if (o.looping) return keep('looping');
  if (o.readsPaused) return keep('reads-paused');
  if (!o.progressing) return keep('stalled');
  return { cap: Math.min(o.cap + EXTEND_ROUNDS, ceiling), reason: 'progress' };
}
