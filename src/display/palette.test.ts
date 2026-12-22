import { describe, expect, it } from 'vitest';
import { palette } from './palette.js';

// CIE L* of a hex colour — the scale palette.ts's own comments quote (`muted` L* 59, secondary 66).
function lightness(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const linear = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const y =
    0.2126 * linear((n >> 16) & 255) + 0.7152 * linear((n >> 8) & 255) + 0.0722 * linear(n & 255);
  return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
}

describe('palette neutrals', () => {
  // The ladder the scrollback reads as depth: chrome recedes (muted), a step up is UI text
  // (secondary), a reply's marker sits above that, and tool activity is the brightest grey. The
  // hexes move whenever the palette is retuned; the order is what must survive — lightening muted
  // without lifting the rest flattened the top of the ladder once.
  it('keeps muted < secondary < reply < tool', () => {
    const ladder = ['muted', 'secondary', 'reply', 'tool'] as const;
    const steps = ladder.map(slot => lightness(palette[slot]));
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(new Set(steps).size).toBe(steps.length);
  });
});
