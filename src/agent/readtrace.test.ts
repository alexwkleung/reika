import { describe, expect, it } from 'vitest';
import type { Message } from '../types.js';
import { priorCopyState, ReadTrace } from './readtrace.js';

const H1 = 'hash-aaa';
const H2 = 'hash-bbb';

// Convenience: assert just the class (most tests don't care about the repeat count).
const cls = (r: { cls: string; repeats: number }) => r.cls;

describe('ReadTrace.record classification', () => {
  it('classifies a first read of a region as unique', () => {
    const t = new ReadTrace();
    expect(cls(t.record('a.ts', 1, H1, 0))).toBe('unique');
  });

  it('treats forward paging (distinct offsets) as all unique', () => {
    const t = new ReadTrace();
    expect(cls(t.record('a.ts', 1, H1, 0))).toBe('unique');
    expect(cls(t.record('a.ts', 200, H1, 1))).toBe('unique');
    expect(cls(t.record('a.ts', 400, H1, 2))).toBe('unique');
    expect(t.summary()).toContain('unique=3 changed=0 dup-live=0 dup-aged=0');
  });

  it('counts a redundant read in the same round (parallel batch) as dup-live', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 0);
    expect(cls(t.record('a.ts', 1, H1, 0))).toBe('dup-live');
  });

  it('counts a re-read one round later as dup-live (prior copy still in the fresh block)', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 3);
    expect(cls(t.record('a.ts', 1, H1, 4))).toBe('dup-live');
  });

  it('counts a re-read two-or-more rounds later as dup-aged (prior copy aged to summary)', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 1);
    expect(cls(t.record('a.ts', 1, H1, 3))).toBe('dup-aged');
  });

  it('normalizes a WIDENING read window: same offset, larger limit -> still a dup, not unique', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 1, 100); // read 1-100
    // Re-read 1-300 of the unchanged file: a superset, but it re-sends every line already held.
    expect(cls(t.record('a.ts', 1, H1, 3, 300))).toBe('dup-aged');
  });

  it('normalizes a re-read at the same window, whatever the window is', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 1, 70);
    expect(cls(t.record('a.ts', 1, H1, 3, 70))).toBe('dup-aged');
  });

  it('keeps the pre-narrowing semantics when the caller passes no limit at all', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 1);
    expect(cls(t.record('a.ts', 1, H1, 3))).toBe('dup-aged');
  });

  it('counts a re-read after the file changed as changed, never a dup', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 1);
    expect(cls(t.record('a.ts', 1, H2, 4))).toBe('changed');
    expect(t.summary()).toContain('unique=1 changed=1 dup-live=0 dup-aged=0');
  });

  it('re-reads after a change relative to the NEW content classify normally', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 1);
    t.record('a.ts', 1, H2, 4); // changed
    expect(cls(t.record('a.ts', 1, H2, 5))).toBe('dup-live'); // unchanged again, one round later
  });
});

describe('ReadTrace repeat counts', () => {
  it('increments the repeat count per identical re-read', () => {
    const t = new ReadTrace();
    expect(t.record('a.ts', 1, H1, 0).repeats).toBe(1);
    expect(t.record('a.ts', 1, H1, 2).repeats).toBe(2);
    expect(t.record('a.ts', 1, H1, 4).repeats).toBe(3);
  });

  it('resets the repeat count when the file changes (an edit is not spinning)', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 0);
    t.record('a.ts', 1, H1, 2); // repeats=2
    expect(t.record('a.ts', 1, H2, 4).repeats).toBe(1); // changed -> baseline
    expect(t.record('a.ts', 1, H2, 6).repeats).toBe(2);
  });

  it('reports maxrepeat and looped in the summary', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 0);
    t.record('a.ts', 1, H1, 2);
    t.record('a.ts', 1, H1, 4); // a.ts repeats=3 -> looped
    t.record('b.ts', 1, H1, 5);
    expect(t.summary()).toContain('maxrepeat=3 looped=1');
  });
});

