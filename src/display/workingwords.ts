// The working line's words and timing, shared by the TUI's Working (Ink) and the web page's busy
// line, so the two rotate the same verbs at the same pace. Nothing here may load Ink or Node.

// The full-glyph spinner; glyphs.ts falls back to ASCII on a console that cannot draw braille.
export const BRAILLE_SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export const SHIMMER_RADIUS = 2; // band reaches this many chars either side of the tip.

// One 80ms timer drives both effects (a single re-render per tick). The spinner
// advances every tick; the shimmer tip advances every SHIMMER_STEP ticks so it
// sweeps more slowly and calmly than the spinner spins.
export const TICK_MS = 80;
export const SHIMMER_STEP = 2; // ticks per shimmer step (~160ms) — gentle, not strobey.
export const SHIMMER_PAUSE = 6; // dark frames after each sweep so it breathes.

// Rotating words for the default label (#500, `REIKA_WORKING_WORDS`). Garden and perfumery
// verbs, after the orchid the brand is drawn from. A few plain verbs (Pondering, Tinkering) leaven
// the theme so the line does not read as a costume. Other verbs may be included for completeness.
// Only the idle-turn "Working" rotates: a harness state
// (typechecking, loop recovery, the spin hint) is information and keeps its fixed wording.
// Two rules for an addition: no word may name something the harness actually does (its busy labels
// and the live row's tool verbs — Typechecking, Thinking, Reading, Writing, Running, Searching,
// Fetching …), or the rotation reads as status; and keep it to 17 chars, since a word holds
// ~0.64s per letter (`ticksPerWord`) and Photosynthesizing already sits ~15s. Both are tested.
export const WORKING_WORDS = [
  'Working',
  'Blooming',
  'Budding',
  'Unfurling',
  'Sprouting',
  'Tending',
  'Pruning',
  'Grafting',
  'Rooting',
  'Germinating',
  'Cultivating',
  'Pollinating',
  'Arranging',
  'Blossoming',
  'Photosynthesizing',
  'Perfuming',
  'Scenting',
  'Wafting',
  'Diffusing',
  'Distilling',
  'Infusing',
  'Steeping',
  'Macerating',
  'Blending',
  'Enfleuraging',
  'Fragrancing',
  'Reminiscenting',
  'Perfuminating',
  'Majesticating',
  'Beautifying',
  'Lovelifying',
  'Cherrying',
  'Cherryifying',
  'Eleganting',
  'Summering',
  'Flowering',
  'Exploring',
  'Reikaing',
  'Reikaifying',
  'Reikaizing',
  'Naturing',
  'Leafing',
  'Candying',
  'Wising',
  'Refining',
  'Floraling',
  'Adoring',
  'Gracing',
  'Floralizing',
  'Cherryizing',
  'Majesticizing',
  'Perfumizing',
  'Bouqueting',
  'Flourishing',
  'Posying',
  'Orchiding',
  'Misting',
  'Mistifying',
  'Composing',
  'Layering',
  'Clarifying',
  'Orchidizing',
  'Hybridizing',
  // The caretaking half of the garden: the earlier batch covered growth, these cover the work.
  'Watering',
  'Sowing',
  'Planting',
  'Mulching',
  'Composting',
  'Deadheading',
  'Trellising',
  'Staking',
  'Harvesting',
  'Winnowing',
  'Transplanting',
  // The finishing half of the perfumery bench, after the extraction verbs above.
  'Tincturing',
  'Decanting',
  'Curing',
  'Atomizing',
  'Sublimating',
  'Condensing',
  'Percolating',
  'Sifting',
  // Fewer coinages than the block above: a plausible English verb reads funnier in company.
  'Adorning',
  'Petaling',
  'Nectaring',
  'Aromatizing',
  'Cherishing',
  // Plain English, deliberately a minority, so a long turn does not sound continuously in bloom.
  'Pondering',
  'Musing',
  'Daydreaming',
  'Dreaming',
  'Tinkering',
  'Whittling',
  'Noodling',
  'Wrangling',
  'Untangling',
  'Simmering',
  // The tea corner: steeping was already covered above, so these take the brewer's and the
  // pastry chef's side of it. Plausible English does most of the work; Coinage lives with the
  // fruit and leaf kinds below.
  'Brewing',
  'Proofing', // dough rising, and a wink at proving something
  'Rising',
  'Whisking',
  'Glazing', // pastries, and the gloss on a leaf
  'Zesting',
  'Chewing', // the boba one
  'Snacking', // off-menu, but the line can afford a snack break
  // Fruit, following the Cherrying / Cherryifying / Cherryizing house style: a plain -ing and
  // an -ifying coinage per berry, kept under 17 chars.
  'Berrying',
  'Blueberrying',
  'Blueberrifying',
  'Strawberrying',
  'Strawberrifying',
  'Raspberrifying',
  'Mangosting',
  'Lycheeing',
  'Peaching',
  'Peachifying',
  // Leaf and flower names turned into verbs.
  'Matchaing',
  'Oolonging',
  'Jasmining',
  // The oddballs, kept apart: plush toys and machine learning have no theme, and the
  // rotation can be strange in small doses.
  'Plushying',
  'Plushifying',
  'Inferencing',
  'Hugging',
  'Dearing',
  'Drawing',
] as const;
// A word holds for this many full shimmer sweeps, so it swaps in the pause after a sweep
// rather than mid-glow, and a longer word stays up as long as it takes to sweep it.
const SWEEPS_PER_WORD = 4;

export function ticksPerWord(word: string): number {
  return SWEEPS_PER_WORD * (word.length + 1 + SHIMMER_PAUSE) * SHIMMER_STEP;
}

// A random index other than `current`, so a swap is always visibly a swap.
export function nextWordIndex(current: number, count: number, rand = Math.random): number {
  if (count < 2) return 0;
  const step = 1 + Math.floor(rand() * (count - 1));
  return (current + step) % count;
}

// Stepped rather than derived from the tick: `cycle` follows the label's length, so a modulo moved
// the tip whenever a prefill label changed width (#914). A shorter label past its end wraps here.
export function nextSweep(sweep: number, cycle: number): number {
  return sweep + 1 >= cycle ? 0 : sweep + 1;
}
