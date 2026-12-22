import { useEffect, useState } from 'react';
import wrapAnsi from 'wrap-ansi';

// How wide a block actually is, in columns.
//
// Ink lays a <Static> row out at its INTRINSIC width, not the terminal's: a Box in row direction
// hands each child the width it asks for and lets the row overflow. A column of <Text> wraps
// (the child inherits the parent's width), which is why most of the scrollback behaves — but a
// label-and-value row (the splash's `cwd:  <path>`) does not, and a long value runs off the
// edge for the TERMINAL to wrap, mid-token, with no hanging indent. Giving the row an explicit
// width is what puts the wrap back under Ink's control.
//
// `indent` is any margin the block sits behind (the diff view's marginLeft, a nested subagent
// block), which the block's own layout has to pay for out of the same columns.
export function contentWidth(indent = 0): number {
  // The App renders everything inside paddingX={1}, so two columns are gone before any block
  // starts. The floor keeps a pathologically narrow terminal from producing a zero-width layout.
  return Math.max(20, (process.stdout.columns || 80) - 2 - indent);
}

// `contentWidth()` that follows the terminal. Ink re-lays its yoga tree on a resize but does not
// re-run components, so a component that packs its own lines off `process.stdout.columns` keeps
// the old width until something else re-renders it — when idle, that's never. Subscribing to the
// resize event is what makes the packing responsive.
export function useContentWidth(indent = 0): number {
  const [width, setWidth] = useState(() => contentWidth(indent));
  useEffect(() => {
    const onResize = () => setWidth(contentWidth(indent));
    onResize();
    process.stdout.on('resize', onResize);
    return () => {
      process.stdout.off('resize', onResize);
    };
  }, [indent]);
  return width;
}

