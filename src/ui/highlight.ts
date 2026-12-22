import chalk, { type ForegroundColorName } from 'chalk';
// The common set (36 languages, every one detectLanguage maps included), not the full ~190: the
// full import registers every grammar at startup, ~75ms against ~19ms. A fence in a language
// outside it renders plain, the same as one in a language highlight.js has never had.
import hljs from 'highlight.js/lib/common';
import openscad from 'highlight.js/lib/languages/openscad';
import { palette } from '../display/palette.js';
import {
  rowOfOffset,
  runEndCut,
  tokenizeRuns,
  type EndMode,
  type RunTokens,
} from '../display/coderuns.js';
import { detectLanguage } from '../display/intraline.js';
import { scanHeredocs } from '../tools/_heredoc.js';

// Outside the common set; 2KB, so registering it costs nothing measurable at startup.
hljs.registerLanguage('openscad', openscad);

type Paint = (text: string) => string;

// A clean, dark-background syntax theme in reika's own pastel family (#93).
// The previous values were lifted straight from One Dark, which read as "Atom
// theme" rather than reika. These tones sit at the same soft saturation/
// lightness band as the palette (orchid accent, plan teal, vibe periwinkle, shell
// green, warning yellow), so code blocks feel continuous with the rest of the
// UI — still saturated enough to stay legible over the diff's red/green line
// backgrounds and to survive 256-color terminals.
// Each tone carries the named color a 16-color terminal gets instead: there every tone but GRAY
// downsamples to white, which is no highlighting at all. Paired rather than keyed by hex, since two
// palette slots may come to share one.
type Tone = { hex: string; ansi16: ForegroundColorName };
const ORCHID: Tone = { hex: palette.accent, ansi16: 'magentaBright' }; // keywords, control flow
const PERIWINKLE: Tone = { hex: palette.modeVibe, ansi16: 'blueBright' }; // functions, sections
const TEAL: Tone = { hex: palette.modePlan, ansi16: 'cyan' }; // built-ins, regexp, escapes
const GREEN: Tone = { hex: palette.modeShell, ansi16: 'green' }; // strings
const APRICOT: Tone = { hex: palette.subagent, ansi16: 'yellow' }; // numbers, literals, constants
const YELLOW: Tone = { hex: palette.warning, ansi16: 'yellowBright' }; // types, class names
const ROSE: Tone = { hex: '#db9499', ansi16: 'redBright' }; // variables, tag names
const GRAY: Tone = { hex: '#7f848e', ansi16: 'gray' }; // comments, meta

const tone = (t: Tone) => (chalk.level === 1 ? chalk[t.ansi16] : chalk.hex(t.hex));

// Keyed by highlight.js 11 scope, dotted for sub-scopes (`title.function`). A scope with no entry
// falls back to its parent (`title.class.inherited` → `title.class` → `title`), and one with none
// at all is left unstyled, so its nested spans keep their own colors. Rebuilt when chalk.level
// changes: it is decided after import in tests.
let cachedTheme: { level: number; theme: Record<string, Paint> } | null = null;
function codeTheme(): Record<string, Paint> {
  if (cachedTheme?.level !== chalk.level) {
    cachedTheme = { level: chalk.level, theme: buildCodeTheme() };
  }
  return cachedTheme.theme;
}

function buildCodeTheme(): Record<string, Paint> {
  return {
    keyword: tone(ORCHID),
    built_in: tone(TEAL),
    type: tone(YELLOW),
    literal: tone(APRICOT), // true/false/null
    number: tone(APRICOT),
    string: tone(GREEN),
    regexp: tone(TEAL),
    // `${...}` regions inside template strings. Nested tokens keep their own
    // colors; the delimiters and unclassified identifiers inside read as
    // variables instead of dropping to plain white mid-string.
    subst: tone(ROSE),
    symbol: tone(APRICOT),
    'char.escape': tone(TEAL),
    title: tone(PERIWINKLE),
    'title.class': tone(YELLOW),
    // Call sites, which highlight.js 10 never classified: same color as the definition.
    'title.function.invoke': tone(PERIWINKLE),
    comment: tone(GRAY).italic,
    doctag: tone(GRAY),
    // Annotations, preprocessor, shebang. Its keyword and string are nested spans in 11.
    meta: tone(GRAY),
    section: tone(PERIWINKLE),
    tag: tone(ROSE), // html/xml angle brackets
    name: tone(ROSE), // html/xml tag names
    attr: tone(APRICOT), // object keys, html attributes
    attribute: tone(GREEN),
    variable: tone(ROSE),
    'variable.language': tone(ORCHID), // this, self
    'variable.constant': tone(APRICOT),
    bullet: tone(APRICOT),
    code: tone(GREEN), // ```markdown fences: indented/inline code
    formula: tone(TEAL),
    emphasis: chalk.italic,
    strong: chalk.bold,
    link: tone(PERIWINKLE).underline,
    quote: tone(GRAY),
    'selector-tag': tone(ROSE),
    'selector-id': tone(PERIWINKLE),
    'selector-class': tone(APRICOT),
    'selector-attr': tone(APRICOT),
    'selector-pseudo': tone(TEAL),
    'template-tag': tone(GRAY),
    'template-variable': tone(ROSE),
    addition: tone(GREEN),
    deletion: tone(ROSE),
  };
}