// #184: capPayload tells a model whose output was omitted to "read a narrower line range". That
// recovery holds `offset` fixed and shrinks `limit` — the axis the key normalizes away — so it used
// to land on the same key as the read it was recovering from and confirm a live loop on its second
// step, withdrawing the very tools it needed.
describe('ReadTrace narrowing (a shrinking window is a new request, not a re-read)', () => {
  it('classifies a strictly narrower window at the same offset as narrowed, not a dup', () => {
    const t = new ReadTrace();
    t.record('AGENTS.md', 44, H1, 1, 70);
    expect(cls(t.record('AGENTS.md', 44, H1, 2, 35))).toBe('narrowed');
  });

  it('treats an explicit limit after a default-window read as narrowing', () => {
    const t = new ReadTrace();
    t.record('AGENTS.md', 1, H1, 0, 300); // the tool's default window
    expect(cls(t.record('AGENTS.md', 1, H1, 1, 70))).toBe('narrowed');
  });

  it('does not confirm a loop while the model narrows its way around an omitted payload', () => {
    const t = new ReadTrace();
    // The transcript from #184: full read, then successively smaller windows at one offset.
    t.record('AGENTS.md', 1, H1, 0, 300);
    t.record('AGENTS.md', 44, H1, 1, 70); // omitted -> narrow
    t.record('AGENTS.md', 44, H1, 2, 35); // omitted -> narrow again
    t.record('AGENTS.md', 44, H1, 3, 18); // omitted -> narrow again
    // LOOP_LIVE_REPEATS = 2 in loop.ts; this used to be a confirmed loop by the second narrowing.
    expect(t.loopingReads(3, 2, 3, 2)).toEqual([]);
  });

  it('still catches real spinning: the same narrow window re-read after narrowing', () => {
    const t = new ReadTrace();
    t.record('a.ts', 44, H1, 0, 70);
    expect(cls(t.record('a.ts', 44, H1, 1, 18))).toBe('narrowed');
    // Asking for that same 18 lines again returns bytes it just received — that is the loop.
    expect(cls(t.record('a.ts', 44, H1, 2, 18))).toBe('dup-live');
    expect(t.loopingReads(2, 2, 3, 2)).toEqual([{ path: 'a.ts', offset: 44, repeats: 2 }]);
  });

  it('drops the repeats on a file once a change to it lands, and only on that file', () => {
    const t = new ReadTrace();
    t.record('a.ts', 255, H1, 0, 50);
    t.record('a.ts', 255, H1, 1, 50);
    t.record('b.ts', 1, H1, 0, 50);
    t.record('b.ts', 1, H1, 1, 50);
    t.noteFileChanged('a.ts');
    expect(t.loopingReads(2, 2, 3, 2)).toEqual([{ path: 'b.ts', offset: 1, repeats: 2 }]);
  });

  it('stops granting the exemption after MAX_NARROWINGS steps at one region', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 0, 300);
    expect(cls(t.record('a.ts', 1, H1, 1, 100))).toBe('narrowed'); // 1
    expect(cls(t.record('a.ts', 1, H1, 2, 50))).toBe('narrowed'); // 2
    expect(cls(t.record('a.ts', 1, H1, 3, 20))).toBe('narrowed'); // 3 — budget spent
    // A fourth shrink at the same start line is no longer recovery; it counts as a repeat again.
    expect(cls(t.record('a.ts', 1, H1, 4, 10))).toBe('dup-live');
    expect(t.loopingReads(4, 2, 3, 2)).toEqual([{ path: 'a.ts', offset: 1, repeats: 2 }]);
  });

  it('gives a region a fresh narrowing budget once the file changes', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 0, 300);
    t.record('a.ts', 1, H1, 1, 100);
    t.record('a.ts', 1, H1, 2, 50);
    t.record('a.ts', 1, H1, 3, 20); // budget spent against H1
    expect(cls(t.record('a.ts', 1, H2, 4, 300))).toBe('changed');
    expect(cls(t.record('a.ts', 1, H2, 5, 100))).toBe('narrowed');
  });

  it('narrowing restarts the repeat run rather than continuing it', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 0, 300);
    expect(t.record('a.ts', 1, H1, 1, 300).repeats).toBe(2); // plain re-read
    expect(t.record('a.ts', 1, H1, 2, 100).repeats).toBe(1); // narrowed -> back to baseline
  });

  it('counts narrowed reads in the summary distribution', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 0, 300);
    t.record('a.ts', 1, H1, 1, 100);
    expect(t.summary()).toContain('unique=1 changed=0 dup-live=0 dup-aged=0 narrowed=1');
    expect(t.total()).toBe(2);
  });

  it('does not confuse a narrower window at a DIFFERENT offset with narrowing', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 0, 300);
    // A different start line is a different region — fresh key, unique, no budget consumed.
    expect(cls(t.record('a.ts', 200, H1, 1, 20))).toBe('unique');
  });
});

