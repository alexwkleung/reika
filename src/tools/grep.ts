import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import type { Ignore } from 'ignore';
import picomatch from 'picomatch';
import type { Tool } from '../types.js';
import { missingArgsResult } from './_args.js';
import { resolveUserPath } from './_paths.js';
import { isFilteredTarget, shouldSkipDir } from './_walk.js';
import { skippedDirsNote } from './glob.js';
import { buildCappedFooter, buildSpillFooter, spillEnabled, spillResult } from './_spill.js';
import { recordCapped } from './_spillstats.js';

const MAX_MATCHES = 100;
// Ceiling on matches collected when spilling (REIKA_SPILL). Without it the walk stops dead at
// MAX_MATCHES, so there is no "rest" to save and the count in the summary is a floor, not a total.
// The extra scanning is the real cost, and it is asymmetric: glob's spill is free (the crawl
// already holds every path) while this one is paid on EVERY search broad enough to blow past the
// inline page, whether or not the model ever opens the artifact — which eval runs put at roughly
// one time in three when a shell is available to reformulate instead. 3x the page for 3x the scan
// is the trade that survives that hit rate; 10x was not.
const SPILL_MAX_MATCHES = 300;
const MAX_FILE_BYTES = 1_000_000;
const LINE_TRUNC = 300;
const CONTEXT = 2; // lines of surrounding context emitted above/below each match
// How much of a long line is shown before the match when the match sits past LINE_TRUNC.
const MATCH_LEAD = 100;
const OVERSIZE_LISTED = 3;
const NULL_BYTE_RE = /\x00/;
const LINE_SPLIT_RE = /\r?\n/;

type GrepState = {
  count: number;
  out: string[];
  scanned: number;
  excluded: number;
  limit: number;
  // Files the search never read, for the note a zero carries: a hit in a 1.2MB generated file is
  // otherwise indistinguishable from no hit at all.
  oversize: string[];
  skippedDirs: Set<string>;
  // Directories and files that could not be read (permission denied, vanished, I/O error). One
  // unreadable entry is skipped and named, never allowed to abort the whole search: a directory
  // the model has no permission on would otherwise turn every hit in the tree into a Tool error.
  unreadableDirs: string[];
  unreadableFiles: number;
  // Where the inline page ends in `out`, and how many matches it holds — set once the emitted
  // count first crosses MAX_MATCHES, at a range boundary so a match's context block is never
  // cut in half. Undefined means everything collected fits inline.
  inlineEnd?: number;
  inlineCount?: number;
};