function paintFor(scope: string, theme: Record<string, Paint>): Paint | undefined {
  for (let s = scope; s; s = s.slice(0, Math.max(0, s.lastIndexOf('.')))) {
    if (theme[s]) return theme[s];
  }
  return undefined;
}

// highlight.js' documented-but-private `__emitter` hook (HLJSOptions.__emitter). Driving it
// directly gets the two things its HTML route throws away: `openNode` receives the raw dotted
// scope (`title.function.invoke` — literally the vocabulary buildCodeTheme() is keyed by), and
// `addText` receives the unescaped text, because escaping is the renderer's job. So the theme
// speaks highlight.js' own language, and neither a scope decoder nor the five entity decodings
// exist to go stale (#634).
//
// The exported `Emitter` type is partial: it declares startScope/endScope, but the hot path calls
// openNode/closeNode (core.js) and highlight.js bridges the two itself, so `implements Emitter`
// would not catch a missing method. Both sets are implemented below.
// Exported for unit tests: highlight.js instantiates it through configure(), below.
export type ScopeNode = { scope?: string; children: (ScopeNode | string)[] };

export class ScopeEmitter {
  readonly root: ScopeNode = { children: [] };
  private stack: ScopeNode[] = [this.root];

  private get top(): ScopeNode {
    return this.stack[this.stack.length - 1];
  }

  // core.js' hot path.
  openNode(scope?: string): void {
    const node: ScopeNode = { children: [] };
    if (scope) node.scope = scope;
    this.top.children.push(node);
    this.stack.push(node);
  }

  closeNode(): void {
    if (this.stack.length > 1) this.stack.pop();
  }

  // emitKeyword() goes through the Emitter interface's names instead.
  startScope(scope: string): void {
    this.openNode(scope);
  }

  endScope(): void {
    this.closeNode();
  }

  // Never merged with the text before it: `runEndCut` (display/coderuns.ts) reads the last piece
  // as the last thing highlight.js handed over.
  addText(text: string): void {
    if (text) this.top.children.push(text);
  }

  // A nested language's own highlight tree, spliced in under the `language:javascript` scope that
  // the HTML route rewrites to `language-javascript` (scopeToCSSClass). Unpainted either way:
  // nothing in the theme matches it and it has no parent scope to fall back to.
  __addSublanguage(emitter: ScopeEmitter, name?: string): void {
    if (name) this.openNode(`language:${name}`);
    this.top.children.push(...emitter.root.children);
    if (name) this.closeNode();
  }

  finalize(): void {
    // Called once the walk is done; drop whatever scopes a malformed match left open. They stay in
    // the tree, as the last node at each depth, which is where `runEndCut` finds them.
    this.stack = [this.root];
  }

  // The Emitter interface's name for "give me the accumulated output"; reika's is ANSI, not HTML.
  toHTML(): string {
    return paintTree(this.root, codeTheme());
  }
}

// Each scoped node paints its already-painted children, so an outer color resumes after a nested
// one closes. `configure()` merges and cannot be undone, so the emitter is set once, at module
// load, never per highlight.
hljs.configure({ __emitter: ScopeEmitter });

function paintTree(node: ScopeNode, theme: Record<string, Paint>): string {
  let out = '';
  for (const child of node.children) {
    out += typeof child === 'string' ? child : paintTree(child, theme);
  }
  if (node.scope) {
    const paint = paintFor(node.scope, theme);
    if (paint) return paint(out);
  }
  return out;
}

