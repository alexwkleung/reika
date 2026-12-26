import { describe, expect, it } from 'vitest';
import { nextBoundary, previousBoundary, snapToBoundary } from './graphemes.js';

describe('grapheme boundaries', () => {
  it('steps over a whole character, however many units it is', () => {
    for (const ch of ['a', '你', '👍', '👍🏽', '👨‍👩‍👧', '🇨🇦', 'e\u0301', '1\ufe0f\u20e3']) {
      const text = `x${ch}y`;
      expect(nextBoundary(text, 1), ch).toBe(1 + ch.length);
      expect(previousBoundary(text, 1 + ch.length), ch).toBe(1);
    }
  });

  it('splits a run of flags in pairs from the start of the line', () => {
    const text = 'a\n🇨🇦🇯🇵';
    expect(previousBoundary(text, text.length)).toBe(6);
    expect(nextBoundary(text, 2)).toBe(6);
  });

  it('steps over a line break by one, and stops at the ends', () => {
    expect(nextBoundary('👍\n👍', 2)).toBe(3);
    expect(previousBoundary('👍\n👍', 3)).toBe(2);
    expect(previousBoundary('👍', 0)).toBe(0);
    expect(nextBoundary('👍', 2)).toBe(2);
  });

  it('snaps a position inside a character to its start', () => {
    expect(snapToBoundary('a👍b', 2)).toBe(1);
    expect(snapToBoundary('a👍b', 3)).toBe(3);
  });
});