// loopingReads(currentRound, recentWithin, agedMin, liveMin)
describe('ReadTrace.loopingReads', () => {
  it('flags an aged loop only at the higher aged threshold (a single refetch is benign)', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 0);
    t.record('a.ts', 1, H1, 3); // dup-aged (distance 3), repeats=2 — a refetch, not yet a loop
    expect(t.loopingReads(3, 3, 3, 2)).toEqual([]);
    t.record('a.ts', 1, H1, 5); // dup-aged, repeats=3 — now a loop
    expect(t.loopingReads(5, 3, 3, 2)).toEqual([{ path: 'a.ts', offset: 1, repeats: 3 }]);
  });

  it('flags a live loop a repeat sooner (re-reading in-context content is never a refetch)', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 4);
    t.record('a.ts', 1, H1, 5); // dup-live (distance 1), repeats=2 — already a loop
    expect(t.loopingReads(5, 2, 3, 2)).toEqual([{ path: 'a.ts', offset: 1, repeats: 2 }]);
  });

  it('does not flag a live region at a single read (repeats=1)', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 0);
    expect(t.loopingReads(0, 2, 3, 2)).toEqual([]);
  });

  it('drops a loop the model has broken out of (no recent re-read)', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 0);
    t.record('a.ts', 1, H1, 1);
    t.record('a.ts', 1, H1, 2); // dup-live loop, last at round 2
    // Several rounds later with no further re-read of a.ts: outside the recency window.
    expect(t.loopingReads(6, 2, 3, 2)).toEqual([]);
    // But still within the window right after:
    expect(t.loopingReads(3, 2, 3, 2)).toEqual([{ path: 'a.ts', offset: 1, repeats: 3 }]);
  });

  it('reports each looping region with its offset', () => {
    const t = new ReadTrace();
    for (const r of [0, 1, 2]) t.record('big.ts', 201, H1, r);
    expect(t.loopingReads(2, 2, 3, 2)).toEqual([{ path: 'big.ts', offset: 201, repeats: 3 }]);
  });

  it('a region that aged out after being live falls back to the aged threshold', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, H1, 0);
    t.record('a.ts', 1, H1, 1); // dup-live, repeats=2
    t.record('a.ts', 1, H1, 5); // dup-aged (distance 4), repeats=3, lastLive=false now
    // repeats=3 still meets the aged threshold, so it's a loop; but had it been repeats=2 here it
    // would not (lastLive flipped to false). Verify the lastLive flag actually switched.
    expect(t.loopingReads(5, 1, 3, 2)).toEqual([{ path: 'a.ts', offset: 1, repeats: 3 }]);
  });
});

describe('ReadTrace re-grounding after a shell read (#812)', () => {
  it('does not repeat or deepen on the read that follows a shell read of the same bytes', () => {
    const t = new ReadTrace();
    t.record('a.ts', 666, 'h1', 0, 55, 'bash');
    expect(t.record('a.ts', 666, 'h1', 1, 55)).toEqual({ cls: 'regrounded', repeats: 1 });
    expect(t.loopingReads(2, 2, 3, 2)).toEqual([]);
    expect(t.summary()).toContain('regrounded=1');
  });

  it('exempts one read per shell fetch, so the next read counts again', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, 'h1', 0, undefined, 'bash');
    t.record('a.ts', 1, 'h1', 1);
    expect(t.record('a.ts', 1, 'h1', 2)).toEqual({ cls: 'dup-live', repeats: 2 });
  });

  it('does not exempt a read after a read, or a shell read after a shell read', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, 'h1', 0);
    expect(t.record('a.ts', 1, 'h1', 1).cls).toBe('dup-live');
    const s = new ReadTrace();
    s.record('a.ts', 1, 'h1', 0, undefined, 'bash');
    expect(s.record('a.ts', 1, 'h1', 1, undefined, 'bash').cls).toBe('dup-live');
  });

  it('classifies a read after an edited shell read as changed', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, 'h1', 0, undefined, 'bash');
    expect(t.record('a.ts', 1, 'h2', 1).cls).toBe('changed');
  });

  it('keeps a region run built by shell reads where it was', () => {
    const t = new ReadTrace();
    t.record('a.ts', 1, 'h1', 0, undefined, 'bash');
    t.record('a.ts', 1, 'h1', 3, undefined, 'bash');
    expect(t.record('a.ts', 1, 'h1', 4)).toEqual({ cls: 'regrounded', repeats: 2 });
  });
});

