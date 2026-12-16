import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { stripHeredocs } from './_heredoc.js';
import { WORD_RE, dequote, maskQuoted, splitSegments } from './_readonly.js';

// The files a shell command names as things it will write — the fallback change detector for a
// project with no git (#278). Best-effort by construction: it sees the shapes a model reaches for
// when it edits through the shell (a heredoc or `echo` into a redirect, `sed -i`, `tee`, `cp`/`mv`,
// `rm`) and cannot see a formatter or a script that writes wherever it likes. Inside a repo git is
// the detector and this is never consulted; see _treediff.ts.
//
// Pure: absolute paths out, resolved against `cwd` with any leading `cd` hops applied, and an
// unquoted leading `~` read as the shell reads it — how a write outside the project is spelled
// (`> ~/git/notes.md`, #1198).

const MAX_TARGETS = 20;

export function writeTargets(command: string, cwd: string, home = homedir()): string[] {
  const stripped = stripHeredocs(command);
  const out = new Set<string>();
  let dir = cwd;
  for (const raw of splitSegments(stripped, maskQuoted(stripped))) {
    // Raw words keep their quotes so a quoted `>` (grep's pattern) is data, not a redirect.
    const rawWords = raw.trim().match(WORD_RE) ?? [];
    const targets: string[] = [];
    const bare: string[] = [];
    for (let i = 0; i < rawWords.length; i++) {
      // Redirects are targets whatever the command: `> f`, `>> f`, `2> f`, `&> f`, attached or
      // not. `>&1`-style descriptor dups name no file.
      const m = REDIRECT_WORD_RE.exec(rawWords[i]);
      if (m) {
        const target = dequote(expandTilde(m[1] || rawWords[++i] || '', home));
        if (target && !target.startsWith('&')) targets.push(target);
        continue;
      }
      const w = dequote(expandTilde(rawWords[i], home));
      if (w !== '') bare.push(w);
    }
    const [name, ...args] = bare;
    if (name === 'cd') {
      if (args[0]) dir = resolve(dir, args[0]);
      continue;
    }
    if (name) targets.push(...commandTargets(name, args));
    for (const t of targets) {
      if (t.startsWith('/dev/')) continue;
      out.add(resolve(dir, t));
      if (out.size >= MAX_TARGETS) return [...out];
    }
  }
  return [...out];
}

// Only the shell's own case: `~` or `~/…` at the start of an unquoted word. `'~/x'` is a literal.
function expandTilde(word: string, home: string): string {
  if (word === '~') return home;
  return word.startsWith('~/') ? home + word.slice(1) : word;
}

// `&` is a segment separator, so `&>f` arrives as a segment starting with `>f`.
const REDIRECT_WORD_RE = /^\d?>>?(.*)$/;

// Files a command writes by its own convention, from its operands.
function commandTargets(name: string, args: string[]): string[] {
  const operands: string[] = [];
  let script: 'pending' | 'flagged' = 'pending';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) {
      operands.push(a);
      continue;
    }
    // sed/perl: the script rides a flag, so the first bare operand is a file, not the script.
    if ((name === 'sed' || name === 'perl') && /^(-e|-f|--expression|--file)$/.test(a)) {
      i++;
      script = 'flagged';
    }
  }
  switch (name) {
    case 'sed':
      if (!args.some(a => /^(-[a-zA-Z]*i|--in-place)/.test(a))) return [];
      if (script === 'pending') operands.shift();
      return operands;
    case 'perl':
      if (!args.some(a => /^-[a-zA-Z]*i/.test(a))) return [];
      if (script === 'pending') operands.shift();
      return operands;
    case 'tee':
    case 'rm':
    case 'touch':
      return operands;
    case 'cp':
    case 'mv':
      // The destination. When it's a directory the real target is inside it, which a snapshot of
      // the directory path itself can't diff — accepted; the common model shape names a file.
      return operands.length >= 2 ? [operands[operands.length - 1]] : [];
    default:
      return [];
  }
}