export const grepTool: Tool = {
  name: 'grep',
  description:
    'Search file contents with a JavaScript regex. Returns up to 100 matches, each with a few ' +
    'lines of surrounding context so you can read the body without a follow-up call (match lines ' +
    'are prefixed `path:line:`, context lines `path:line-`). Matches one line at a time; prefix ' +
    '(?i) to ignore case. Refine pattern or scope if truncated.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regex pattern (JavaScript syntax).' },
      path: { type: 'string', description: 'Directory or file to search. Default cwd.' },
      include: {
        type: 'string',
        description: 'Optional filename filter, e.g. "*.ts", "*.{ts,tsx}" or "src/**/*.ts".',
      },
    },
    required: ['pattern'],
  },
  async run(args, ctx) {
    const missing = missingArgsResult('Grep', args, ['pattern']);
    if (missing) return missing;
    // A turn already aborted before dispatch starts nothing, like bash's `(not run)` answer.
    if (ctx.signal?.aborted) {
      return { summary: `Grep aborted: /${String(args.pattern)}/ (not run)` };
    }
    const { pattern, note, re, preRe } = compilePattern(String(args.pattern));
    const startPath = String(args.path ?? '.');
    const include = args.include ? String(args.include) : undefined;
    let suffix: IncludeMatcher | undefined;
    if (include) {
      try {
        suffix = includeMatcher(include);
      } catch (e) {
        return {
          summary: `Grep failed: invalid include "${include}" (${(e as Error).message})`,
        };
      }
    }
    const start = resolveUserPath(ctx.cwd, startPath);
    const st = await stat(start).catch(() => null);
    if (!st) return { summary: `Grep failed: path not found: ${startPath}` };
    // Same explicit-target rule as `list`: a grep aimed straight at an ignored path (build output,
    // a sibling repo) should search it instead of reporting a silent 0 matches. See _walk.ts.
    const ig = isFilteredTarget(ctx.cwd, start, ctx.ignore) ? undefined : ctx.ignore;
    const spilling = spillEnabled();
    const state: GrepState = {
      count: 0,
      out: [],
      scanned: 0,
      excluded: 0,
      limit: spilling ? SPILL_MAX_MATCHES : MAX_MATCHES,
      oversize: [],
      skippedDirs: new Set(),
      unreadableDirs: [],
      unreadableFiles: 0,
    };
    await walk(start, ctx.cwd, ig, suffix, re, preRe, state, ctx.signal);
    // Ctrl-c during a walk stops at the next directory/file check; hand back what was found rather
    // than discarding it or pretending the search finished.
    if (ctx.signal?.aborted) {
      const n = state.count;
      return {
        summary: `Grep aborted after ${n} ${n === 1 ? 'match' : 'matches'} for /${pattern}/${note}${unreadableNote(state)}`,
        ...(state.out.length > 0 ? { payload: state.out.join('\n') } : {}),
      };
    }
    if (state.count === 0 && st.isFile() && state.oversize.length > 0) {
      return { summary: `Grep skipped ${startPath}: over ${MAX_FILE_BYTES / 1_000_000}MB` };
    }
    if (state.count === 0 && suffix && state.scanned === 0 && state.excluded > 0) {
      return {
        summary:
          `Found 0 matches — include "${include}" matched none of the ` +
          `${state.excluded} file(s) under ${startPath}${skippedDirsNote(state.skippedDirs)}${unreadableNote(state)}`,
      };
    }
    const atCeiling = state.count >= state.limit;
    // Nothing was held back (or spilling is off): the ordinary result, byte-identical to the
    // pre-spill behavior so the flag is a clean A/B.
    if (!spilling || state.inlineEnd === undefined) {
      const why = state.count === 0 ? zeroNote(pattern, state) : unreadableNote(state);
      return {
        summary: `Found ${state.count}${atCeiling ? '+' : ''} matches for /${pattern}/${note}${why}`,
        payload: state.out.join('\n'),
      };
    }
    const shown = state.inlineCount ?? MAX_MATCHES;
    const total = `${state.count}${atCeiling ? '+' : ''}`;
    const ref = await spillResult('grep', state.out.join('\n'));
    // Recorded after the write, not before it: `spilled` has to say whether an artifact actually
    // landed, and a spill that fails (no writable tmpdir, disk full) is exactly the case the
    // stats exist to surface.
    recordCapped({ tool: 'grep', total: state.count, shown, spilled: !!ref });
    const footer = ref
      ? buildSpillFooter({ shown, total, unit: 'matches', ref })
      : buildCappedFooter({ shown, total, unit: 'matches' });
    return {
      summary: `Found ${total} matches for /${pattern}/${note} — showing ${shown}${unreadableNote(state)}`,
      payload: state.out.slice(0, state.inlineEnd).join('\n') + footer,
    };
  },
};

async function walk(
  path: string,
  cwd: string,
  ig: Ignore | undefined,
  suffix: IncludeMatcher | undefined,
  re: RegExp,
  preRe: RegExp,
  state: GrepState,
  signal?: AbortSignal,
): Promise<void> {
  if (state.count >= state.limit || signal?.aborted) return;
  const st = await stat(path).catch(() => null);
  if (!st) return;
  if (st.isFile()) {
    await scanFile(path, cwd, ig, suffix, re, preRe, state, signal);
    return;
  }
  if (!st.isDirectory()) return;
  // A directory we cannot read is named and stepped over, not an abort: one unreadable subdir
  // (or a mount that went away mid-walk) used to fail the whole tool call and throw away every
  // match the walk had already collected elsewhere.
  const entries = await readdir(path, { withFileTypes: true }).catch(() => {
    state.unreadableDirs.push(shownDir(cwd, path));
    return null;
  });
  if (!entries) return;
  for (const entry of entries) {
    if (state.count >= state.limit || signal?.aborted) return;
    if (entry.isDirectory()) {
      if (shouldSkipDir(entry.name)) {
        state.skippedDirs.add(entry.name);
        continue;
      }
      const subPath = join(path, entry.name);
      const relSub = relative(cwd, subPath);
      if (ig && relSub.length > 0 && ig.ignores(relSub + '/')) continue;
      await walk(subPath, cwd, ig, suffix, re, preRe, state, signal);
    } else if (entry.isFile()) {
      await scanFile(join(path, entry.name), cwd, ig, suffix, re, preRe, state, signal);
    }
  }
}

