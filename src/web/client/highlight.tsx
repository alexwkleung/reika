import hljs from 'highlight.js/lib/common';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import openscad from 'highlight.js/lib/languages/openscad';
import powershell from 'highlight.js/lib/languages/powershell';
import type { ReactNode } from 'react';
import {
  rowOfOffset,
  runEndCut,
  tokenizeRuns,
  type EndMode,
  type RunTokens,
  type ScopeTree,
} from '../../display/coderuns.js';
import { shellSegments } from '../../display/shellsegments.js';

// The TUI registers the same ones (`ui/highlight.ts`), so a fence reads the same in both.
hljs.registerLanguage('dockerfile', dockerfile);
hljs.registerLanguage('openscad', openscad);
hljs.registerLanguage('powershell', powershell);

// highlight.js hands back an HTML string. It never reaches the DOM as HTML: this parser accepts
// only the three shapes highlight.js emits (`<span class="hljs-…">`, `</span>`, entity-escaped
// text) and turns anything else into literal text, so a hostile code fence stays text.

export type HljsNode = string | { className: string; children: HljsNode[] };

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#x27;': "'",
  '&#39;': "'",
};

function decodeEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#x27|#39);/g, e => ENTITIES[e]!);
}

// `hljs-keyword`, the scope suffixes highlight.js 11 adds (`hljs-title function_`), and the
// `language-css` wrapper around an embedded language.
const CLASS_WORD = '(?:hljs-[a-z0-9_-]+|language-[a-z0-9_-]+|[a-z0-9_-]*_)';
const OPEN_SPAN = new RegExp(`^<span class="(${CLASS_WORD}(?: ${CLASS_WORD})*)">`);
const CLOSE_SPAN = '</span>';

export function parseHljsHtml(html: string): HljsNode[] {
  const root: HljsNode[] = [];
  const stack: { className: string; children: HljsNode[] }[] = [];
  const children = (): HljsNode[] => stack.at(-1)?.children ?? root;
  const pushText = (text: string): void => {
    if (!text) return;
    const list = children();
    const last = list.at(-1);
    if (typeof last === 'string') list[list.length - 1] = last + text;
    else list.push(text);
  };
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      pushText(decodeEntities(html.slice(i)));
      break;
    }
    pushText(decodeEntities(html.slice(i, lt)));
    const rest = html.slice(lt);
    const open = OPEN_SPAN.exec(rest);
    if (open) {
      const node = { className: open[1]!, children: [] };
      children().push(node);
      stack.push(node);
      i = lt + open[0].length;
    } else if (rest.startsWith(CLOSE_SPAN) && stack.length > 0) {
      stack.pop();
      i = lt + CLOSE_SPAN.length;
    } else {
      // Not a tag highlight.js writes: the `<` is text, and so is what follows it.
      pushText('<');
      i = lt + 1;
    }
  }
  return root;
}

export function toReact(nodes: HljsNode[], key = ''): ReactNode[] {
  return nodes.map((node, i) =>
    typeof node === 'string' ? (
      node
    ) : (
      <span key={`${key}${i}`} className={node.className}>
        {toReact(node.children, `${key}${i}.`)}
      </span>
    ),
  );
}

function knownLanguage(language: string | undefined): string | undefined {
  const lang = language?.split(/\s/)[0]?.toLowerCase();
  return lang && hljs.getLanguage(lang) ? lang : undefined;
}

// The live message re-renders on every animation frame, and only the fence being written has new
// bytes. That fence adds an entry per frame, so a hit moves to the back: evicted by insertion age,
// the finished fences would go first and all be coloured again in one frame. The entry cap must
// stay above the fences one message holds, or each frame evicts what the next one asks for.
const HIGHLIGHT_CACHE_MAX_CHARS = 256_000;
const HIGHLIGHT_CACHE_MAX_ENTRIES = 256;
const highlightCache = new Map<string, HljsNode[]>();
let highlightCacheChars = 0;

function cacheHighlight(key: string, value: HljsNode[]): HljsNode[] {
  highlightCache.set(key, value);
  highlightCacheChars += key.length;
  for (const oldest of highlightCache.keys()) {
    if (
      highlightCacheChars <= HIGHLIGHT_CACHE_MAX_CHARS &&
      highlightCache.size <= HIGHLIGHT_CACHE_MAX_ENTRIES
    )
      break;
    highlightCache.delete(oldest);
    highlightCacheChars -= oldest.length;
  }
  return value;
}

