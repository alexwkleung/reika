// The handful of HTML tags a reply uses for formatting, drawn as the markdown equivalents both
// front ends already draw, so the list lives here and they cannot drift (#1492). Every other tag
// stays literal text: a reply that says "wrap it in <Box>" or "pass <name>" is not writing markup,
// and dropping an unknown tag would take a word the reader needs with it.

export type HtmlFormat = 'strong' | 'em' | 'del' | 'code';

// A Map, so `<constructor>` is not looked up on Object.prototype.
const FORMAT_TAGS = new Map<string, HtmlFormat>([
  ['b', 'strong'],
  ['strong', 'strong'],
  ['i', 'em'],
  ['em', 'em'],
  ['s', 'del'],
  ['del', 'del'],
  ['code', 'code'],
]);

// All lowercase or all uppercase: `<Code>` and `<Strong>` are components a reply is naming.
// `</br>` is a break too: models write it for `<br>`, and a browser reads it as one.
const BR_TAG = /^<\/?(?:br|BR)\s*\/?>$/;
const BREAK_LINES = /^(?: {0,3}(?:<\/?(?:br|BR)\s*\/?>[ \t]*)+(?:\n|$))+/;
// Bare tags only: `<b onclick="…">` is text about a tag, and a page carries no attribute over
// either way (client/security.test.ts).
const PAIRED_TAG = /^<(\/?)([a-z]+|[A-Z]+)\s*>$/;

export type HtmlTag = { kind: 'br' } | { kind: 'open' | 'close'; format: HtmlFormat };

export function htmlTag(text: string): HtmlTag | null {
  if (BR_TAG.test(text)) return { kind: 'br' };
  const tag = PAIRED_TAG.exec(text);
  if (!tag) return null;
  const format = FORMAT_TAGS.get(tag[2]!.toLowerCase());
  return format ? { kind: tag[1] ? 'close' : 'open', format } : null;
}

// The lines holding only breaks that `src` opens with, or null. Between blocks a break has nothing to
// split, and marked reads such a line as raw HTML up to the next blank line, markdown included.
export function breakLinesAt(src: string): string | null {
  return BREAK_LINES.exec(src)?.[0] ?? null;
}

// A token with its inline tags paired up. marked hands an opening tag and its closing tag over as
// two separate tokens, so a span is only one once its closer has arrived: a tag still streaming, a
// stray closer with nothing open, and a tag opened inside a span that closed without it all stay
// the literal text they are drawn as today.
export type HtmlNode<T> =
  | { kind: 'item'; item: T }
  | { kind: 'br'; item: T }
  | { kind: 'format'; format: HtmlFormat; children: HtmlNode<T>[] };

// A `<br>` in a code span is text, as it is between backticks: `<code><br></code>` names the tag.
function literalBreaks<T>(nodes: HtmlNode<T>[]): HtmlNode<T>[] {
  return nodes.map(node => {
    if (node.kind === 'br') return { kind: 'item', item: node.item };
    if (node.kind === 'format') return { ...node, children: literalBreaks(node.children) };
    return node;
  });
}

// `htmlText` returns the raw text of an inline html token, null for every other token.
export function groupHtmlTags<T>(items: T[], htmlText: (item: T) => string | null): HtmlNode<T>[] {
  const root: HtmlNode<T>[] = [];
  const open: { format: HtmlFormat; at: number; nodes: HtmlNode<T>[] }[] = [];
  const here = () => open.at(-1)?.nodes ?? root;
  // A tag that never closed is text after all: its opener goes back where it was written, followed
  // by the children it had collected since.
  const unclose = (tag: { at: number; nodes: HtmlNode<T>[] }) => {
    open.pop();
    here().push({ kind: 'item', item: items[tag.at]! }, ...tag.nodes);
  };
  items.forEach((item, i) => {
    const text = htmlText(item);
    const tag = text === null ? null : htmlTag(text);
    if (tag === null) {
      here().push({ kind: 'item', item });
      return;
    }
    if (tag.kind === 'br') {
      here().push({ kind: 'br', item });
      return;
    }
    if (tag.kind === 'open') {
      open.push({ format: tag.format, at: i, nodes: [] });
      return;
    }
    // Closing a span ends every tag opened inside it that its own closer never reached.
    const match = open.findLastIndex(o => o.format === tag.format);
    if (match === -1) {
      here().push({ kind: 'item', item });
      return;
    }
    while (open.length > match + 1) unclose(open.at(-1)!);
    const span = open.pop()!;
    const children = span.format === 'code' ? literalBreaks(span.nodes) : span.nodes;
    here().push({ kind: 'format', format: span.format, children });
  });
  while (open.length > 0) unclose(open.at(-1)!);
  return root;
}
