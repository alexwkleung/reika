import { describe, expect, it } from 'vitest';
import { BLOOM_LINES, BLOOM_STYLES, BLOOM_TIMES, pickOther } from '../display/bloom.js';
import { BLOOM_ROWS, createBloom, type BloomFrame } from './petals.js';

function seeded(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

const text = (frame: BloomFrame): string[] => frame.map(row => row.map(c => c?.ch ?? ' ').join(''));

describe.each(BLOOM_STYLES)('bloom: %s', style => {
  it('fills exactly its box in every frame, at any size', () => {
    for (const [width, rows] of [
      [20, 5],
      [60, 7],
      [180, BLOOM_ROWS],
    ]) {
      const at = createBloom({
        width,
        rows,
        style,
        line: BLOOM_LINES[4],
        flower: '✿',
        random: seeded(7),
      });
      for (let t = 0; t <= BLOOM_TIMES.over; t += 0.05) {
        const frame = at(t);
        expect(frame).toHaveLength(rows);
        expect(frame.every(row => row.length === width)).toBe(true);
      }
    }
  });

  it('ends on the whole line, clear of petals, then on nothing', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const at = createBloom({
        width: 80,
        rows: BLOOM_ROWS,
        style,
        line: 'small models',
        flower: '✿',
        random: seeded(seed),
      });
      expect(text(at(4.9))[BLOOM_ROWS - 2].trimEnd()).toBe('✿ small models');
      expect(text(at(BLOOM_TIMES.over)).join('').trim()).toBe('');
    }
  });
});

it('drops the grass before the petals on a short pane', () => {
  const rows = (n: number) =>
    createBloom({ width: 40, rows: n, style: 'drift', line: 'x', flower: '✿' })(4);
  expect(rows(7)[6].some(c => c?.tone === 'grass')).toBe(true);
  expect(
    rows(6)
      .flat()
      .some(c => c?.tone === 'grass'),
  ).toBe(false);
});

it('never picks the same item twice in a row', () => {
  for (const r of [0, 0.5, 0.999]) expect(pickOther(['a', 'b', 'c'], 'b', () => r)).not.toBe('b');
  expect(pickOther(['a'], 'a')).toBe('a');
});
