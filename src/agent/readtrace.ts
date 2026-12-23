import type { Message } from '../types.js';

// Instrumentation + loop detection for the question "how often, and why, does a model re-read
// content it already has?" It classifies each read against the model's prior reads this turn so a
// run yields a distribution — unique vs redundant, and for redundant, whether the prior copy was
// still in context or had aged out — and tracks per-region repeat counts so a genuine *loop*
// (the same region re-read 3+ times with identical bytes) is legible rather than bucketed with a
// one-off refetch. The classification changes nothing the model sees; the repeat counts drive the
// agent-mode loop ledger (see loop.ts: buildAgentLoopLedger).
//
// The live/aged split mirrors the harness's payload-aging boundary (provider/toolcall.ts:
// findFreshToolBlockStart). Only the most recent round's tool payloads stay in full; everything
// older collapses to summary-only. So a prior read is still visible to the model ("live") iff it
// was issued in the immediately preceding round (or this same round, as a redundant parallel call).
// A read whose prior copy is two-or-more rounds back hit a *summary*, so re-reading is the model
// re-grounding, not spinning — counting those as "loops" would overstate the problem. The repeat
// count separates the two empirically: a one-off dup-aged is a refetch; a dup-aged on its 3rd
// identical pass is a loop.
//
// `narrowed` is the escape hatch for the harness's own advice: when a payload is capped,
// capPayload (provider/toolcall.ts) tells the model to "read a narrower line range to see the
// hidden part". That recovery holds `offset` fixed and shrinks `limit` — the one axis this key
// normalizes away — so without a carve-out the rational response to truncation is indistinguishable
// from spinning, and confirms a loop on its second step (#184). See MAX_NARROWINGS.
//
// `regrounded` is the same kind of carve-out for the read-first gate (#72, #812): bash output never
// grounds an edit, so a model that looked at lines through the shell must fetch them again with
// `read` before it may edit them. That one `read` after a shell fetch neither repeats nor deepens;
// counted, a `sed -n` then `read` of one region confirmed a live loop on a model doing as told.
export type ReadClass = 'unique' | 'changed' | 'narrowed' | 'regrounded' | 'dup-live' | 'dup-aged';

// Which tool fetched the bytes. Only a `read` grounds an edit (#72).
export type ReadVia = 'read' | 'bash';

// A region the model is stuck re-reading: same (path, offset), unchanged bytes, repeated. The
// loop ledger names these so the stop signal is specific.
export type LoopingRead = { path: string; offset: number; repeats: number };

// Per-file coverage-depth loop (#341). The region key above is (path, offset), so a model that
// re-reads one file at a dozen DIFFERENT start lines is invisible to it — every slice is `unique`
// or `narrowed`, repeats=1, and the ladder never engages. Observed twice in one day: a subagent
// read `types.ts` in 14 slices over 90 minutes; the un-delegated baseline read `_danger.ts` 7
// times and `bash.ts` 6 (1-300, 21-48, 21-140, 49-110, 21-48) across five compaction folds, 3h,
// no answer.
//
// The measure is DEPTH — how many times any one line of an unchanged file has been fetched — not
// a read count and not an overlap count. A count flags a 3000-line file paged honestly in ten
// chunks. An overlap count (the first version of this) flagged the omission marker's own remedy:
// a 244-line read was capped, the model re-paged it in four 60-line chunks that arrived whole,
// each chunk "overlapped" the capped read, and inspection was withdrawn on a model recovering
// correctly. Tiling under a capped read fetches each line two or three times at most; the
// reconstruction spiral fetches the same lines four, five, eight times (`types.ts` 156-185 was
// under 1-300, 156-300, 156-185, 165-176, 156-165, …). Past this depth the file feeds the same
// ledger → withdrawal ladder as a region repeat.
//
// An earlier fetch whose copy the harness has since shed or folded away does not stack: the model
// re-reading bytes we removed is recovery, and withdrawing inspection then leaves it unable to see
// the lines its edit needs. Observed on a 32k window: three files read whole, five sheds, one region
// of `highlight.ts` fetched four times with every earlier copy gone, inspection withdrawn, and the
// turn ended with no edit. Only a copy still in the request deepens.
export const FILE_OVERLAP_DEPTH = 4;

