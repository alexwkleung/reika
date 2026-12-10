import { describe, expect, it } from 'vitest';
import {
  EXTEND_ROUNDS,
  SubagentProgress,
  decideExtension,
  isProgressing,
  linesReadIn,
} from './subagentextend.js';

const edit = { edited: true, readNew: false };
const read = { edited: false, readNew: true };
const idle = { edited: false, readNew: false };

describe('isProgressing', () => {
  it('takes one recent edit, but asks for sustained reading', () => {
    expect(isProgressing([idle, edit, idle, idle])).toBe(true);
    expect(isProgressing([idle, read, read])).toBe(true);
    expect(isProgressing([read, read, read, idle, idle, read])).toBe(false);
  });

  it('ignores an edit older than the lookback', () => {
    expect(isProgressing([edit, idle, idle, idle])).toBe(false);
  });
});

describe('SubagentProgress', () => {
  it('counts forward paging, not a re-read or a slice of what was read', () => {
    const p = new SubagentProgress();
    p.noteRead(0, 'a.ts', 1, 300);
    p.noteRead(1, 'a.ts', 301, 600);
    expect(p.progressingBefore(2)).toBe(true);
    p.noteRead(2, 'a.ts', 1, 600);
    p.noteRead(3, 'a.ts', 250, 350);
    p.noteRead(4, 'a.ts', 1, 300);
    expect(p.progressingBefore(5)).toBe(false);
  });

  it('knows a whole-file read adds nothing once the end was reached', () => {
    const p = new SubagentProgress();
    p.noteRead(0, 'a.ts', 1, Infinity);
    p.noteRead(1, 'a.ts', 1, Infinity);
    p.noteRead(2, 'a.ts', 40, 80);
    expect(p.progressingBefore(3)).toBe(false);
  });

  it('counts rounds that recorded nothing', () => {
    const p = new SubagentProgress();
    p.noteEdit(0);
    expect(p.progressingBefore(3)).toBe(true);
    expect(p.progressingBefore(4)).toBe(false);
  });

  it('has nothing to go on before the first round', () => {
    expect(new SubagentProgress().progressingBefore(0)).toBe(false);
  });
});

describe('linesReadIn', () => {
  it('reads the returned range, open-ended when it reached the end of the file', () => {
    expect(linesReadIn('Read src/a.ts lines 1-300 of 480')).toEqual({ lo: 1, hi: 300 });
    expect(linesReadIn('Read src/a.ts lines 301-480 of 480')).toEqual({ lo: 301, hi: Infinity });
    expect(linesReadIn('Read failed: no such file')).toBeUndefined();
  });
});

describe('decideExtension', () => {
  const ok = {
    baseCap: 10,
    cap: 10,
    looping: false,
    readsPaused: false,
    trims: 0,
    fill: 0.5,
    progressing: true,
  };

  it('grants a few rounds at a time, up to twice the configured cap', () => {
    expect(decideExtension(ok)).toEqual({ cap: 10 + EXTEND_ROUNDS, reason: 'progress' });
    expect(decideExtension({ ...ok, cap: 19 }).cap).toBe(20);
    expect(decideExtension({ ...ok, cap: 20 })).toEqual({ cap: 20, reason: 'ceiling' });
  });

  it('grants with no known window', () => {
    expect(decideExtension({ ...ok, fill: undefined }).reason).toBe('progress');
  });

  it.each([
    [{ looping: true }, 'looping'],
    [{ readsPaused: true }, 'reads-paused'],
    [{ trims: 1 }, 'trimmed'],
    [{ fill: 1 }, 'full'],
    [{ progressing: false }, 'stalled'],
  ])('keeps the cap on %o', (over, reason) => {
    expect(decideExtension({ ...ok, ...over })).toEqual({ cap: 10, reason });
  });
});
