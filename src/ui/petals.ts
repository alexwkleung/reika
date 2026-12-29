// The easter egg as terminal cells: what is on screen at time `t`, with no Ink in it. The motion is
// display/bloom.ts; Bloom.tsx owns the clock and the colors.
import { BLOOM_TIMES, createFall, grassLean, type BloomStyle } from '../display/bloom.js';

export const BLOOM_ROWS = 9;
// Below this there is no room to fall; the caller draws nothing.
export const BLOOM_MIN_ROWS = 5;
const GRASS_MIN_ROWS = 7;

// `shade` runs 0 (light) to 1 (deep) within the tone.
export type BloomCell = { ch: string; tone: 'petal' | 'grass' | 'text'; shade: number };
export type BloomFrame = (BloomCell | null)[][];

export function createBloom(opts: {
  width: number;
  rows: number;
  style: BloomStyle;
  line: string;
  flower: string;
  random?: () => number;
}): (t: number) => BloomFrame {
  const { width, style, flower, random = Math.random } = opts;
  const hasGrass = opts.rows >= GRASS_MIN_ROWS;
  const airRows = opts.rows - (hasGrass ? 1 : 0);
  const ground = airRows - 1;
  const line = [...opts.line].slice(0, Math.max(0, width - 2));
  const fallAt = createFall({ width, rows: airRows, style, random });
  const blades = Array.from({ length: width }, () => ({
    kind: random(),
    shade: random(),
    grows: random() * 0.6,
  }));
  // When each column lets go at the end. Cells leave rather than fade to black, which would need
  // the terminal's background color.
  const { landed, typed, leaving, over } = BLOOM_TIMES;
  const leaves = Array.from({ length: width }, () => leaving + random() * (over - leaving));

  const bladeAt = (x: number, t: number): BloomCell | null => {
    const { kind, shade, grows } = blades[x];
    if (t < grows || kind < 0.12) return null;
    const lean = grassLean(style, t, x);
    const tall = lean > 0.6 ? '/' : lean < -0.6 ? '\\' : '|';
    const ch = kind < 0.35 ? ',' : kind < 0.5 ? '"' : kind < 0.6 ? '.' : tall;
    return { ch, tone: 'grass', shade };
  };

  return t => {
    const frame: BloomFrame = Array.from({ length: opts.rows }, () =>
      Array<BloomCell | null>(width).fill(null),
    );
    const put = (at: { x: number; y: number }, ch: string): void => {
      const x = Math.round(at.x);
      const y = Math.floor(at.y);
      if (x < 0 || x >= width || y < 0 || y > ground) return;
      frame[y][x] = { ch, tone: 'petal', shade: y / ground };
    };
    const { petals, last } = fallAt(t);
    for (const p of petals) put(p, p.nearness > 0.62 ? flower : p.nearness > 0.3 ? '*' : '·');
    if (last) put(last, flower);
    if (t >= landed) {
      frame[ground][0] = { ch: flower, tone: 'petal', shade: 0.25 };
      const shown = Math.ceil(line.length * Math.min(1, (t - landed) / (typed - landed)));
      for (let i = 0; i < shown; i++) {
        frame[ground][i + 2] = { ch: line[i], tone: 'text', shade: 0 };
      }
    }
    if (hasGrass) frame[opts.rows - 1] = blades.map((_, x) => bladeAt(x, t));
    return t < leaving ? frame : frame.map(row => row.map((c, x) => (t < leaves[x] ? c : null)));
  };
}