// The backstop for that exemption. Re-reading removed bytes is recovery only while it leads to
// work: a line fetched this many times since the last landed edit, trimmed copies included, is
// circling (replayed: qwen3.6-35b-a3b read one 400-line file 10-20 times in a turn whose reasoning
// never repeated, so no other guard fired). Counted per line, like depth, so re-paging a file in
// chunks after one trim is one pass, not one per chunk. Any landed edit, in any file, restarts it.
export const DEPTH_WITHOUT_PROGRESS = 5;

type FetchedRange = { lo: number; hi: number; msg?: Message; epoch: number };

type FileEntry = {
  hash: string;
  ranges: FetchedRange[];
  // Deepest coverage any line of the file has reached, and the round it last deepened.
  depth: number;
  lastRound: number;
  // The same depth with trimmed copies counted, over fetches since the last landed edit.
  depthSinceProgress: number;
  lastProgressRound: number;
  // The tool of the latest fetch, so a `read` right after a shell fetch can be told apart (#812).
  lastVia: ReadVia;
};

type Entry = {
  hash: string;
  round: number;
  repeats: number;
  path: string;
  offset: number;
  // The window this region was last requested with (Infinity when the caller doesn't track one),
  // kept only to tell a shrinking window from a repeat of the same one.
  window: number;
  // How many times the run has been restarted by a narrowing step, bounded by MAX_NARROWINGS.
  narrowings: number;
  // Whether the most recent repeat was dup-live (content still in the fresh block when re-read).
  // A dup-live repeat is never a rational refetch — the model already has the bytes — so the loop
  // policy treats it as a loop one repeat sooner than dup-aged (which can be a legitimate refetch).
  lastLive: boolean;
  // The tool message that carried the latest fetch of this region, once it exists.
  msg?: Message;
};

// How many times a shrinking window may restart the repeat run for one region. The bound matters
// because narrowing is only rational while it is *recovering* something: a model that has asked for
// a strictly smaller slice of the same start line this many times and still hasn't moved on is
// spinning, whatever it believes, and must be able to confirm as a loop again. Each step must be
// strictly smaller than the last, so a run is finite regardless; this caps how long it can be.
const MAX_NARROWINGS = 3;

export class ReadTrace {
  // Keyed (path, offset), limit-normalized — matches the loop's repeatKey. A model re-reading the
  // same start line with a different window is the same re-read, not forward paging to a new region.
  // The window is still carried in the entry (not the key) for the narrowing carve-out below, which
  // needs to compare against the previous request rather than fork a new region for every window.
  private seen = new Map<string, Entry>();
  // Whether the tool message that carried an earlier fetch is gone from the request (shed or
  // folded). Without one, every earlier fetch stacks, as it did before.
  constructor(private isGone: (m: Message) => boolean = () => false) {}

  private files = new Map<string, FileEntry>();
  // The region key of each file's latest fetch, so attachMessage can link that region too.
  private lastKey = new Map<string, string>();
  // Bumped by each landed edit; a fetch is "since progress" while its epoch is the current one.
  private epoch = 0;
  private counts: Record<ReadClass, number> = {
    unique: 0,
    changed: 0,
    narrowed: 0,
    regrounded: 0,
    'dup-live': 0,
    'dup-aged': 0,
  };