// wrap-ansi measures every word with string-width (a grapheme segmenter plus an emoji regex),
// which was ~45% of drawing a resumed 1.3MB session, mostly on rows that already fit. A line of
// printable ASCII under CSI codes that fits comes back from it byte-for-byte, so it is returned
// as is; anything else (wide or combining text, tabs, hyperlinks, a trim that would bite) goes
// to wrap-ansi. Same options as Ink's wrap, so the rows are the ones Ink would draw.
// The punctuation models write most (`→`, `—`, `✓`, `…`, `•`: a fifth of a measured session's
// rows held one) passes too: each is one code unit, one string-width cell and NFC-stable, which is
// all the shortcut assumes — `layout.test.ts` checks every one.
export const NARROW_PUNCTUATION = '→←↑↓—–…•·×✓≠≤≥‘’“”│─';
const STYLED_ASCII = new RegExp(`^[\\x20-\\x7e\\x1b${NARROW_PUNCTUATION}]*$`);
const CSI_SEQUENCE = /\x1b\[[0-9;]*[A-Za-z]/g;

function fitsUnwrapped(line: string, width: number, trim: boolean): boolean {
  if (!STYLED_ASCII.test(line)) return false;
  const plain = line.includes('\x1b') ? line.replace(CSI_SEQUENCE, '') : line;
  if (plain.length > width || plain.includes('\x1b')) return false;
  return !trim || !(plain.startsWith(' ') || plain.endsWith(' '));
}

export function wrapLines(text: string, width: number, trim = false): string {
  const lines = text.split('\n');
  if (lines.every(line => fitsUnwrapped(line, width, trim))) return text;
  return lines
    .map(line => (fitsUnwrapped(line, width, trim) ? line : wrapSlowLine(line, width, trim)))
    .join('\n');
}

// The wrapper's slow path, memoized. `wrapAnsi` measures every word of a styled line with
// string-width (~0.2ms for a 500-char highlighted code line), and the live region pays it for every
// line of a streaming block on every flush: a 400-line fence redrawn at 100 columns measured 88ms
// of wrap-ansi, the same lines wrapped again and again because the text grew by one line. The
// wrap is a pure function of (line, width, trim), so a flush only pays for the lines it added.
//
// Bounded by the bytes it holds and evicted oldest-first: this is a streaming aid, not a cache of
// the session, and a resumed 2MB session must not leave its rows pinned here.
const WRAP_CACHE_MAX_CHARS = 400_000;
const WRAP_CACHE_MAX_ENTRIES = 4096;
const wrapCache = new Map<string, string>();
let wrapCacheChars = 0;

function wrapSlowLine(line: string, width: number, trim: boolean): string {
  const key = `${width}:${trim ? 1 : 0}:${line}`;
  const hit = wrapCache.get(key);
  if (hit !== undefined) return hit;
  const wrapped = wrapAnsi(line, width, { trim, hard: true });
  wrapCache.set(key, wrapped);
  wrapCacheChars += key.length + wrapped.length;
  for (const oldest of wrapCache.keys()) {
    if (wrapCacheChars <= WRAP_CACHE_MAX_CHARS && wrapCache.size <= WRAP_CACHE_MAX_ENTRIES) break;
    const value = wrapCache.get(oldest)!;
    wrapCache.delete(oldest);
    wrapCacheChars -= oldest.length + value.length;
  }
  return wrapped;
}

// Display rows `text` takes at `width` columns — the unit Ink measures a frame in when it decides
// the frame is as tall as the viewport. Wrapped with the exact options Ink wraps with
// (build/wrap-text.js), so a row count measured here is the row count that gets drawn.
export function wrappedRows(text: string, width: number): number {
  return wrapLines(text, Math.max(1, width)).split('\n').length;
}

// Wrap styled text into rows that each carry every style active where they start (#852).
//
// wrap-ansi re-opens only ONE code at a break — the last it saw — so stacked styles lose all but
// the innermost: a comment is gray then italic, and its continuation rows came back italic in the
// default foreground; a changed word in a diff is a background then a foreground, and lost its
// highlight the same way. So the state at each row's end is replayed at the next row's start, and
// closed at the row's end so a row never leaks a style into whatever Ink draws after it. Same
// options as Ink's own wrap, so the break points and row count are unchanged. `trim` is for a caller
// that wraps prose itself (markdown), where wrap-ansi's default drops the space a break lands on.
export function wrapStyledRows(text: string, width: number, trim = false): string[] {
  const rows = wrapLines(text, Math.max(1, width), trim).split('\n');
  // One map, mutated row by row: the state is read as `lead` before the row's own codes are
  // applied and as `close` after, so no row needs a copy of it. A highlighted 120-line fence is
  // 120 rows through here on every live-region render, and this pass measured 14% of it.
  const open = new Map<SgrSlot, string>();
  return rows.map(row => {
    let lead = '';
    for (const code of open.values()) lead += code;
    applySgrState(row, open);
    let close = '';
    for (const slot of open.keys()) close += SGR_CLOSE[slot];
    return lead + row + close;
  });
}

// trim:false leaves the space wrap-ansi broke on at the head of a continuation row, one column
// right of the block's edge. A style can open ahead of it. Never for a row that starts a real line,
// whose leading whitespace is content.
export function dropWrapWhitespace(row: string): string {
  return row.replace(/^((?:\x1b\[[0-9;]*m)*) +/, '$1');
}

// The styled text whose plain characters are `[start, end)`, opening with the styles active at
// `start` and closing what is still open at `end`, so the slice stands on its own. Lets a caller
// style a whole line in one pass and cut it afterwards: a fragment styled alone loses its context,
// as a run of words from the middle of a comment does without the `//` that made it one (#852).
export function sliceStyled(text: string, start: number, end: number): string {
  const sgr = /\x1b\[[0-9;]*m/y;
  let open = new Map<SgrSlot, string>();
  let out = '';
  let plain = 0;
  let i = 0;
  while (i < text.length && plain < end) {
    sgr.lastIndex = i;
    const code = sgr.exec(text);
    if (code) {
      if (plain < start) open = sgrStateAfter(code[0], open);
      else out += code[0];
      i += code[0].length;
      continue;
    }
    if (plain === start) out = [...open.values()].join('') + out;
    if (plain >= start) out += text[i];
    plain++;
    i++;
  }
  const after = sgrStateAfter(out, new Map());
  return out + [...after.keys()].map(slot => SGR_CLOSE[slot]).join('');
}

type SgrSlot = 'fg' | 'bg' | 'weight' | 'italic' | 'underline' | 'inverse' | 'strike';
const SGR_CLOSE: Record<SgrSlot, string> = {
  fg: '\x1b[39m',
  bg: '\x1b[49m',
  weight: '\x1b[22m',
  italic: '\x1b[23m',
  underline: '\x1b[24m',
  inverse: '\x1b[27m',
  strike: '\x1b[29m',
};
const SIMPLE_SLOTS: Record<number, [SgrSlot, boolean]> = {
  1: ['weight', true],
  2: ['weight', true],
  3: ['italic', true],
  4: ['underline', true],
  7: ['inverse', true],
  9: ['strike', true],
  22: ['weight', false],
  23: ['italic', false],
  24: ['underline', false],
  27: ['inverse', false],
  29: ['strike', false],
  39: ['fg', false],
  49: ['bg', false],
};

// Which styles are open after `row`, starting from `before`. Each open slot holds the sequence that
// re-opens it; a compound sequence (`38;2;r;g;b`) is split into its own per-slot sequence.
function sgrStateAfter(row: string, before: Map<SgrSlot, string>): Map<SgrSlot, string> {
  const state = new Map(before);
  applySgrState(row, state);
  return state;
}

const SGR_CODE = /\x1b\[([0-9;]*)m/g;
// A sequence's parameters, read into one reused buffer: every row of a highlighted block carries
// several, and `split(';').map(Number)` allocated three arrays per code. Longest sequence reika
// writes is a truecolor `38;2;r;g;b` at five, but a longer one from a command's own output (an
// underline colour plus a truecolor pair runs past sixteen) falls back to the allocating read
// rather than losing its tail.
const sgrParams = new Int32Array(16);
let sgrParamCount = 0;
let sgrOverflow: number[] | null = null;

function readSgrParams(body: string): void {
  if (body.length === 0) {
    sgrParams[0] = 0; // a bare `\x1b[m` is a full reset
    sgrParamCount = 1;
    return;
  }
  let n = 0;
  let value = 0;
  for (let i = 0; i <= body.length; i++) {
    const c = i < body.length ? body.charCodeAt(i) : 59; // ';' closes the last parameter too
    if (c !== 59) {
      value = value * 10 + (c - 48);
      continue;
    }
    if (n === sgrParams.length) {
      sgrOverflow = body.split(';').map(Number);
      sgrParamCount = sgrOverflow.length;
      return;
    }
    sgrParams[n++] = value;
    value = 0;
  }
  sgrParamCount = n;
}

// Apply every SGR code in `row` to `state`, in place.
function applySgrState(row: string, state: Map<SgrSlot, string>): void {
  if (!row.includes('\x1b[')) return;
  SGR_CODE.lastIndex = 0;
  for (let match = SGR_CODE.exec(row); match; match = SGR_CODE.exec(row)) {
    sgrOverflow = null;
    readSgrParams(match[1]);
    const params: ArrayLike<number> = sgrOverflow ?? sgrParams;
    for (let i = 0; i < sgrParamCount; i++) {
      const p = params[i];
      if (p === 0) {
        state.clear();
      } else if (p === 38 || p === 48) {
        // 38;5;n and 38;2;r;g;b carry their color in the params that follow.
        const next = i + 1 < sgrParamCount ? params[i + 1] : -1;
        const span = next === 5 ? 2 : next === 2 ? 4 : 0;
        let code = '';
        for (let j = 0; j <= span && i + j < sgrParamCount; j++) {
          code += j === 0 ? `${params[i]}` : `;${params[i + j]}`;
        }
        state.set(p === 38 ? 'fg' : 'bg', `\x1b[${code}m`);
        i += span;
      } else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) {
        state.set('fg', `\x1b[${p}m`);
      } else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) {
        state.set('bg', `\x1b[${p}m`);
      } else if (SIMPLE_SLOTS[p]) {
        const [slot, opens] = SIMPLE_SLOTS[p];
        if (opens) state.set(slot, `\x1b[${p}m`);
        else state.delete(slot);
      }
    }
  }
}

// `hangingWrap`'s row count for the same text at the same width.
export function hangingRows(text: string, width: number, hang: number): number {
  return hangingWrap(text, width, hang).split('\n').length;
}

// Wrap `text` so that a marker-prefixed line ("  ↳ Ran: …", "$ …", "⏺︎ Bash(…)") keeps a HANGING
// INDENT: every row after the first lands under the text, not back at column 0.
//
// Ink has no hanging indent. A marker and its text share one <Text> (they must — adjacent <Text>
// siblings in a row Box lose the boundary character when the line wraps), so Ink wraps the whole
// string at the block's left edge and the continuation row starts flush left, visually detached
// from the line it belongs to (issue #167). Pre-wrapping here and injecting the indent ourselves
// puts every row where it belongs; Ink's own re-wrap is then a no-op because each row already fits.
//
// `width` is the block's full width including the marker. `hang` is the marker's width, which
// every continuation row is indented by. `first` is how many columns are already spent on the
// first row when the marker is not a fixed-width prefix (`⏺︎ Bash` before its args) — it defaults
// to `hang`, the fixed-marker case.
export function hangingWrap(text: string, width: number, hang: number, first = hang): string {
  const pad = ' '.repeat(hang);
  // wrap-ansi takes one width for the whole string, so a wider first prefix is paid for with
  // filler that is sliced back off after wrapping.
  const lead = ' '.repeat(Math.max(0, first - hang));
  const wrapAt = Math.max(1, width - hang);
  const out: string[] = [];
  let atStart = true;
  for (const line of text.split('\n')) {
    // Ink's own options (build/wrap-text.js), so the break points match what Ink would have
    // chosen and this stays a re-formatting of Ink's wrap rather than a second, different one.
    const rows = wrapLines(atStart ? lead + line : line, wrapAt).split('\n');
    rows.forEach((row, i) => {
      // trim:false leaves the whitespace wrap-ansi broke on at the head of the continuation row —
      // the whole run of it, so a line that breaks inside expanded tabs staggers further right on
      // every row. Under an indent that is pure noise, so drop it. Only for rows the wrap produced
      // (i > 0): leading whitespace after a REAL newline is content (indented code, tree output).
      const body = i === 0 ? row : row.replace(/^ +/, '');
      if (atStart) {
        out.push(body.slice(lead.length));
        atStart = false;
      } else {
        // A row that was nothing but wrap whitespace leaves the pad alone; emit it empty rather
        // than as trailing spaces, which carry real width and can push a row into a wrap.
        out.push(body ? pad + body : '');
      }
    });
  }
  return out.join('\n');
}