// Plain text for a language highlight.js does not know, as the TUI does.
//
// The tree is read-only downstream (`toReact` maps it, `sliceNodes` builds a new one), so handing
// back the same tree across renders is not observable.
export function highlightNodes(code: string, language: string | undefined): HljsNode[] {
  const lang = knownLanguage(language);
  if (!lang) return [code];
  const key = `${lang}\u0000${code}`;
  const hit = highlightCache.get(key);
  if (hit !== undefined) {
    highlightCache.delete(key);
    highlightCache.set(key, hit);
    return hit;
  }
  try {
    return cacheHighlight(
      key,
      parseHljsHtml(hljs.highlight(code, { language: lang, ignoreIllegals: true }).value),
    );
  } catch {
    return [code];
  }
}

export function highlightCode(code: string, language: string | undefined): ReactNode[] {
  return toReact(highlightNodes(code, language));
}

// The characters [start, end) of highlighted text, keeping the spans around them. A word cut out of
// a highlighted line keeps the line's colours: highlighted alone, a word from the middle of a
// comment has no `//` and comes out uncoloured (#852).
export function sliceNodes(nodes: HljsNode[], start: number, end: number): HljsNode[] {
  const out: HljsNode[] = [];
  let at = 0;
  const walk = (list: HljsNode[], into: HljsNode[]): void => {
    for (const node of list) {
      if (at >= end) return;
      if (typeof node === 'string') {
        const from = Math.max(start - at, 0);
        const to = Math.min(end - at, node.length);
        if (to > from) into.push(node.slice(from, to));
        at += node.length;
        continue;
      }
      const children: HljsNode[] = [];
      walk(node.children, children);
      if (children.length > 0) into.push({ className: node.className, children });
    }
  };
  walk(nodes, out);
  return out;
}

// Consecutive lines of one file highlighted as a single run, one node list per line, so a scope
// opened on one line keeps its spans on the lines after it (#642) — the TUI's `highlightLines`,
// by the same rules (display/coderuns.ts).
export function highlightLineNodes(lines: string[], language: string | undefined): HljsNode[][] {
  const lang = knownLanguage(language);
  if (!lang) return lines.map(line => [line]);
  return tokenizeRuns(
    lines,
    run => tokenizeRunNodes(run, lang),
    line => highlightNodes(line, lang),
  );
}

// A shell command's lines by the TUI's `highlightShellLines` rules (#1280): bash runs, each heredoc
// body in the language it holds (plain when none), and the terminator as a string.
export function highlightShellLineNodes(lines: string[]): HljsNode[][] {
  if (!lines.some(l => l.trim())) return lines.map(line => [line]);
  return shellSegments(lines, knownLanguage).flatMap(segment => {
    if (segment.kind === 'terminator')
      return [[{ className: 'hljs-string', children: [segment.line] }]];
    if (segment.kind === 'bash') return highlightLineNodes(segment.lines, 'bash');
    return highlightLineNodes(segment.lines, segment.language);
  });
}

function tokenizeRunNodes(run: string[], lang: string): RunTokens<HljsNode[]> | null {
  const code = run.join('\n');
  try {
    // Strict, as the TUI's: a refusal is where the run's reading broke (`tokenizeRuns`).
    const result = hljs.highlight(code, { language: lang, ignoreIllegals: false });
    if (result.illegal) return { brokeAt: rowOfOffset(code, result._illegalBy?.index ?? 0) };
    // The default emitter's tree, which keeps each piece of text as highlight.js handed it over;
    // the rows themselves come from the HTML, through the span-only parser, like every fence.
    const root = (result._emitter as unknown as { rootNode: ScopeTree }).rootNode;
    const cut = runEndCut(result._top as unknown as EndMode | undefined, root, code);
    if (cut.brokeAt !== undefined) return { brokeAt: cut.brokeAt };
    return { rows: splitNodeRows(parseHljsHtml(result.value)), unsafeOpenAt: cut.unsafeOpenAt };
  } catch {
    return null;
  }
}

// Nodes split at their line breaks into one list per line, each span that crosses a break
// repeated on every line it covers, so a line renders on its own with every span around it.
// Exported for unit tests.
export function splitNodeRows(nodes: HljsNode[]): HljsNode[][] {
  const rows: HljsNode[][] = [[]];
  const add = (node: HljsNode, row: number): void => {
    if (row > 0) rows.push([]);
    if (typeof node === 'string' ? node : node.children.length > 0) rows.at(-1)!.push(node);
  };
  for (const node of nodes) {
    if (typeof node === 'string') node.split('\n').forEach(add);
    else
      splitNodeRows(node.children).forEach((children, row) =>
        add({ className: node.className, children }, row),
      );
  }
  return rows;
}
