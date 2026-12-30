import { arrivingMathFenceIndex, arrivingMathIndex, mathAt } from './mathtokens.js';

// Finishes the markup a live stream has opened but not closed yet, so a span is styled from its
// first letter: `**the loo` parses as `**the loo**`. Hiding the opener until its closer arrived
// drew the span plain and then restyled it in front of the user. Only a marker that is still
// ambiguous is held back, never a word, apart from math, which has nothing to show until it closes.
// For live text only; a committed message renders as written.
export function completeLiveMarkdown(text: string): string {
  const lineStart = text.lastIndexOf('\n') + 1;
  const before = text.slice(0, lineStart);
  const line = text.slice(lineStart);
  const mathFence = arrivingMathFenceIndex(text);
  if (mathFence !== -1 && !endsInsideFence(text.slice(0, mathFence))) {
    return text.slice(0, mathFence);
  }
  if (FENCE_ARRIVING.test(line)) return before;
  if (endsInsideFence(before)) return text;
  const math = arrivingMathIndex(text, text.lastIndexOf('\n\n') + 1);
  if (math !== -1) return completeLiveMarkdown(text.slice(0, math));
  const [above = '', aboveThat = ''] = before.split('\n').slice(-3, -1).reverse();
  const row = TABLE_ROW.test(line) ? completeTableRow(line, TABLE_ROW.test(above)) : line;
  // Nothing to draw under a header yet: its delimiter row is due, or the next row's text is held.
  if (TABLE_ROW.test(above) && !TABLE_ROW.test(aboveThat) && /^[\s|:-]*$/.test(row)) {
    return before + delimiterFor(above);
  }
  if (TABLE_ROW.test(line)) return before + row;
  if (MARKER_ONLY.test(line)) return before;
  if (/^(?: {4}|\t)/.test(line) && !LIST_ITEM.test(before)) return text; // indented code

  const start = inlineStart(text, lineStart);
  const lead = BLOCK_LEAD.exec(text.slice(start))![0].length;
  const body = closeInline(text.slice(start + lead));
  // A bullet whose text was all held back is a bare `-`, which underlines the line above.
  if (!body.trim()) return text.slice(0, start);
  return text.slice(0, start + lead) + body;
}

// `` ` ``, ` `` `, ```` ```ts ````: a fence line shows as backticks or an extra code row until its
// newline.
const FENCE_ARRIVING = /^[ \t]*(?:`|`{2,}[^`]*|~{1,2}|~{3,}.*)$/;

// A line that is nothing but a block marker so far. A lone `-` under a paragraph is a setext
// underline, which flashed the line above as a heading; `[x` is half a task box.
const MARKER_ONLY =
  /^[ \t]*(?:-+|=+|[*_]+|\+|#{1,6}|>|\d{1,3}[.)]?|(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ xX]?\]?)[ \t]*$/;

const LIST_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/m;
const TABLE_ROW = /^[ \t]*\|/;
const BLOCK_LEAD =
  /^[ \t]*(?:>[ \t]?)*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+)?/;

function endsInsideFence(text: string): boolean {
  let open: string | null = null;
  for (const [, fence, info] of text.matchAll(
    /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/gm,
  )) {
    if (open === null) {
      if (fence![0] === '~' || !info!.includes('`')) open = fence!;
    } else if (fence![0] === open[0] && fence!.length >= open.length && !info!.trim()) {
      open = null;
    }
  }
  return open !== null;
}

// A header row becomes a table only at the delimiter row below it, so until that has arrived one is
// supplied: the box is drawn from the first cell instead of replacing a line of raw pipes.
function completeTableRow(line: string, hasHeader: boolean): string {
  const cell = line.lastIndexOf('|') + 1;
  const row = line.slice(0, cell) + closeInline(line.slice(cell));
  if (!/[^|\s]/.test(row)) return '';
  return hasHeader ? row : `${row}\n${delimiterFor(row)}`;
}

function delimiterFor(header: string): string {
  const cells = header
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/);
  return `${/^[ \t]*/.exec(header)![0]}${'|---'.repeat(cells.length)}|`;
}

// Half the tables a model jots down in its thinking have no delimiter row, and without one markdown
// runs the rows together as a paragraph. For Thinking only: replies do write it.
export function supplyTableDelimiters(text: string): string {
  if (!/^ {0,3}\|/m.test(text)) return text;
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i]!;
    out.push(header);
    if (!/^ {0,3}\|/.test(header)) continue;
    let end = i + 1;
    while (end < lines.length && TABLE_ROW.test(lines[end]!)) end++;
    const rows = lines.slice(i + 1, end);
    const isTable =
      /^ {0,3}\|.*\|.*\|[ \t]*$/.test(header) &&
      // Nothing but pipes and dashes under the header is a delimiter, perhaps still arriving.
      /[^\s|:-]/.test(rows[0] ?? '') &&
      !rows.some(row => /^[\s|:-]*-{3}[\s|:-]*$/.test(row)) &&
      !endsInsideFence(lines.slice(0, i).join('\n'));
    if (isTable) out.push(delimiterFor(header));
    out.push(...rows);
    i = end - 1;
  }
  return out.join('\n');
}

