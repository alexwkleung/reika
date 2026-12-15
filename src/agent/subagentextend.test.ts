import { describe, expect, it } from 'vitest';
import {
  EXTEND_ROUNDS,
  SubagentProgress,
  decideExtension,
  isProgressing,
  linesReadIn,
} from './subagentextend.js';

const idle = { edited: false, readNew: false, newOutput: false };
const edit = { ...idle, edited: true };
const read = { ...idle, readNew: true };
const output = { ...idle, newOutput: true };

describe('isProgressing', () => {
  it('takes one recent edit, but asks for sustained reading', () => {
    expect(isProgressing([idle, edit, idle, idle])).toBe(true);
    expect(isProgressing([idle, read, read])).toBe(true);
    expect(isProgressing([read, read, read, idle, idle, read])).toBe(false);
  });

  it('takes new output as reading only when asked to', () => {
    expect(isProgressing([output, output, output])).toBe(false);
    expect(isProgressing([output, idle, output], true)).toBe(true);
    expect(isProgressing([read, idle, output], true)).toBe(true);
    expect(isProgressing([idle, idle, output], true)).toBe(false);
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

  it('counts an output once, and an empty one never', () => {
    const p = new SubagentProgress();
    p.noteOutput(0, 'a');
    p.noteOutput(1, 'b');
    expect(p.progressingBefore(2, true)).toBe(true);
    expect(p.progressingBefore(2)).toBe(false);
    p.noteOutput(2, 'a');
    p.noteOutput(3, '(no output)');
    p.noteOutput(4, '');
    expect(p.progressingBefore(5, true)).toBe(false);
  });

  it('has nothing to go on before the first round', () => {
    expect(new SubagentProgress().progressingBefore(0)).toBe(false);
  });
});

describe('SubagentProgress.trimmedBefore', () => {
  it('sees a trim only in the last three rounds before the decision', () => {
    const p = new SubagentProgress();
    p.noteTrim(5);
    expect(p.trimmedBefore(5)).toBe(false);
    expect(p.trimmedBefore(6)).toBe(true);
    expect(p.trimmedBefore(8)).toBe(true);
    expect(p.trimmedBefore(9)).toBe(false);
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
    trimmedRecently: false,
    trimmedEarlier: false,
    fill: 0.5,
    projectedFill: 0.8,
    progressing: true,
    progressingByOutput: true,
  };

  it('grants a few rounds at a time, up to twice the configured cap', () => {
    expect(decideExtension(ok)).toEqual({ cap: 10 + EXTEND_ROUNDS, reason: 'progress' });
    expect(decideExtension({ ...ok, cap: 19 }).cap).toBe(20);
    expect(decideExtension({ ...ok, cap: 20 })).toEqual({ cap: 20, reason: 'ceiling' });
  });

  it('lets new output earn the first extension only', () => {
    const byOutput = { ...ok, progressing: false };
    expect(decideExtension(byOutput)).toEqual({ cap: 13, reason: 'new-output' });
    expect(decideExtension({ ...byOutput, cap: 13 })).toEqual({ cap: 13, reason: 'stalled' });
  });

  it('grants after an earlier trim when the extension fits', () => {
    expect(decideExtension({ ...ok, trimmedEarlier: true }).reason).toBe('progress');
  });

  it('lets a subagent that never trimmed grow past the threshold', () => {
    expect(decideExtension({ ...ok, projectedFill: 1.2 }).reason).toBe('progress');
  });

  it('grants with no known window', () => {
    expect(decideExtension({ ...ok, fill: undefined }).reason).toBe('progress');
  });

  it.each([
    [{ looping: true }, 'looping'],
    [{ readsPaused: true }, 'reads-paused'],
    [{ trimmedRecently: true, trimmedEarlier: true }, 'trimmed'],
    [{ fill: 1 }, 'full'],
    [{ trimmedEarlier: true, projectedFill: 1 }, 'no-room'],
    [{ progressing: false, progressingByOutput: false }, 'stalled'],
  ])('keeps the cap on %o', (over, reason) => {
    expect(decideExtension({ ...ok, ...over })).toEqual({ cap: 10, reason });
  });
});
