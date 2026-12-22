import type { RenderRow } from './diffrows.js';

// Highlighting a block as one run instead of one line at a time (#642). highlight.js resets its
// grammar state on every call, so a row-by-row caller loses the scope a construct opened on an
// earlier row: the second row of a `/* … */` comment, a template literal or a docstring came out in
// the default colour. Tokenizing the rows together keeps it. Both front ends draw by these rules —
// the TUI paints ANSI (`ui/highlight.ts`), the page builds spans (`web/client/highlight.tsx`) — so
// what decides WHICH rows share a run, and when a run's reading is not to be trusted, lives here.

// What a tokenizer hands back for one run: a painted value per row, plus where a scope that was
// still open when the text ran out began (the row index within the run), when that scope may not
// carry. Or, when the grammar refused the run's reading, the row it broke on. See `tokenizeRuns`.
export type RunTokens<R> = { rows: R[]; unsafeOpenAt?: number } | { brokeAt: number };

// Tokenizer calls per block before the rest falls back to row-by-row, so a block of prose full of
// apostrophes cannot make the restarts quadratic in its size.
const MAX_ATTEMPTS = 24;

// Tokenize `lines` as one run, cut short where the run's reading is not to be trusted.
//
// The run's start state is a guess: a hunk begins at whatever line its context reaches, which may
// be inside a string. There the string's CLOSING quote reads as an opening one, and what follows
// is painted as a string; a heredoc body with an apostrophe in it (`it's`) does the same in bash.
// Row by row, the damage stopped at the line; in a run it spreads. Two signatures, both read off
// the grammar rather than guessed per language:
//   - the grammar refuses the reading (`brokeAt`): a `'…'` string that reaches a line break, which
//     JavaScript and most C-family grammars declare illegal — and which is how a stray apostrophe
//     in prose pairs with the next one three rows down. The rows above the break are tokenized
//     again on their own, the broken row is painted as a single line, and the run starts over
//     below it. Replayed over saved diffs, a refusal is otherwise rare (about 1 run in 120), and 72
//     of the 78 seen were this one.
//   - a scope still open when the text runs out (`unsafeOpenAt`): the run keeps its reading up to
//     and including the row that opened it, whose own paint stops at its line end, and starts over
//     on the row after. What is lost is the carry of a string that really does run past the end of
//     the hunk, which row-by-row highlighting never had either. A comment is exempt (the tokenizers
//     do not report one): `*/` cannot be read as an opener, so a comment open at the end really is.
export function tokenizeRuns<R>(
  lines: string[],
  tokenize: (run: string[]) => RunTokens<R> | null,
  single: (line: string) => R,
): R[] {
  const out: R[] = [];
  let start = 0;
  // Below `lines.length` only while the rows above a broken one are being tokenized on their own;
  // the broken row itself is `stop`, painted as a single line once `start` reaches it.
  let stop = lines.length;
  for (let attempts = 0; start < lines.length; attempts++) {
    if (attempts >= MAX_ATTEMPTS) {
      for (const line of lines.slice(start)) out.push(single(line));
      break;
    }
    const run = lines.slice(start, stop);
    const tokens = tokenize(run);
    if (tokens && 'brokeAt' in tokens) {
      const broken = start + Math.min(Math.max(0, tokens.brokeAt), run.length - 1);
      if (broken > start) {
        stop = broken;
        continue;
      }
      out.push(single(lines[start]));
      start++;
      stop = lines.length;
      continue;
    }
    if (!tokens || tokens.rows.length !== run.length) {
      for (const line of run) out.push(single(line));
      start = stop;
    } else {
      const open = tokens.unsafeOpenAt;
      const keep = open === undefined || open >= run.length - 1 ? run.length : open + 1;
      out.push(...tokens.rows.slice(0, keep));
      start += keep;
    }
    if (start === stop && stop < lines.length) {
      out.push(single(lines[stop]));
      start = stop + 1;
      stop = lines.length;
    }
  }
  return out;
}

// The scope tree highlight.js' emitter builds — `{ scope, children }` with the text as strings — in
// both front ends: the TUI's own `ScopeEmitter` and the default emitter the page reads.
export type ScopeTree = { scope?: string; children: (ScopeTree | string)[] };
// The mode highlight.js stopped in (its private `_top`), with its parents up to the language.
export type EndMode = { scope?: unknown; subLanguage?: unknown; parent?: EndMode };