// highlight.js console.error()s a "Could not find the language" warning *before*
// throwing on an unregistered language, and Ink folds console output into the
// rendered frame — so an unknown language must never reach the highlighter.
// Unsupported names (```astro, ```svelte) become plaintext; getLanguage is alias-aware.
// So does no name at all, rather than auto-detection: that runs every grammar on each
// render of a streaming block, and guesses wrong on the short snippets an unlabeled
// fence usually holds (logs, trees, command output — `SELECT * FROM t;` came back CSS).
export function resolveLanguage(language: string | undefined): string {
  return language && hljs.getLanguage(language) ? language : 'plaintext';
}

// A block's colouring is a pure function of its text, its language and the terminal's colour level,
// and the same block is asked for more than once: the approval dialog's diff repaints on every
// keystroke and on each of the hold-ease frames (32ms), and a live block re-renders with the rest
// of the live region whenever anything else about the frame moves — an unchanged fence behind a
// streaming paragraph is re-highlighted each time. A 16KB fence measures ~4ms of highlight.js, so
// the repeats are worth a cache. Bounded by the bytes it holds and evicted oldest-first, so a long
// session cannot pin its scrollback's code here.
const HIGHLIGHT_CACHE_MAX_CHARS = 256_000;
const HIGHLIGHT_CACHE_MAX_ENTRIES = 64;
const highlightCache = new Map<string, string>();
let highlightCacheChars = 0;

function cacheHighlight(key: string, value: string): string {
  highlightCache.set(key, value);
  highlightCacheChars += key.length + value.length;
  for (const oldest of highlightCache.keys()) {
    if (
      highlightCacheChars <= HIGHLIGHT_CACHE_MAX_CHARS &&
      highlightCache.size <= HIGHLIGHT_CACHE_MAX_ENTRIES
    )
      break;
    const stale = highlightCache.get(oldest)!;
    highlightCache.delete(oldest);
    highlightCacheChars -= oldest.length + stale.length;
  }
  return value;
}

// Single entry point for syntax highlighting across the UI (diffs, approvals,
// markdown code fences). Returns the input unchanged on empty/illegal input so
// callers never have to guard.
export function highlightCode(code: string, language: string): string {
  const lang = resolveLanguage(language);
  if (!code.trim() || chalk.level === 0 || lang === 'plaintext') return code;
  // `chalk.level` is in the key: the theme paints through chalk, so the same block is a different
  // string on a 16-colour terminal than on a truecolor one (and tests move the level under it).
  const key = `${chalk.level}\u0000${lang}\u0000${code}`;
  const hit = highlightCache.get(key);
  if (hit !== undefined) return hit;
  try {
    const result = hljs.highlight(code, { language: lang, ignoreIllegals: true });
    // A scan that fails does not throw: highlight.js returns the HTML-escaped source in `value`
    // instead of the emitter's output, so hand back the source rather than its escapes.
    return cacheHighlight(key, result.illegal || result.errorRaised ? code : result.value);
  } catch {
    return code;
  }
}

// The tree split at its line breaks into one tree per row, each holding the scopes that were open
// on that row: a comment that spans three rows becomes a comment node on each, so every row paints
// on its own — with its italic and its nested `@param` — the way a single-line call would.
// Exported for unit tests.
export function splitScopeRows(node: ScopeNode): ScopeNode[] {
  const fresh = (): ScopeNode =>
    node.scope ? { scope: node.scope, children: [] } : { children: [] };
  const rows: ScopeNode[] = [fresh()];
  const add = (child: ScopeNode | string, row: number): void => {
    if (row > 0) rows.push(fresh());
    if (typeof child === 'string' ? child : child.children.length > 0)
      rows.at(-1)!.children.push(child);
  };
  for (const child of node.children) {
    if (typeof child === 'string') child.split('\n').forEach(add);
    else splitScopeRows(child).forEach(add);
  }
  return rows;
}

function tokenizeRun(run: string[], lang: string): RunTokens<string> | null {
  const code = run.join('\n');
  try {
    // Strict: a refusal is where the run's reading broke (`tokenizeRuns`), not something to paint
    // past. The single-line fallback stays lenient, as `highlightCode` always was.
    const result = hljs.highlight(code, { language: lang, ignoreIllegals: false });
    if (result.illegal) return { brokeAt: rowOfOffset(code, result._illegalBy?.index ?? 0) };
    if (result.errorRaised) return null;
    const emitter = result._emitter as unknown as ScopeEmitter;
    const theme = codeTheme();
    const cut = runEndCut(result._top as unknown as EndMode | undefined, emitter.root, code);
    if (cut.brokeAt !== undefined) return { brokeAt: cut.brokeAt };
    const rows = splitScopeRows(emitter.root).map(row => paintTree(row, theme));
    return { rows, unsafeOpenAt: cut.unsafeOpenAt };
  } catch {
    return null;
  }
}

