import { resolve } from 'node:path';
import { scanQuotes } from './_heredoc.js';
import { resolveUserPath } from './_paths.js';
import { dequote, maskShellData, WORD_RE, words } from './_readonly.js';

// The identity of a shell RUN, for duplicate detection (#1174, #1519). Two spellings get one key
// only when they start the same work: the wrapper around a run (`2>&1 | tail -20`, `> /dev/null`),
// a `cd <project cwd> &&` prefix, and the package manager's own spellings of one script
// (`npm test`, `npm run test`, `pnpm test`, `yarn test`, `bun test`).
//
// It must never refuse a different command that only looks alike, so every rule is a spelling
// change the shell itself makes and nothing is guessed: quoting the walk cannot read, a heredoc,
// an argument (`npm test -- src/a.test.ts`), a different script name, or a `cd` somewhere else all
// keep their own key. In particular `npm test` and `npx vitest run` are NOT the same key: what the
// script runs lives in package.json, which no command text can tell.
//
// One helper, not one per call site: the wrapper and package-manager knowledge sits next to the
// rest of the shell parsing (`_readonly.ts`), and `BackgroundTasks.alreadyRunning` is the caller
// that refuses on it. `plantrack`'s check-off (`applyCommand`) reads the same command text and
// stays deliberately looser than this — it credits `pnpm test` for an `npm test` step, while this
// refuses to start the second one.

// A character inside quotes or under a backslash. Not a separator, not whitespace, not a word end.
const DATA = '\u0001';
const SCRIPT_PREFIX = '\u0000script\u0000';

export function commandRunKey(command: string, cwd?: string): string {
  const trimmed = command.trim();
  if (!trimmed) return '';
  const plain = trimmed.replace(/\s+/g, ' ');
  // Unreadable quoting or a heredoc body: every rule below cuts at a position the walk has to be
  // right about, so the fallback keeps the whole command and only collapses whitespace, as before.
  const scan = scanQuotes(trimmed);
  if (scan.uncertain || scan.heredocOperator) return plain;
  const wrappers = stripOutputWrappers(trimmed, scan.substitutions);
  const body = stripCwdPrefix(wrappers, cwd);
  return scriptAliasKey(body).replace(/\s+/g, ' ').trim();
}

// The same shape as `maskShellData`, but with blanked data kept as a word character so token
// boundaries still fall where the shell puts them, and with `$(…)` and backtick regions blanked
// too: a `|` or `;` inside one belongs to the inner command, not to this pipeline, so
// `echo $(ls | tail -1)` is never cut at that pipe.
function structure(
  raw: string,
  masked: string,
  substitutions: readonly { start: number; end: number }[],
): string {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const m = masked[i] ?? raw[i]!;
    out.push(m === ' ' && raw[i] !== ' ' ? DATA : m);
  }
  for (const s of substitutions) for (let i = s.start; i < s.end; i++) out[i] = DATA;
  return out.join('');
}

// Where a command's last pipeline begins: after the last `;`, newline, `&&`, `||` or lone `&` the
// shell acts on. `npm test | tail; true` ends in `true` and `cat a | wc -l && npm test` in
// `npm test`, so neither hides a status behind a pipe. `2>&1` and `&>f` are redirects, not `&`.
export function lastPipelineStart(masked: string): number {
  let start = 0;
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    const prev = masked[i - 1];
    const next = masked[i + 1];
    if (c === ';' || c === '\n') start = i + 1;
    else if ((c === '|' || c === '&') && next === c) {
      start = i + 2;
      i++;
    } else if (c === '&' && prev !== '>' && prev !== '<' && prev !== '|' && next !== '>') {
      start = i + 1;
    }
  }
  return start;
}

// A redirect that reroutes or quiets output without changing what runs. `>` to a file is NOT here:
// which file it writes is a fact about the run, and the two sides would have to agree about it.
const TAIL_REDIRECT_RE = /\d*>&\d+$|(?:\d*|&)>>?\s*\/dev\/null$/;

