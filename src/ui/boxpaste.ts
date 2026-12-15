// Text selected in the terminal is copied as drawn, so a selection over reika's own input box (or a
// dialog) carries the frame: `│` down both sides, the padding, the `> ` prompt and the indent under
// it, and a hard newline wherever the text wrapped. Pasted back in, that lands as a broken buffer.
// This takes the frame back off. It only acts on a paste whose every line is framed, so ordinary
// text that merely contains a `│` passes through untouched.

const BAR = '│';
const FRAME_RULE = /^[\s╭╮╰╯┌┐└┘─]*[╭╮╰╯┌┐└┘─][\s╭╮╰╯┌┐└┘─]*$/;
const LEFT_BAR = /^\s*│ ?/;
const RIGHT_BAR = /\s*│\s*$/;
const INPUT_PROMPT = /^(?:> |\$ |\? |… {2})/;
const CLAMP_NOTE = /^… \d+ lines (?:above|below)$/;
// The input box's chrome inside its bars: one column of left padding, two of right, and the
// prompt's two columns (Input.tsx `bufferWidth`).
const INPUT_CHROME = 5;

export function unwrapBoxPaste(text: string): string {
  const trailingNewline = text.endsWith('\n');
  const lines = (trailingNewline ? text.slice(0, -1) : text).split('\n');
  const body = lines.filter(l => !FRAME_RULE.test(l));
  if (body.length < 2 || !isFramed(body)) return text;

  // Width between the bars, read off any row the selection spans whole.
  let inner: number | null = null;
  for (const l of body) {
    const a = l.indexOf(BAR);
    const b = l.lastIndexOf(BAR);
    if (a !== -1 && b > a) inner = Math.max(inner ?? 0, b - a - 1);
  }

  const rows = body.map(l => l.replace(LEFT_BAR, '').replace(RIGHT_BAR, '').replace(/\s+$/, ''));
  // A bar inside the frame is a table drawn in box characters, not reika's chrome.
  if (rows.some(r => r.includes(BAR))) return text;
  const out = isInputBox(rows) ? unwrapInput(rows, inner) : dedent(rows);
  return out + (trailingNewline ? '\n' : '');
}

// Every line has a bar at an edge: both on the middle lines, while the first may have been
// selected from mid-row (no left bar) and the last may stop short of the right one.
function isFramed(lines: string[]): boolean {
  return lines.every((l, i) => {
    const left = l.trimStart().startsWith(BAR);
    const right = RIGHT_BAR.test(l);
    if (i === 0) return right;
    if (i === lines.length - 1) return left;
    return left && right;
  });
}

function isInputBox(rows: string[]): boolean {
  return INPUT_PROMPT.test(rows[0]) && rows.slice(1).every(r => r === '' || r.startsWith('  '));
}

// The input box draws a wrapped row and a typed line break the same way, so the break is read off
// the layout: a row that wrapped is one the next row's first word could not have fit on, and a
// continuation row never starts with a space (the wrap drops it), where a typed line may.
function unwrapInput(rows: string[], inner: number | null): string {
  const text = rows
    .map((r, i) => (i === 0 ? r.replace(INPUT_PROMPT, '') : r.slice(2)))
    .filter(r => !CLAMP_NOTE.test(r));
  const width = inner === null ? null : inner - INPUT_CHROME;
  let out = text[0] ?? '';
  for (let i = 1; i < text.length; i++) {
    const prev = text[i - 1];
    const next = text[i];
    const firstWord = next.split(' ')[0];
    const wrapped =
      width !== null &&
      next !== '' &&
      !next.startsWith(' ') &&
      prev.length + 1 + firstWord.length > width;
    if (!wrapped) out += '\n' + next;
    // A row with no space in it that fills the width is a word broken mid-way: no space was lost.
    else out += (prev.length >= width && !prev.includes(' ') ? '' : ' ') + next;
  }
  return out;
}

function dedent(rows: string[]): string {
  const indents = rows.filter(r => r.trim()).map(r => r.length - r.trimStart().length);
  const cut = indents.length ? Math.min(...indents) : 0;
  return rows.map(r => r.slice(cut)).join('\n');
}