// Highlight consecutive lines of one file as a single run, one painted string per line, each
// standing on its own (every style it opens is closed on the same row). A scope opened on one line
// keeps its colour on the lines after it, where a call per line drops it (#642).
export function highlightLines(lines: string[], language: string): string[] {
  const lang = resolveLanguage(language);
  if (chalk.level === 0 || lang === 'plaintext' || !lines.some(l => l.trim())) return lines;
  // A painted row holds no line break, so the rows are cached joined by one.
  const key = `${chalk.level}\u0000${lang}\u0000lines\u0000${lines.join('\n')}`;
  const hit = highlightCache.get(key);
  if (hit !== undefined) return hit.split('\n');
  const rows = tokenizeRuns(
    lines,
    run => tokenizeRun(run, lang),
    line => highlightCode(line, lang),
  );
  cacheHighlight(key, rows.join('\n'));
  return rows;
}

// A shell command's lines, highlighted with its heredoc bodies taken out of the bash run (#642).
// highlight.js reads `<<EOF` but not `<<'EOF'`, the form a model writes most: there the body is
// read as commands, and one apostrophe in it (`it's`) opens a string that ran to the end of the
// command — every line after the terminator painted green. The shell's own lexer (`_heredoc.ts`)
// knows where each body starts and ends, so the command text around the bodies is highlighted as
// bash and each body as what it holds: the language of the file it is written to, or of the
// interpreter reading it, and otherwise not at all, since a body is data.
export function highlightShellLines(lines: string[]): string[] {
  if (chalk.level === 0 || !lines.some(l => l.trim())) return lines;
  const command = lines.join('\n');
  const scan = scanHeredocs(command);
  if (scan.uncertain || scan.heredocs.length === 0) return highlightLines(lines, 'bash');
  const lineAt = lineStarts(command);
  const out: string[] = [];
  let next = 0;
  const bash = (end: number): void => {
    if (end > next) out.push(...highlightLines(lines.slice(next, end), 'bash'));
    next = Math.max(next, end);
  };
  for (const doc of [...scan.heredocs].sort((a, b) => a.bodyStart - b.bodyStart)) {
    const bodyFrom = lineAt(doc.bodyStart);
    // An unterminated body runs to the end of the command, as the shell reads it.
    const bodyTo = doc.bodyEnd >= command.length ? lines.length : lineAt(doc.bodyEnd);
    if (bodyFrom < next) continue;
    bash(bodyFrom);
    const body = lines.slice(bodyFrom, bodyTo);
    const language = heredocLanguage(lines[lineAt(doc.opAt)] ?? '');
    out.push(...(language ? highlightLines(body, language) : body));
    next = bodyTo;
    if (bodyTo < lines.length) {
      const terminator = lines[bodyTo];
      out.push(
        terminator.trim() === doc.delimiter
          ? codeTheme().string(terminator)
          : highlightCode(terminator, 'bash'),
      );
      next = bodyTo + 1;
    }
  }
  bash(lines.length);
  return out;
}

// Maps a character offset to its line index.
function lineStarts(text: string): (offset: number) => number {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return offset => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
}

const INTERPRETERS: Record<string, string> = {
  python: 'python',
  python3: 'python',
  node: 'javascript',
  ruby: 'ruby',
  perl: 'perl',
  bash: 'bash',
  sh: 'bash',
  zsh: 'bash',
};

// What a heredoc body holds, read off its operator's line: the file a redirect or `tee` writes it
// to, or the interpreter reading it. Undefined when the line says neither.
function heredocLanguage(line: string): string | undefined {
  const target = /(?:>>?|\btee(?:\s+-a)?)\s*["']?([^\s"'<>;&|]+\.[A-Za-z0-9]+)/.exec(line);
  if (target) {
    const language = resolveLanguage(detectLanguage(target[1]));
    if (language !== 'plaintext') return language;
  }
  for (const word of line.split(/[\s;&|()]+/)) {
    const name = word.slice(word.lastIndexOf('/') + 1);
    if (INTERPRETERS[name]) return INTERPRETERS[name];
  }
  return undefined;
}