async function scanFile(
  filePath: string,
  cwd: string,
  ig: Ignore | undefined,
  suffix: IncludeMatcher | undefined,
  re: RegExp,
  preRe: RegExp,
  state: GrepState,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  const relFile = relative(cwd, filePath);
  if (suffix && !suffix(relFile)) {
    state.excluded++;
    return;
  }
  if (ig && ig.ignores(relFile)) return;
  state.scanned++;
  const st = await stat(filePath).catch(() => null);
  if (!st) return;
  if (st.size > MAX_FILE_BYTES) {
    state.oversize.push(relFile);
    return;
  }
  const text = await readFile(filePath, 'utf8').catch(() => null);
  if (text === null) {
    state.unreadableFiles++;
    return;
  }
  if (NULL_BYTE_RE.test(text)) return;
  // Most files in a search hold no hit at all; one whole-text test is ~6x cheaper than splitting
  // into lines and testing each. It must be a superset of the per-line test: the `m` flag makes
  // ^/$ see line boundaries (without it `^import` would only ever match line 1). It can still
  // pass on a cross-line match (`\s` spans '\n') that no single line has — the per-line loop
  // below stays the arbiter.
  if (!preRe.test(text)) return;
  // CRLF files: split on the pair, or every line keeps a trailing \r and `foo$` never matches.
  const lines = text.split(LINE_SPLIT_RE);

  // Collect matching line indices, respecting the global match cap.
  const hits: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (signal?.aborted) return;
    if (state.count + hits.length >= state.limit) break;
    if (re.test(lines[i])) hits.push(i);
  }
  if (hits.length === 0) return;

  // Merge each match's ±CONTEXT window into non-overlapping ranges so adjacent
  // matches share one block instead of repeating lines.
  const ranges: Array<[number, number]> = [];
  for (const idx of hits) {
    const lo = Math.max(0, idx - CONTEXT);
    const hi = Math.min(lines.length - 1, idx + CONTEXT);
    const last = ranges[ranges.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else ranges.push([lo, hi]);
  }

  const hitSet = new Set(hits);
  for (let r = 0; r < ranges.length; r++) {
    // Mark the inline cut before emitting the range that would overflow it, so the page ends on a
    // whole context block. Only consumed when spilling; harmless bookkeeping otherwise.
    if (state.inlineEnd === undefined && state.count >= MAX_MATCHES) {
      state.inlineEnd = state.out.length;
      state.inlineCount = state.count;
    }
    if (state.out.length > 0) state.out.push('--');
    const [lo, hi] = ranges[r];
    for (let i = lo; i <= hi; i++) {
      const isHit = hitSet.has(i);
      const line = isHit ? truncateAroundMatch(lines[i], re) : truncateHead(lines[i]);
      state.out.push(`${relFile}:${i + 1}${isHit ? ':' : '-'} ${line}`);
      if (isHit) state.count++;
    }
  }
  // The per-range check above only looks at the START of a range, so a block that itself crosses
  // MAX_MATCHES and ends the file or the search never sets the cut. Close the page here instead:
  // an over-cap result still spills to a file, so the payload chop at serialization has a real
  // artifact to point at rather than truncating an unsaved page.
  // Strictly over: at exactly the cap everything was shown, and a later range still sets the cut.
  if (state.inlineEnd === undefined && state.count > MAX_MATCHES) {
    state.inlineEnd = state.out.length;
    state.inlineCount = state.count;
  }
}

// POSIX bracket classes → the JS class fragment that means the same thing.
const POSIX_CLASSES: Record<string, string> = {
  alnum: 'a-zA-Z0-9',
  alpha: 'a-zA-Z',
  blank: ' \\t',
  cntrl: '\\x00-\\x1f\\x7f',
  digit: '0-9',
  graph: '\\x21-\\x7e',
  lower: 'a-z',
  print: '\\x20-\\x7e',
  punct: '!-\\/:-@\\[-`{-~',
  space: '\\s',
  upper: 'A-Z',
  word: '\\w',
  xdigit: '0-9A-Fa-f',
};