// Where a run's reading stops being trustworthy, read off how the text ended: the tokenizer's half
// of `tokenizeRuns`.
//   - Ended inside an embedded language (JSX's `xml`) that never closed: highlight.js hands such a
//     mode's text to the embedded grammar only when the mode ends, so everything from the opening
//     tag down came out unpainted, where a line on its own colours its tags. Its text is the last
//     thing the emitter was given, in one piece, which is how its first row is found; that row is
//     reported as broken, so it is painted on its own and the run starts over below it.
//   - A scope still open (`unsafeOpenAt`): each mode up the chain that opened a scope is one,
//     outermost first, and with nothing after them each is the last node at its depth. A comment,
//     and anything inside one, is exempt.
export function runEndCut(
  top: EndMode | undefined,
  root: ScopeTree,
  code: string,
): { unsafeOpenAt?: number; brokeAt?: number } {
  const modes: EndMode[] = [];
  for (let mode = top; mode?.parent; mode = mode.parent) modes.unshift(mode);
  const embed = modes.findIndex(mode => mode.subLanguage);
  if (embed !== -1 && embed < modes.length - 1) {
    const tail = lastText(root);
    if (tail) return { brokeAt: rowOfOffset(code, code.length - tail.length) };
  }
  let node = root;
  for (const mode of modes) {
    if (typeof mode.scope !== 'string') continue;
    const last = node.children.at(-1);
    if (last === undefined || typeof last === 'string') return {};
    if (mode.scope.startsWith('comment')) return {};
    if (!mode.scope.startsWith('language:')) {
      return { unsafeOpenAt: rowOfOffset(code, code.length - treeText(last).length) };
    }
    node = last;
  }
  return {};
}

function lastText(node: ScopeTree): string {
  const last = node.children.at(-1);
  if (last === undefined) return '';
  return typeof last === 'string' ? last : lastText(last);
}

function treeText(node: ScopeTree | string): string {
  return typeof node === 'string' ? node : node.children.map(treeText).join('');
}

// The row a character offset falls on.
export function rowOfOffset(code: string, offset: number): number {
  let row = 0;
  for (let i = code.indexOf('\n'); i !== -1 && i < offset; i = code.indexOf('\n', i + 1)) row++;
  return row;
}

// The rows of a diff hunk split into the two versions of the file they show, as indices into
// `rows`. The old version is the context and removed rows in display order, the new version the
// context and added rows. A context row is in both: above the first change the two agree on it,
// below one they may not (the added side opened a comment the removed side did not), and the new
// version is the reading shown. Removed and added rows never share a run, or a comment left open on
// one side would carry into the other; and context is never a run of its own, since a `/*` opened
// on a context row really does continue into the changed rows below it, on both sides.
export function diffVersionRuns(rows: RenderRow[]): { old: number[]; new: number[] } {
  const old: number[] = [];
  const next: number[] = [];
  rows.forEach((row, i) => {
    if (row.kind === 'context' || row.side === 'removed') old.push(i);
    if (row.kind === 'context' || row.side === 'added') next.push(i);
  });
  return { old, new: next };
}

// One painted value per row of a hunk, each taken from its own version's run: a removed row from
// the old run, an added or context row from the new one.
export function highlightDiffRows<R>(
  rows: RenderRow[],
  highlightLines: (lines: string[]) => R[],
): R[] {
  const { old, new: next } = diffVersionRuns(rows);
  const out: R[] = Array.from({ length: rows.length });
  // With nothing removed, every row the old run would paint is a context row the new run paints.
  if (old.some(i => rows[i].kind !== 'context')) {
    const oldPainted = highlightLines(old.map(i => rows[i].text));
    old.forEach((rowIndex, j) => {
      if (rows[rowIndex].kind !== 'context') out[rowIndex] = oldPainted[j];
    });
  }
  const newPainted = highlightLines(next.map(i => rows[i].text));
  next.forEach((rowIndex, j) => {
    out[rowIndex] = newPainted[j];
  });
  return out;
}