  // `round` is the loop's per-turn round index (the outer `for` counter). It resets each turn, which
  // is correct: the fresh block only spans the active turn's history, so liveness is a within-turn
  // notion. `hash` is the whole-file hash from the read result. Returns the class plus the running
  // repeat count for this region (1 = first/just-changed), so the caller can log and detect loops.
  record(
    path: string,
    offset: number,
    hash: string,
    round: number,
    limit?: number,
    via: ReadVia = 'read',
  ): { cls: ReadClass; repeats: number } {
    const key = `${path}\0${offset}`;
    const prior = this.seen.get(key);
    const file = this.files.get(path);
    // An absent (or nonsensical) limit reads as unbounded, so it is never *narrower* than anything
    // and callers that don't track windows keep the pre-carve-out behaviour exactly.
    const window =
      typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : Infinity;
    let cls: ReadClass;
    let repeats: number;
    let narrowings: number;
    if (via === 'read' && file?.hash === hash && file.lastVia === 'bash') {
      // The read-first gate asked for these bytes again; the run stays where the shell read left it.
      cls = 'regrounded';
      repeats = prior?.hash === hash ? prior.repeats : 1;
      narrowings = prior?.hash === hash ? prior.narrowings : 0;
    } else if (!prior) {
      cls = 'unique';
      repeats = 1;
      narrowings = 0;
    } else if (prior.hash !== hash) {
      // Same region, different bytes — the file changed since (e.g. the model edited it). A
      // legitimate refetch, never a loop; the repeat run resets so an edit-then-reread can't
      // masquerade as spinning.
      cls = 'changed';
      repeats = 1;
      narrowings = 0;
    } else if (window < prior.window && prior.narrowings < MAX_NARROWINGS) {
      // Strictly fewer lines than the request it follows: this returns *different* bytes to the
      // model, so it is a new request, not a re-read — and it is the move the omission marker asks
      // for. Restart the run rather than counting it toward one. Repeating the same narrow window
      // afterwards falls through to the dup branch below, so real spinning is still caught a round
      // later; only the descent itself is exempt.
      cls = 'narrowed';
      repeats = 1;
      narrowings = prior.narrowings + 1;
    } else {
      // A re-read of a region whose previous copy a shed or fold removed is recovery, as for depth:
      // it does not extend the run. The no-progress backstop still counts it (the same lines stack).
      const priorGone = !!prior.msg && this.isGone(prior.msg);
      repeats = priorGone ? prior.repeats : prior.repeats + 1;
      // distance 0 = a redundant read inside one parallel batch; distance 1 = the prior copy was
      // still in the fresh block when the model chose to re-read. Both are "live". >= 2 has aged.
      cls = round - prior.round <= 1 ? 'dup-live' : 'dup-aged';
      narrowings = prior.narrowings;
    }
    this.seen.set(key, {
      hash,
      round,
      repeats,
      path,
      offset,
      window,
      narrowings,
      lastLive: cls === 'dup-live',
    });
    this.lastKey.set(path, key);
    this.counts[cls]++;
    this.recordFile(path, offset, window, hash, round, cls, via);
    return { cls, repeats };
  }

  // The per-file coverage depth (#341). A changed hash resets the file: the model edited it, so
  // re-reading is a refetch, never a loop. Depth of the new range = 1 + the most earlier ranges
  // stacked on any one line of it; the maximum is attained at a range boundary, so it is enough
  // to sample the new range's start and each earlier range's start that falls inside it. A
  // `narrowed` read is recorded (later reads see its range) but never deepens: it is the sanctioned
  // descent into a capped page, already bounded per region by MAX_NARROWINGS, and the #184
  // transcript (300 → 70 → 35 → 18 at one offset) would otherwise be depth 4 by construction.
  private recordFile(
    path: string,
    offset: number,
    window: number,
    hash: string,
    round: number,
    cls: ReadClass,
    via: ReadVia,
  ): void {
    const lo = Math.max(1, offset);
    const hi = window === Infinity ? Infinity : lo + window - 1;
    let f = this.files.get(path);
    if (!f || f.hash !== hash) {
      f = {
        hash,
        ranges: [],
        depth: 0,
        lastRound: round,
        lastVia: via,
        depthSinceProgress: 0,
        lastProgressRound: round,
      };
      this.files.set(path, f);
    }
    f.lastVia = via;
    if (cls !== 'narrowed' && cls !== 'regrounded') {
      const since = f.ranges.filter(r => r.epoch === this.epoch);
      const sincePoints = [lo, ...since.map(r => r.lo).filter(a => a >= lo && a <= hi)];
      let sinceDepth = 1;
      for (const p of sincePoints) {
        const stacked = 1 + since.filter(r => p >= r.lo && p <= r.hi).length;
        if (stacked > sinceDepth) sinceDepth = stacked;
      }
      if (sinceDepth >= f.depthSinceProgress || sinceDepth >= DEPTH_WITHOUT_PROGRESS) {
        f.depthSinceProgress = Math.max(f.depthSinceProgress, sinceDepth);
        f.lastProgressRound = round;
      }
      const held = f.ranges.filter(r => !r.msg || !this.isGone(r.msg));
      const points = [lo, ...held.map(r => r.lo).filter(a => a >= lo && a <= hi)];
      let depth = 1;
      for (const p of points) {
        const stacked = 1 + held.filter(r => p >= r.lo && p <= r.hi).length;
        if (stacked > depth) depth = stacked;
      }
      if (depth > f.depth) {
        f.depth = depth;
        f.lastRound = round;
      } else if (depth >= FILE_OVERLAP_DEPTH) {
        // Still at the looping depth: keep the file recent so the ledger stays up while it goes on.
        f.lastRound = round;
      }
    }
    f.ranges.push({ lo, hi, epoch: this.epoch });
  }