// Models trained on shell grep send its dialect: `\<word\>` and `[[:space:]]`. Both COMPILE as
// JavaScript — `\<` is an identity escape for a literal '<', `[[:space:]]` is the class
// `[[:space]` followed by a literal ']' — and then match nothing, which reads to a small model
// as "the symbol doesn't exist" (the silent-zero failure, see PR #102). Rewrite the two forms
// that have no plausible JS meaning and say so in the summary, so the model learns the dialect
// instead of guessing at it. Anything else is left alone. Exported for tests.
export function normalizePattern(raw: string): { pattern: string; note: string } {
  let out = '';
  let inClass = false;
  const rewrites = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\') {
      const next = raw[i + 1];
      if (!inClass && (next === '<' || next === '>')) {
        out += '\\b';
        rewrites.add('\\< \\> → \\b');
        i++;
        continue;
      }
      out += c + (next ?? '');
      i++;
      continue;
    }
    if (inClass && c === '[' && raw[i + 1] === ':') {
      const end = raw.indexOf(':]', i + 2);
      const name = end > 0 ? raw.slice(i + 2, end) : '';
      const cls = POSIX_CLASSES[name];
      if (cls) {
        out += cls;
        rewrites.add(`[:${name}:] → ${cls}`);
        i = end + 1;
        continue;
      }
    }
    if (c === '[' && !inClass) inClass = true;
    else if (c === ']' && inClass) inClass = false;
    out += c;
  }
  const note = rewrites.size ? ` (rewrote POSIX ${[...rewrites].join(', ')})` : '';
  return { pattern: out, note };
}

type IncludeMatcher = (relPath: string) => boolean;