describe('priorCopyState (prevAged= on a re-read)', () => {
  const tool = (aged?: boolean): Message => ({
    role: 'tool',
    callId: 't1',
    summary: 'Read a.ts',
    payload: 'x',
    ...(aged ? { aged } : {}),
  });

  it('is yes when a shed collapsed the previous copy', () => {
    const m = tool(true);
    expect(priorCopyState(m, [m], true)).toBe('yes');
  });

  it('is yes when a fold spliced the previous copy out of history', () => {
    expect(priorCopyState(tool(), [], true)).toBe('yes');
  });

  it('is no when the previous copy is still live', () => {
    const m = tool();
    expect(priorCopyState(m, [m], true)).toBe('no');
  });

  it('is unknown without prefix-stable, where nothing carries the mark', () => {
    const m = tool();
    expect(priorCopyState(m, [m], false)).toBe('?');
  });

  it('is unknown with no previous copy on record', () => {
    expect(priorCopyState(undefined, [], true)).toBe('?');
  });
});

// The region rule skips trimmed copies too. Sequence from a 32k qwen3.6 `/issue` turn: one file read
// whole five times, a shed before every re-read, paused twice by the region rule before an edit.
describe('ReadTrace region repeats skip copies the harness removed', () => {
  const tool = (): Message => ({ role: 'tool', callId: 'c', summary: 's' });
  const loops = (t: ReadTrace, round: number) => t.loopingReads(round, 2, 3, 2).map(l => l.path);
  const readEach = (t: ReadTrace, rounds: number[], shed?: Set<Message>) => {
    let previous: Message | undefined;
    for (const round of rounds) {
      if (previous && shed) shed.add(previous);
      t.record('src/ui/highlight.ts', 1, 'h', round, 209);
      previous = tool();
      t.attachMessage('src/ui/highlight.ts', previous);
    }
  };

  it('does not repeat a region whose earlier copies were all trimmed', () => {
    const shed = new Set<Message>();
    const t = new ReadTrace(m => shed.has(m));
    readEach(t, [0, 4, 6, 9], shed);
    expect(loops(t, 9)).toEqual([]);
  });

  it('still repeats the same reads while the copies are in the request', () => {
    const t = new ReadTrace(() => false);
    readEach(t, [0, 4, 6]);
    expect(loops(t, 6)).toEqual(['src/ui/highlight.ts']);
  });

  it('leaves the fifth trimmed pass with no edit to the no-progress backstop', () => {
    const shed = new Set<Message>();
    const t = new ReadTrace(m => shed.has(m));
    readEach(t, [0, 4, 6, 9, 13], shed);
    expect(loops(t, 13)).toEqual(['src/ui/highlight.ts']);
  });
});

describe('isTrimmedRange', () => {
  const setup = () => {
    const gone = new Set<Message>();
    const trace = new ReadTrace(m => gone.has(m));
    const read = (round: number, offset: number, limit: number): Message => {
      const msg: Message = { role: 'tool', callId: `c${round}`, summary: 'Read a.ts' };
      trace.record('a.ts', offset, 'h', round, limit);
      trace.attachMessage('a.ts', msg);
      return msg;
    };
    return { gone, trace, read };
  };

  it('is a slice of trimmed lines, never unread ones or lines a live copy holds', () => {
    const { gone, trace, read } = setup();
    const first = read(0, 1, 300);
    expect(trace.isTrimmedRange('a.ts', 40, 50)).toBe(false);
    gone.add(first);
    expect(trace.isTrimmedRange('a.ts', 40, 50)).toBe(true);
    expect(trace.isTrimmedRange('a.ts', 400, 50)).toBe(false);
    expect(trace.isTrimmedRange('b.ts', 1, 50)).toBe(false);
    read(1, 40, 50);
    expect(trace.isTrimmedRange('a.ts', 40, 50)).toBe(false);
    expect(trace.isTrimmedRange('a.ts', 100, 50)).toBe(true);
  });

  it('stops at the no-progress backstop, so trims cannot feed an endless loop', () => {
    const { gone, trace, read } = setup();
    for (let i = 0; i < 5; i++) gone.add(read(i, 1, 300));
    expect(trace.isTrimmedRange('a.ts', 1, 300)).toBe(false);
    trace.noteProgress();
    expect(trace.isTrimmedRange('a.ts', 1, 300)).toBe(true);
  });
});
