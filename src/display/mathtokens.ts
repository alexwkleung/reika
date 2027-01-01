import { Lexer, Marked, type Token, type Tokens } from 'marked';
import { breakLinesAt } from './htmltags.js';
import { parseMath, type MathNode } from './math.js';

// Finds the math in markdown, as marked tokens, so code spans and fences are never searched:
// `\(…\)`, `\[…\]`, `$$…$$` and `$…$`, the last by stricter rules (isDollarMath), since a single
// `$` is more often a price or a shell variable. The others also have ordinary uses (`\[x\]` escapes
// a bracket, `$$` is a shell's pid), so what sits between them must look like math too, or the text
// is left to marked as before.
// A ```math fence is math as well; ```latex and ```tex are source someone asked for, and stay code.

// `tree` is null for math outside the subset (math.ts), which is drawn as its source.
export type MathToken = { type: 'math'; raw: string; display: boolean; tree: MathNode | null };

type Found = { raw: string; body: string; display: boolean };

const DELIMITERS = [
  { open: '\\(', close: '\\)', display: false },
  { open: '\\[', close: '\\]', display: true },
  { open: '$$', close: '$$', display: true },
  { open: '$', close: '$', display: false },
];

// The math `text` starts with, or null. `before` is the text just ahead of it.
export function mathAt(text: string, before = ''): Found | null {
  const opened = openerAt(text, before);
  if (!opened) return null;
  const end = closerIndex(text, opened);
  if (end === -1 || (opened.open === '$$' && /[\w$]/.test(text[end + 2] ?? ''))) return null;
  const body = text.slice(opened.open.length, end);
  const isMath =
    opened.open === '$'
      ? isDollarMath(body, text[end + 1] ?? '')
      : looksLikeMath(body, opened.open);
  if (!isMath) return null;
  return { raw: text.slice(0, end + opened.close.length), body, display: opened.display };
}

function openerAt(text: string, before: string) {
  const opened = DELIMITERS.find(d => text.startsWith(d.open));
  if (!opened) return null;
  // `/tmp/$$` and `a_$$` name a file by the shell's pid.
  if (opened.open === '$$') return text[2] === '$' || /[\w$/.-]$/.test(before) ? null : opened;
  // `US$5`, `a/$b`, `\$5`; and `$ `, `$_GET`, `${name}` open nothing.
  if (opened.open === '$') {
    return /[\w$/.\\-]$/.test(before) || /^\$[\s_{]/.test(text) ? null : opened;
  }
  // `foo\(x\)` is an escaped call, not a formula against a word.
  return /[A-Za-z0-9_]$/.test(before) ? null : opened;
}

// -1 when it is not closed, or a blank line (which ends math in TeX too) comes first.
function closerIndex(text: string, { open, close }: { open: string; close: string }): number {
  for (let i = open.length; i < text.length; i++) {
    if (text.startsWith(close, i)) return i;
    // A lone `$` pairs with one on its own line only.
    if (open === '$' && text[i] === '\n') return -1;
    if (text[i] === '\\') i++;
    else if (text[i] === '$') return -1;
    else if (text[i] === '\n' && /^\n[ \t]*\n/.test(text.slice(i, i + 80))) return -1;
  }
  return -1;
}

function looksLikeMath(body: string, open: string): boolean {
  if (!/[\p{L}\p{N}]/u.test(body)) return false;
  // A snake_case name is not a subscript.
  const rest = body.replace(/(?<![\\A-Za-z])[A-Za-z]{2,}(?:_[A-Za-z0-9]{2,})+/g, 'name');
  if (/\\[a-zA-Z]|=|[\^_]\s*\S/.test(rest)) return true;
  // `\[1\]` and `\[x\]` are a citation and a task box.
  if (open === '\\[') return /[+<>]/.test(rest);
  return !/[A-Za-z]{2,}/.test(rest);
}

// A command, or a power. One letter is a regex class (`\d`), and a bare `^` its anchor.
const DOLLAR_EVIDENCE = /\\[a-zA-Z]{2,}|[\w)}\]|']\s*\^\s*\S/;