// Commands whose only effect is to reshape the text arriving on stdin. Only ever read as the stage
// AFTER a pipe, so `cat f` and `grep -r pat .` are never read as one. The stage's own words are not
// read, so `| sort -o out` or `| tail -20 > out` keys like the display stage it is named after: one
// refusal more than strictly needed, which is the direction the duplicate check errs in.
const DISPLAY_PIPES = new Set([
  'tail',
  'head',
  'cat',
  'wc',
  'sort',
  'uniq',
  'cut',
  'nl',
  'tr',
  'column',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'less',
  'more',
]);

// Where the trailing display-only pipe stage of the last pipeline starts, or -1.
function trailingDisplayPipe(struct: string): number {
  const from = lastPipelineStart(struct);
  let at = -1;
  for (let i = from; i < struct.length; i++) {
    if (struct[i] !== '|') continue;
    if (struct[i - 1] === '|' || struct[i + 1] === '|') {
      i++;
      continue;
    }
    at = i;
  }
  if (at < 0) return -1;
  const name = /^\S+/.exec(struct.slice(at + 1).trim())?.[0] ?? '';
  return DISPLAY_PIPES.has(name) ? at : -1;
}

// Cut the trailing `2>&1`, `> /dev/null` and `| tail -20` wrappers off a run, repeatedly so
// `npm test 2>&1 | tail -20 | cat` comes back as `npm test`. Nothing is cut when what would be
// left is empty, and anything after the wrapper (`| tail && make`) is not a wrapper.
function stripOutputWrappers(
  command: string,
  substitutions: readonly { start: number; end: number }[],
): string {
  const struct = structure(command, maskShellData(command), substitutions);
  let end = command.length;
  for (;;) {
    while (end > 0 && /\s/.test(command[end - 1]!)) end--;
    const tail = struct.slice(0, end);
    const redirect = TAIL_REDIRECT_RE.exec(tail);
    const keep = redirect ? redirect.index : trailingDisplayPipe(tail);
    if (keep <= 0 || !command.slice(0, keep).trim()) break;
    end = keep;
  }
  return command.slice(0, end).trim();
}

// `cd <dir> && rest` where `<dir>` IS the project cwd: the same run written the long way. Anywhere
// else is a different run, and so is a form this does not read (`cd`, `pushd`, a subshell).
const CD_PREFIX_RE = /^cd\s+((?:"[^"]*"|'[^']*'|\\.|[^\s;&|])+)\s*(?:&&|;)\s*/;

function stripCwdPrefix(command: string, cwd: string | undefined): string {
  if (!cwd) return command;
  const here = resolve(cwd);
  let out = command;
  for (;;) {
    const m = CD_PREFIX_RE.exec(out);
    const dir = m ? words(m[1]!)[0] : undefined;
    if (!m || dir === undefined) break;
    if (resolveUserPath(here, dir) !== here) break;
    out = out.slice(m[0].length);
  }
  return out;
}

const PKG_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

// The package managers' spellings of one script: `npm test`, `npm run test`, `pnpm test`,
// `yarn run test`, `bun test`. Everything from the script word on is kept as written, so a
// different script (`test:unit`) or an argument (`-- src/a.test.ts`) stays a different key.
function scriptAliasKey(command: string): string {
  WORD_RE.lastIndex = 0;
  const spans = [...command.matchAll(WORD_RE)].map(m => ({
    text: dequote(m[0]),
    start: m.index ?? 0,
  }));
  if (spans.length === 0 || !PKG_MANAGERS.has(spans[0]!.text)) return command;
  const word = spans[1]?.text === 'run' ? 2 : 1;
  const script = spans[word];
  // `npm`/`yarn` alone (which prints help or installs) and a bare `npm run` are left as written.
  if (!script) return command;
  return `${SCRIPT_PREFIX}${command.slice(script.start)}`;
}