// Models send glob-style filters ("*.css", "**/*.css"), lists ("*.ts,*.tsx"), braces
// ("*.{ts,tsx}"), bare extensions (".ts", "ts"), names ("Dockerfile") and paths ("src/**/*.ts").
// A list read as one filter kept only its last entry, so "*.ts,*.tsx" searched .tsx alone and
// answered a silent 0. An entry without a slash is matched against the file name, one with a
// slash against the cwd-relative path. Exported for tests.
export function includeMatcher(include: string): IncludeMatcher | undefined {
  const tests: IncludeMatcher[] = [];
  for (const part of splitTopLevel(include.trim())) {
    if (part === '*' || part === '**' || part === '**/*') return undefined;
    if (!picomatch.scan(part).isGlob) {
      tests.push(literalInclude(part));
      continue;
    }
    const isMatch = picomatch(part.replace(/^\.\//, ''), { dot: true });
    tests.push(part.includes('/') ? p => isMatch(p) : p => isMatch(basename(p)));
  }
  return tests.length > 0 ? p => tests.some(t => t(p)) : undefined;
}

// ".ts" and "ts" are extensions; "Dockerfile" and "index.ts" are names; "src/a.ts" is a path.
function literalInclude(part: string): IncludeMatcher {
  if (part.startsWith('.')) return p => p.endsWith(part);
  if (part.includes('/')) {
    const path = part.replace(/^\.\//, '');
    return p => p === path || p.endsWith(`/${path}`);
  }
  if (part.includes('.')) return p => basename(p) === part;
  return p => basename(p) === part || p.endsWith(`.${part}`);
}

// Split on commas and whitespace outside braces; inside a brace, drop the spaces ("{ts, tsx}").
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of text) {
    if (c === '{') depth++;
    else if (c === '}') depth = Math.max(0, depth - 1);
    const space = /\s/.test(c);
    if (depth === 0 && (c === ',' || space)) {
      if (cur) parts.push(cur);
      cur = '';
      continue;
    }
    if (!space) cur += c;
  }
  if (cur) parts.push(cur);
  return parts;
}

type Compiled = { pattern: string; note: string; re: RegExp; preRe: RegExp };

// A pattern sent in another tool's dialect is read in that dialect and the summary says so:
// `(?i)` (PCRE's case flag, an invalid group in JS) becomes the i flag, and a pattern that does
// not compile — usually literal code like `useThing(` — is searched as literal text rather than
// costing a round on the error. Exported for tests.
const LEADING_FLAGS_RE = /^\(\?([ims]+)\)/;
// `\p{…}`/`\P{…}` need the `u` flag. Without it they compile as the literal text `p{…}`
// (`new RegExp('\\p{L}').test('p{L}')` is true), so a model asking for Unicode letters got a
// silent wrong answer. Adding `u` makes them work; a pattern that then fails to compile falls to
// the literal branch with its note instead of matching the wrong thing quietly.
// The lookbehind and pairs skip an escaped backslash: `\\p{L}` is a search for the text `\p{L}`.
const UNICODE_PROPERTY_RE = /(?<!\\)(?:\\\\)*\\[pP]\{/;

export function compilePattern(raw: string): Compiled {
  let source = raw;
  let flags = '';
  let caseNote = '';
  let flagNote = '';
  const lead = LEADING_FLAGS_RE.exec(source);
  if (lead) {
    source = source.slice(lead[0].length);
    // A repeated flag throws in RegExp, and `m` is both a no-op on single lines and added to preRe.
    flags = [...new Set(lead[1].replaceAll('m', ''))].join('');
    if (flags.includes('i')) caseNote = ' (case-insensitive)';
    if (lead[1] !== 'i') flagNote = ` (read (?${lead[1]}) as flags)`;
  }
  const { pattern, note } = normalizePattern(source);
  if (UNICODE_PROPERTY_RE.test(pattern) && !flags.includes('u')) flags += 'u';
  try {
    return {
      pattern,
      note: note + caseNote + flagNote,
      re: new RegExp(pattern, flags),
      preRe: new RegExp(pattern, flags + 'm'),
    };
  } catch (e) {
    const reason = (e as Error).message.replace(/^Invalid regular expression: \/.*\/[a-z]*: /, '');
    const literal = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return {
      pattern: source,
      note: `${caseNote}${flagNote} (not a valid regex: ${reason}; searched as literal text)`,
      re: new RegExp(literal, flags),
      preRe: new RegExp(literal, flags + 'm'),
    };
  }
}

// Path as the summary names it: cwd-relative when inside cwd, absolute otherwise (same spelling
// the payload uses, so the model can paste it back into read/list).
function shownDir(cwd: string, dir: string): string {
  const rel = relative(cwd, dir);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : dir;
}

const UNREADABLE_LISTED = 3;

function unreadableNote(state: GrepState): string {
  const parts: string[] = [];
  if (state.unreadableDirs.length > 0) {
    const n = state.unreadableDirs.length;
    const listed = state.unreadableDirs.slice(0, UNREADABLE_LISTED).join(', ');
    const extra = n - UNREADABLE_LISTED;
    const more = extra > 0 ? `, +${extra} more` : '';
    parts.push(`could not read ${n} director${n === 1 ? 'y' : 'ies'}: ${listed}${more}`);
  }
  if (state.unreadableFiles > 0) {
    const n = state.unreadableFiles;
    parts.push(`could not read ${n} file${n === 1 ? '' : 's'}`);
  }
  return parts.length > 0 ? ` — ${parts.join('; ')}` : '';
}

// Why a search came back empty, when the harness knows something the model does not: a pattern
// that can only match across lines, files it never read, directories it never entered.
function zeroNote(pattern: string, state: GrepState): string {
  const notes: string[] = [];
  if (pattern.includes('\\n') || pattern.includes('\n')) {
    notes.push(
      ' — matching is per line, so a pattern containing \\n never matches; search for one line of it',
    );
  }
  if (state.oversize.length > 0) {
    const listed = state.oversize.slice(0, OVERSIZE_LISTED).join(', ');
    const extra = state.oversize.length - OVERSIZE_LISTED;
    const more = extra > 0 ? `, +${extra} more` : '';
    notes.push(` — skipped files over ${MAX_FILE_BYTES / 1_000_000}MB: ${listed}${more}`);
  }
  notes.push(skippedDirsNote(state.skippedDirs));
  notes.push(unreadableNote(state));
  return notes.join('');
}

function truncateHead(line: string): string {
  return line.length > LINE_TRUNC ? line.slice(0, LINE_TRUNC) + '…' : line;
}

// A hit past column LINE_TRUNC (minified code, a long JSON line) would be cut off by a head
// truncation, so the shown slice starts a little before the match instead.
function truncateAroundMatch(line: string, re: RegExp): string {
  if (line.length <= LINE_TRUNC) return line;
  const at = line.search(re);
  if (at < LINE_TRUNC - MATCH_LEAD) return truncateHead(line);
  const from = at - MATCH_LEAD;
  const to = from + LINE_TRUNC;
  return '…' + line.slice(from, to) + (to < line.length ? '…' : '');
}