// Closed the way math is and prices and variables are not (`$5 and $10`, `$HOME:$PATH`), and holding
// something only math has. A missed formula still reads as its source; a wrong match eats two
// dollar signs, so what is unclear stays text.
function isDollarMath(body: string, after: string): boolean {
  if (!body || /\s$/.test(body) || /[\w$({]/.test(after) || body.includes('`')) return false;
  if (/^\d+(?:\.\d+)?$/.test(body)) return true;
  // Between the ends of two regexes: `$/ or /^\d+$`.
  if (/^[/;:,.)]/.test(body)) return false;
  if (DOLLAR_EVIDENCE.test(body)) return true;
  if (!/\p{L}/u.test(body)) return false;
  // `$5k-10k$` is a price written oddly; `$2x + 1$` is not.
  if (/^\d/.test(body) && !/[^\W\dkKmMbB_]/.test(body)) return false;
  // `$dx = dy$`, but not `$if$` or `$HOME$`.
  return !hasWord(body) || (/[=+<>]/.test(body) && !/[A-Za-z]{3,}|[A-Z]{2,}/.test(body));
}

function hasWord(body: string): boolean {
  return /[A-Za-z]{2,}/.test(body.replace(/\\[a-zA-Z]+/g, ' '));
}

function token(found: Found): MathToken {
  return { type: 'math', raw: found.raw, display: found.display, tree: parseMath(found.body) };
}

const BLOCK_OPENER = /(?:^|\n)( {0,3})(?=\\\[|\$\$)/g;

function blockMathAt(src: string): MathToken | null {
  const indent = /^ {0,3}/.exec(src)![0];
  const found = mathAt(src.slice(indent.length));
  if (!found?.display) return null;
  const rest = /^[ \t]*(?:\n|$)/.exec(src.slice(indent.length + found.raw.length));
  return rest && { ...token(found), raw: indent + found.raw + rest[0] };
}

const MATH_FENCE = /^ {0,3}(`{3,}|~{3,})math[ \t]*\n([\s\S]*?)\n {0,3}\1[`~]*[ \t]*(?:\n|$)/;

// One that does not parse is left to marked, which draws it as the code block it also is.
function mathFenceAt(src: string): MathToken | null {
  const fence = MATH_FENCE.exec(src);
  const tree = fence && parseMath(fence[2]!);
  return tree ? { type: 'math', raw: fence[0], display: true, tree } : null;
}

const marked = new Marked({
  extensions: [
    {
      name: 'breakLines',
      level: 'block',
      tokenizer(src) {
        const raw = breakLinesAt(src);
        return raw ? { type: 'space', raw } : undefined;
      },
    },
    {
      name: 'math',
      level: 'block',
      start(src) {
        for (const m of src.matchAll(BLOCK_OPENER)) {
          const at = m.index + m[0].length - m[1]!.length;
          if (blockMathAt(src.slice(at))) return at;
        }
        return undefined;
      },
      tokenizer: src =>
        ((blockMathAt(src) ?? mathFenceAt(src)) as Tokens.Generic | null) ?? undefined,
    },
    {
      name: 'math',
      level: 'inline',
      start: src => /\\[([]|\$/.exec(src)?.index,
      tokenizer(src, tokens) {
        const found = mathAt(src, tokens.at(-1)?.raw);
        return found ? (token(found) as Tokens.Generic) : undefined;
      },
    },
  ],
});

export function lexMarkdown(text: string): Token[] {
  return marked.lexer(text);
}

export function lexInlineMarkdown(text: string): Token[] {
  return Lexer.lexInline(text, marked.defaults);
}

// Longest formula held back while it streams, so an opener that turns out to be prose cannot hide
// the reply.
const MAX_HELD_INLINE = 200;
const MAX_HELD_DISPLAY = 800;
// `$5` is a price until something in it says otherwise.
const MAX_HELD_AMOUNT = 12;

// Where math still arriving at the end of `text` opens, or -1. Its source would otherwise show and
// then be replaced by the formula. `from` is the start of the paragraph `text` ends in.
export function arrivingMathIndex(text: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '`') {
      const run = /^`+/.exec(text.slice(i, i + 80))![0];
      const close = text.indexOf(run, i + run.length);
      if (close === -1) return -1;
      i = close + run.length;
    } else if (ch === '\\' || ch === '$') {
      const rest = text.slice(i);
      const before = text.slice(Math.max(from, i - 1), i);
      const found = mathAt(rest, before);
      if (found) {
        i += found.raw.length;
        continue;
      }
      // Half of a `$$`, perhaps.
      if (rest === '$' && !/[\w$]/.test(before)) return i;
      const opened = openerAt(rest, before);
      if (opened && closerIndex(rest, opened) === -1 && mayBecomeMath(rest, opened)) return i;
      i += opened?.open.length ?? (ch === '\\' ? 2 : 1);
    } else {
      i++;
    }
  }
  return -1;
}

// The same for a ```math fence that has not closed.
export function arrivingMathFenceIndex(text: string): number {
  const opener = [...text.matchAll(/^ {0,3}(?:`{3,}|~{3,})math[ \t]*$/gm)].at(-1);
  if (!opener || text.length - opener.index > MAX_HELD_DISPLAY) return -1;
  // Its closing line is only whole at the newline: until then the live text drops that line.
  const closed = MATH_FENCE.exec(text.slice(opener.index))?.[0].endsWith('\n');
  return closed ? -1 : opener.index;
}

function mayBecomeMath(rest: string, opened: { open: string; display: boolean }): boolean {
  if (rest.length > (opened.display ? MAX_HELD_DISPLAY : MAX_HELD_INLINE)) return false;
  const body = rest.slice(opened.open.length);
  if (opened.open === '$') {
    if (/[\n`]/.test(body)) return false;
    if (/\\[a-zA-Z]*|\^/.test(body)) return true;
    return !hasWord(body) && !(/^\d/.test(body) && body.length > MAX_HELD_AMOUNT);
  }
  if (/(?<!\\)\$(?!$)/.test(body) || /\n[ \t]*\n/.test(body)) return false;
  // A word or two in with no sign of math: prose after an escaped bracket or a pid.
  return !/[A-Za-z]{2,}[\s.,;:!?]/.test(body) || looksLikeMath(body, opened.open);
}
