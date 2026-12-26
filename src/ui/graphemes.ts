// Cursor positions between whole characters as drawn: an emoji is two or more UTF-16 units, and a
// step or a delete of one unit left half of it behind as a broken glyph.
const segmenter = new Intl.Segmenter();

const isAscii = (ch: string | undefined): boolean => ch === undefined || ch < '\x80';

// The cluster holding the unit at `index`. Segmented from the start of its line, since a cluster
// never crosses a line break and a cut anywhere else could land inside one.
function clusterAt(text: string, index: number): { start: number; end: number } {
  const from = text.lastIndexOf('\n', index - 1) + 1;
  const to = text.indexOf('\n', index);
  const line = text.slice(from, to === -1 ? text.length : to);
  const found = segmenter.segment(line).containing(index - from);
  if (!found) return { start: index, end: index + 1 };
  return { start: from + found.index, end: from + found.index + found.segment.length };
}

export function previousBoundary(text: string, cursor: number): number {
  if (cursor <= 0) return 0;
  if (isAscii(text[cursor - 1])) return cursor - 1;
  return clusterAt(text, cursor - 1).start;
}

export function nextBoundary(text: string, cursor: number): number {
  if (cursor >= text.length) return text.length;
  // An ASCII character can carry a combining mark or a keycap, so the one after it decides.
  if (isAscii(text[cursor]) && isAscii(text[cursor + 1])) return cursor + 1;
  return clusterAt(text, cursor).end;
}

// The start of the character `cursor` is inside, or `cursor` itself between two.
export function snapToBoundary(text: string, cursor: number): number {
  if (cursor <= 0 || cursor >= text.length || isAscii(text[cursor])) return cursor;
  return clusterAt(text, cursor).start;
}