  // An edit, a write or a command that changed the tree landed: re-reads before it led somewhere.
  noteProgress(): void {
    this.epoch++;
    for (const f of this.files.values()) f.depthSinceProgress = 0;
  }

  // A landed change rewrote `path`: earlier fetches show bytes that no longer exist, so they are
  // neither a repeat nor depth. The next read would reset them on the new hash; resetting here keeps
  // the repeats that led to the edit from withdrawing inspection right after it.
  noteFileChanged(path: string): void {
    for (const [key, e] of this.seen) if (e.path === path) this.seen.delete(key);
    this.files.delete(path);
    this.lastKey.delete(path);
  }

  // Links the latest fetch of `path` to the tool message that carried it, once that message exists.
  attachMessage(path: string, msg: Message): void {
    const last = this.files.get(path)?.ranges.at(-1);
    if (last && !last.msg) last.msg = msg;
    const key = this.lastKey.get(path);
    const entry = key === undefined ? undefined : this.seen.get(key);
    if (entry && !entry.msg) entry.msg = msg;
  }

  // Regions the model is looping on, re-read within the last `recentWithin` rounds of
  // `currentRound`. Two-tier threshold: a dup-live region (content still in context — re-reading it
  // is never a refetch) qualifies at `liveMin` repeats, a dup-aged region (content aged out — one
  // re-read can be a rational refetch) only at the higher `agedMin`. So a live loop is caught a
  // round sooner, before the redundant re-reads inflate the fresh-payload bulk, while a benign
  // single refetch of aged content is never flagged. The recency gate keeps the ledger from
  // nagging about a loop the model has already broken out of (repeat counts only grow).
  loopingReads(
    currentRound: number,
    recentWithin: number,
    agedMin: number,
    liveMin: number,
  ): LoopingRead[] {
    const out: LoopingRead[] = [];
    for (const e of this.seen.values()) {
      if (currentRound - e.round > recentWithin) continue;
      const threshold = e.lastLive ? liveMin : agedMin;
      if (e.repeats >= threshold) {
        out.push({ path: e.path, offset: e.offset, repeats: e.repeats });
      }
    }
    // File-level depth loops (#341), after the region entries so a file already named by a
    // region repeat is not listed twice. offset 1 renders as the bare path in the ledger.
    const named = new Set(out.map(l => l.path));
    for (const [path, f] of this.files) {
      if (named.has(path)) continue;
      if (f.depth >= FILE_OVERLAP_DEPTH && currentRound - f.lastRound <= recentWithin) {
        out.push({ path, offset: 1, repeats: f.depth });
      } else if (
        f.depthSinceProgress >= DEPTH_WITHOUT_PROGRESS &&
        currentRound - f.lastProgressRound <= recentWithin
      ) {
        out.push({ path, offset: 1, repeats: f.depthSinceProgress });
      }
    }
    return out;
  }

