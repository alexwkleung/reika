// The petals `/reika` and `REIKA_BLOOM=1` draw above the input: what is on screen at time `t`, with
// no Ink in it. Bloom.tsx owns the clock and the colors.

export const BLOOM_STYLES = ['drift', 'gust', 'settle'] as const;
export type BloomStyle = (typeof BLOOM_STYLES)[number];

export const BLOOM_LINES = [
  "every token counts. these ones didn't.",
  'small models, big gardens',
  'nothing was added to your context',
  'still prefilling. enjoy the view.',
  'go outside. the flowers there are higher resolution.',
  'quantized to one petal',
  'beautiful flower, 0 tool calls',
  'the garden fits in the window',
  'try api once, go local forever',
  'your weights, your garden',
  'no api keys were harmed in this bloom',
  'free as in flowers',
  // The rest borrow the busy line's verbs (display/workingwords.ts).
  'Photosynthesizing… runs on sunlight, not credits',
  'Composting old tool output',
  'Watering the kv cache',
  'Deadheading the context window',
  'Enfleurage is real. Majesticating is not.',
  'Reikaing, Reikaifying, Reikaizing. pick one.',
  'Snacking… back in a moment',
  'Daydreaming at 12 tok/s',
  'Steeping… good tea and good tokens take time',
];

export const BLOOM_ROWS = 9;
// Below this there is no room to fall; the caller draws nothing.
export const BLOOM_MIN_ROWS = 5;
const GRASS_MIN_ROWS = 7;

// Seconds. The last petal lands, the line finishes typing, everything starts to go, nothing is left.
const LANDED = 2.7;
const TYPED = 3.3;
const LEAVING = 5.0;
export const BLOOM_SECONDS = 5.5;

// `shade` runs 0 (light) to 1 (deep) within the tone.
export type BloomCell = { ch: string; tone: 'petal' | 'grass' | 'text'; shade: number };
export type BloomFrame = (BloomCell | null)[][];

type Petal = {
  glyph: string;
  born: number;
  x: number;
  speed: number;
  sway: number;
  phase: number;
};

const swayAt = (p: Petal, age: number): number => Math.sin(age * 3 + p.phase) * p.sway;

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

  const density = { drift: 0.4, gust: 0.7, settle: 0.6 }[style];
  const petals: Petal[] = Array.from({ length: Math.round(width * density) }, () => {
    const nearness = random(); // near petals are bigger and faster
    return {
      glyph: nearness > 0.62 ? flower : nearness > 0.3 ? '*' : '·',
      born: random() * (style === 'settle' ? 1.6 : 2) - 0.3,
      // Wind blows left, toward the corner the last petal lands in, so a gust also comes from
      // past the right edge.
      x: random() * width * (style === 'gust' ? 1.5 : 1),
      speed: (4 + nearness * 4) * (airRows / 8),
      sway: 1 + random() * 2,
      phase: random() * Math.PI * 2,
    };
  });
  const blades = Array.from({ length: width }, () => ({
    kind: random(),
    shade: random(),
    grows: random() * 0.6,
  }));
  // When each column lets go at the end. Cells leave rather than fade to black, which would need
  // the terminal's background color.
  const leaves = Array.from(
    { length: width },
    () => LEAVING + random() * (BLOOM_SECONDS - LEAVING),
  );

  const petalAt = (p: Petal, t: number): [number, number] | null => {
    const age = t - p.born;
    if (age < 0) return null;
    const y = age * p.speed;
    if (style === 'settle' && y >= ground) {
      const fallTime = ground / p.speed;
      // A breeze clears the ground for the line.
      const blown = Math.max(0, t - Math.max(2, p.born + fallTime) - (p.x % 7) * 0.03);
      return [p.x + swayAt(p, fallTime) - blown * blown * 160, ground - blown * 4];
    }
    const wind = style === 'gust' ? age * 22 + age * age * 8 : 0;
    return [p.x + swayAt(p, age) - wind, y];
  };

  // The petal that ends as the line's own. It enters with the crowd and sways like it; only its
  // sideways drift is steered, so nothing marks it out until it lands.
  const lastPetalAt = (t: number): [number, number] | null => {
    const born = 0.5;
    const k = Math.min(1, (t - born) / (LANDED - born));
    if (k < 0) return null;
    const from = Math.min(width * 0.75, style === 'gust' ? 55 : 30);
    const glide = from * (1 - k * k * (3 - 2 * k));
    const sway = Math.sin(k * 7) * 2.5 * (1 - k);
    return [Math.max(0, glide + sway), k * airRows - 1];
  };

  const bladeAt = (x: number, t: number): BloomCell | null => {
    const { kind, shade, grows } = blades[x];
    if (t < grows || kind < 0.12) return null;
    const breeze = style === 'gust' ? t < 2.6 : style === 'settle' && t > 2 && t < 2.8;
    const lean = Math.sin(t * 2.2 - x * 0.25) - (breeze ? 0.9 : 0);
    const tall = lean > 0.6 ? '/' : lean < -0.6 ? '\\' : '|';
    const ch = kind < 0.35 ? ',' : kind < 0.5 ? '"' : kind < 0.6 ? '.' : tall;
    return { ch, tone: 'grass', shade };
  };

  return t => {
    const frame: BloomFrame = Array.from({ length: opts.rows }, () =>
      Array<BloomCell | null>(width).fill(null),
    );
    const put = (at: [number, number] | null, ch: string): void => {
      if (!at) return;
      const x = Math.round(at[0]);
      const y = Math.floor(at[1]);
      if (x < 0 || x >= width || y < 0 || y > ground) return;
      frame[y][x] = { ch, tone: 'petal', shade: y / ground };
    };
    for (const p of petals) put(petalAt(p, t), p.glyph);
    put(lastPetalAt(t), flower);
    if (t >= LANDED) {
      frame[ground][0] = { ch: flower, tone: 'petal', shade: 0.25 };
      const typed = Math.ceil(line.length * Math.min(1, (t - LANDED) / (TYPED - LANDED)));
      for (let i = 0; i < typed; i++) {
        frame[ground][i + 2] = { ch: line[i], tone: 'text', shade: 0 };
      }
    }
    if (hasGrass) frame[opts.rows - 1] = blades.map((_, x) => bladeAt(x, t));
    return t < LEAVING ? frame : frame.map(row => row.map((c, x) => (t < leaves[x] ? c : null)));
  };
}

// Random, but never the same one twice in a row.
export function pickOther<T>(items: readonly T[], last: T | undefined, random = Math.random): T {
  const pool = items.length > 1 ? items.filter(item => item !== last) : items;
  return pool[Math.floor(random() * pool.length)];
}