// Emphasis may open on an earlier line of the same paragraph, so the scan starts at the paragraph's
// first line rather than the last line's.
function inlineStart(text: string, lineStart: number): number {
  let start = lineStart;
  while (start > 0) {
    const current = text.slice(start).split('\n', 1)[0]!;
    if (/^[ \t]*(?:>|#{1,6}[ \t])/.test(current) || LIST_ITEM.test(current)) break;
    const above = text.lastIndexOf('\n', start - 2) + 1;
    const line = text.slice(above, start - 1);
    if (!line.trim() || /^[ \t]*(?:`{3}|~{3}|#{1,6}[ \t]|\||>)/.test(line)) break;
    start = above;
  }
  return start;
}

// `likely` is false for an opener that is more often literal (`src/*.ts`): it can still be closed
// by the stream, but is not closed on a guess.
type Opener = { marker: string; at: number; likely: boolean };

function closeInline(text: string): string {
  const open: Opener[] = [];
  let link = -1;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\') {
      if (i === text.length - 1) return finishSpans(text.slice(0, i), open, link);
      i += mathAt(text.slice(i), text[i - 1])?.raw.length ?? 2;
    } else if (ch === '$') {
      i += mathAt(text.slice(i), text[i - 1])?.raw.length ?? 1;
    } else if (ch === '`') {
      const run = /^`+/.exec(text.slice(i))![0];
      const from = i + run.length;
      const close = [...text.slice(from).matchAll(/`+/g)].find(m => m[0] === run);
      if (close) {
        i = from + close.index + run.length;
      } else {
        // Everything past an unclosed opener is code, so no marker in it is markup.
        const code = text.slice(from).replace(/`+$/, '');
        return finishSpans(text.slice(0, i) + (code.trim() ? run + code + run : ''), open, link);
      }
    } else if (ch === '*' || ch === '_' || ch === '~') {
      let length = 1;
      while (text[i + length] === ch) length++;
      // Opener, closer, or the first half of either: the next character decides.
      if (i + length === text.length) return finishSpans(text.slice(0, i), open, link);
      readEmphasis(text, i, length, open);
      i += length;
    } else {
      if (ch === '[' && /^$|[\s(*_!]/.test(text[i - 1] ?? '')) link = i;
      // `[WIP] fix` is brackets, not a link.
      else if (ch === ']' && i + 1 < text.length && text[i + 1] !== '(') link = -1;
      else if (ch === ')') link = -1;
      i++;
    }
  }
  return finishSpans(text, open, link);
}

function readEmphasis(text: string, at: number, length: number, open: Opener[]): void {
  const ch = text[at]!;
  const prev = text[at - 1] ?? ' ';
  const next = text[at + length]!;
  // `snake_case` is not emphasis, and one `~` is "about" (`~5`).
  const insideWord = ch === '_' && /\w/.test(prev) && /\w/.test(next);
  if (insideWord || (ch === '~' && length !== 2)) return;
  let left = length;
  while (left > 0 && /\S/.test(prev)) {
    const top = open.at(-1);
    const wanted = left === 1 ? ch : left === 2 ? ch + ch : top?.marker;
    const match = open.findLastIndex(o => o.marker === wanted && o.marker[0] === ch);
    if (match === -1) break;
    left -= open[match]!.marker.length;
    open.length = match;
  }
  if (left <= 0 || /\s/.test(next)) return;
  const afterBoundary = /[\s([{"'“‘—*_~]/.test(prev);
  if (left >= 2) {
    open.push({ marker: ch + ch, at, likely: next !== '/' && (ch !== '_' || afterBoundary) });
  }
  if (left % 2 === 1) {
    open.push({ marker: ch, at, likely: afterBoundary && !/[/.,;:)]/.test(next) });
  }
}

const PARTIAL_ENTITY = /&(?:a(?:mp?)?|lt?|gt?|q(?:u(?:ot?)?)?|#(?:39?)?)?$/;

function finishSpans(text: string, open: Opener[], link: number): string {
  let out = text;
  let spans = open.filter(o => o.likely);
  if (link >= 0) {
    // A link whose URL is still arriving is drawn as its text, which is what it renders to.
    const from = text[link - 1] === '!' ? link - 1 : link;
    out = text.slice(0, from) + text.slice(link + 1).replace(/\](?:\([^)]*)?$/, '');
    const dropped = link + 1 - from;
    spans = spans.map(o => (o.at > link ? { ...o, at: o.at - dropped } : o));
  }
  out = out.replace(PARTIAL_ENTITY, '');
  // A closer after a space does not close, so it goes before the trailing one.
  const body = out.trimEnd();
  const space = out.slice(body.length);
  out = body;
  for (const { marker, at } of spans.reverse()) {
    // Its content was all held back.
    if (out.length <= at + marker.length) out = out.slice(0, at);
    else out += marker;
  }
  return out + space;
}