  // Paths a confirmed coverage-depth loop names (#341), for the region-scoped pause
  // (`REIKA_READ_BURST`) to block every slice of that file while fresh reads elsewhere stay allowed.
  depthLoopPaths(currentRound: number, recentWithin: number): Set<string> {
    const out = new Set<string>();
    for (const [path, f] of this.files) {
      if (f.depth >= FILE_OVERLAP_DEPTH && currentRound - f.lastRound <= recentWithin)
        out.add(path);
      else if (
        f.depthSinceProgress >= DEPTH_WITHOUT_PROGRESS &&
        currentRound - f.lastProgressRound <= recentWithin
      )
        out.add(path);
    }
    return out;
  }

  // Whether a paused region may be read once more because the harness removed its last copy
  // (`REIKA_READ_BURST`). No offset means the whole file. Self-limiting: the re-read is a live copy
  // again. A file past the no-progress backstop stays paused, or trims would feed an endless loop.
  mayRefetch(path: string, offset?: number): boolean {
    const f = this.files.get(path);
    if (!f) return true;
    if (f.depthSinceProgress >= DEPTH_WITHOUT_PROGRESS) return false;
    const copies =
      offset === undefined ? f.ranges.map(r => r.msg) : [this.seen.get(`${path}\0${offset}`)?.msg];
    return copies.every(m => !!m && this.isGone(m));
  }

  // Whether a read starts in lines the harness trimmed and no live copy still holds: recovery, not
  // wandering. Unread lines are not trimmed ones, and the no-progress backstop applies here too.
  isTrimmedRange(path: string, offset: number, limit = Infinity): boolean {
    const f = this.files.get(path);
    if (!f || f.depthSinceProgress >= DEPTH_WITHOUT_PROGRESS) return false;
    const lo = Math.max(1, offset);
    const gone = f.ranges.filter(r => !!r.msg && this.isGone(r.msg) && r.lo <= lo && r.hi >= lo);
    if (gone.length === 0) return false;
    const hi = Math.min(lo + limit - 1, Math.max(...gone.map(r => r.hi)));
    return !f.ranges.some(r => (!r.msg || !this.isGone(r.msg)) && r.lo <= lo && r.hi >= hi);
  }

  hasTrimmedRange(): boolean {
    return [...this.files].some(([path, f]) =>
      f.ranges.some(r => this.isTrimmedRange(path, r.lo, r.hi - r.lo + 1)),
    );
  }

  total(): number {
    const c = this.counts;
    return c.unique + c.changed + c.narrowed + c.regrounded + c['dup-live'] + c['dup-aged'];
  }

  summary(): string {
    const c = this.counts;
    let maxRepeat = 1;
    let looped = 0;
    for (const e of this.seen.values()) {
      if (e.repeats > maxRepeat) maxRepeat = e.repeats;
      if (e.repeats >= 3) looped++;
    }
    let overlapped = 0;
    let refetched = 0;
    for (const f of this.files.values()) {
      if (f.depth >= FILE_OVERLAP_DEPTH) overlapped++;
      if (f.depthSinceProgress >= DEPTH_WITHOUT_PROGRESS) refetched++;
    }
    return (
      `unique=${c.unique} changed=${c.changed} dup-live=${c['dup-live']} dup-aged=${c['dup-aged']} ` +
      `narrowed=${c.narrowed} maxrepeat=${maxRepeat} looped=${looped} overlapped=${overlapped} ` +
      `regrounded=${c.regrounded} refetched=${refetched}`
    );
  }
}

// Whether the previous copy of a re-read region was actually gone when the model asked again: aged
// to a summary by a shed, or spliced out by a fold. `dup-aged` only says the copy is two or more
// rounds old, which under prefix-stable usually means it is still live. Without prefix-stable no
// message carries the mark, so the answer is unknown rather than `no`. Debug-only; nothing reads it.
export function priorCopyState(
  prior: Message | undefined,
  history: readonly Message[],
  prefixStable: boolean,
): 'yes' | 'no' | '?' {
  if (!prior || !prefixStable) return '?';
  if (prior.role === 'tool' && prior.aged) return 'yes';
  return history.includes(prior) ? 'no' : 'yes';
}
