// The easter egg's words, timing and motion, shared by the TUI (ui/Bloom.tsx) and the page
// (web/client/Bloom.tsx). Positions are in columns and rows but fractional: the TUI rounds them to
// a cell, the page scales them to pixels.

export const BLOOM_STYLES = ['drift', 'gust', 'settle'] as const;
export type BloomStyle = (typeof BLOOM_STYLES)[number];

// Every line is its own sentence: a capital first letter and a full stop at the end.
export const BLOOM_LINES = [
  "Every token counts. These ones didn't.",
  'Small models, big gardens.',
  'Nothing was added to your context.',
  'Still prefilling. Enjoy the view.',
  'Go outside. The flowers there are higher resolution.',
  'Quantized to one petal.',
  'Beautiful flower, 0 tool calls.',
  'The garden fits in the window.',
  'Try API once, go local forever.',
  'Your weights, your garden.',
  'No API keys were harmed in this bloom.',
  'Free as in flowers.',
  'Every petal is a parameter.',
  'Grown locally, no cloud required.',
  'Zero tool calls. Maximum pollen.',
  'The context window is a greenhouse.',
  'Nothing leaves this machine. Not even scent.',
  'Pricing per million petals: free.',
  'A small model in a big world.',
  'Attention is all you need. Flowers help.',
  'The orchid does not need a system prompt.',
  'No server was warmed for this bloom.',
  'An orchid grown in a terminal.',
  'Cherry picking the cheeriest cherries.',
  'Dilly-dallying in quantized perfumes.',
  'Eternally doom looping gracefully.',
  'Chase the visionary. Not the model.',
  'Spiralling blossoms in parallel.',
  'Spawning petals sequentially.',
  // The rest borrow the busy line's verbs (workingwords.ts), whose ellipsis carries on lowercase.
  'Photosynthesizing… runs on sunlight, not credits.',
  'Composting old tool output.',
  'Watering the KV cache.',
  'Deadheading the context window.',
  'Enfleurage is real. Majesticating is not.',
  'Reikaing, Reikaifying, Reikaizing. Pick one.',
  'Snacking… back in a moment.',
  'Daydreaming at 12 tok/s.',
  'Steeping… good tea and good tokens take time.',
  'Pollinating… the bees are all local.',
  'Pruning… nothing important was lost.',
  'Sprouting… from a quantized seed.',
  'Grafting… onto a base model.',
  'Flourishing… entirely off-grid.',
  'Macerating… slowly, like good weights.',
  'Infusing… the context with patience.',
  'Unfurling… the sun costs nothing.',
  'Plushying… the softest plushies.',
  'Peaching… the peachiest of peaches.',
];

// A line that is this and nothing else is the front end's own: it is never sent or recorded.
export const isBloomLine = (line: string): boolean => line.trim() === '/reika';

// The bare name blooms too, but only where it cannot mean anything else: in shell mode it is a
// command, and once a conversation has begun it can be the answer to what the model just asked.
export const isBloomName = (
  line: string,
  mode: string | undefined,
  messages: readonly { role: string; meta?: boolean }[],
): boolean =>
  line.trim().toLowerCase() === 'reika' &&
  mode !== undefined &&
  mode !== 'shell' &&
  !messages.some(m => m.role === 'assistant' || (m.role === 'user' && !m.meta));

// Seconds: the last petal lands, its line is out in full, everything starts to go, nothing is left.
export const BLOOM_TIMES = { landed: 2.7, typed: 3.3, leaving: 5, over: 5.5 } as const;

// Muted sage, so the orchid petals stay the brightest thing on screen. Scenery, not a theme slot.
export const GRASS_RAMP: readonly [Rgb, Rgb] = [
  [0x8f, 0xb5, 0x8a],
  [0x4f, 0x7a, 0x55],
];

export type Rgb = readonly [number, number, number];

export function mixRgb([from, to]: readonly [Rgb, Rgb], t: number): Rgb {
  const at = (k: 0 | 1 | 2) => Math.round(from[k] + (to[k] - from[k]) * t);
  return [at(0), at(1), at(2)];
}

// `nearness` (0 to 1) is how close a petal reads: nearer ones are bigger and faster.
export type FallingPetal = { x: number; y: number; nearness: number; phase: number };
export type Fall = { petals: FallingPetal[]; last: { x: number; y: number } | null };

export function createFall(opts: {
  width: number;
  rows: number;
  style: BloomStyle;
  random?: () => number;
}): (t: number) => Fall {
  const { width, rows, style, random = Math.random } = opts;
  const ground = rows - 1;
  const density = { drift: 0.4, gust: 0.7, settle: 0.6 }[style];
  const petals = Array.from({ length: Math.round(width * density) }, () => {
    const nearness = random();
    return {
      nearness,
      born: random() * (style === 'settle' ? 1.6 : 2) - 0.3,
      // Wind blows left, toward the corner the last petal lands in, so a gust also comes from
      // past the right edge.
      x: random() * width * (style === 'gust' ? 1.5 : 1),
      speed: (4 + nearness * 4) * (rows / 8),
      sway: 1 + random() * 2,
      phase: random() * Math.PI * 2,
    };
  });
  const swayAt = (p: (typeof petals)[number], age: number) => Math.sin(age * 3 + p.phase) * p.sway;

  const petalAt = (p: (typeof petals)[number], t: number): { x: number; y: number } => {
    const age = t - p.born;
    const y = age * p.speed;
    if (style === 'settle' && y >= ground) {
      const fallTime = ground / p.speed;
      // A breeze clears the ground for the line.
      const blown = Math.max(0, t - Math.max(2, p.born + fallTime) - (p.x % 7) * 0.03);
      return { x: p.x + swayAt(p, fallTime) - blown * blown * 160, y: ground - blown * 4 };
    }
    const wind = style === 'gust' ? age * 22 + age * age * 8 : 0;
    return { x: p.x + swayAt(p, age) - wind, y };
  };

  // The petal that ends as the line's own. It enters with the crowd and sways like it; only its
  // sideways drift is steered, so nothing marks it out until it lands.
  const lastAt = (t: number): { x: number; y: number } | null => {
    const born = 0.5;
    const k = Math.min(1, (t - born) / (BLOOM_TIMES.landed - born));
    if (k < 0) return null;
    const from = Math.min(width * 0.75, style === 'gust' ? 55 : 30);
    const glide = from * (1 - k * k * (3 - 2 * k));
    const sway = Math.sin(k * 7) * 2.5 * (1 - k);
    return { x: Math.max(0, glide + sway), y: k * rows - 1 };
  };

  return t => ({
    petals: petals
      .filter(p => t >= p.born)
      .map(p => ({ ...petalAt(p, t), nearness: p.nearness, phase: p.phase })),
    last: lastAt(t),
  });
}

// Which way the grass leans at a column: below 0 is left, about ±1 in still air.
export function grassLean(style: BloomStyle, t: number, x: number): number {
  const breeze = style === 'gust' ? t < 2.6 : style === 'settle' && t > 2 && t < 2.8;
  return Math.sin(t * 2.2 - x * 0.25) - (breeze ? 0.9 : 0);
}

// Random, but never the same one twice in a row.
export function pickOther<T>(items: readonly T[], last: T | undefined, random = Math.random): T {
  const pool = items.length > 1 ? items.filter(item => item !== last) : items;
  return pool[Math.floor(random() * pool.length)]!;
}
