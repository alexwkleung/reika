import { scanHeredocs } from '../tools/_heredoc.js';
import { detectLanguage } from './intraline.js';

// A shell command's lines cut into what each front end paints differently (#642, #1280): bash runs,
// each heredoc body with the language it holds, and the terminator line. highlight.js reads `<<EOF`
// but not `<<'EOF'`, the form a model writes most: there the body is read as commands, and one
// apostrophe in it (`it's`) opens a string that runs to the end of the command. The shell's own
// lexer (`tools/_heredoc.ts`) knows where each body starts and ends, so the text around the bodies
// is bash and each body is what it holds: the language of the file it is written to, or of the
// interpreter reading it, and otherwise none, since a body is data.
export type ShellSegment =
  | { kind: 'bash'; lines: string[] }
  | { kind: 'body'; lines: string[]; language: string | undefined }
  | { kind: 'terminator'; line: string };

// `known` answers with the highlighter's name for a language, or undefined when it has none; each
// front end asks its own highlight.js.
export function shellSegments(
  lines: string[],
  known: (language: string) => string | undefined,
): ShellSegment[] {
  const command = lines.join('\n');
  const scan = scanHeredocs(command);
  if (scan.uncertain || scan.heredocs.length === 0) return [{ kind: 'bash', lines }];
  const lineAt = lineStarts(command);
  const out: ShellSegment[] = [];
  let next = 0;
  const bash = (end: number): void => {
    if (end > next) out.push({ kind: 'bash', lines: lines.slice(next, end) });
    next = Math.max(next, end);
  };
  for (const doc of [...scan.heredocs].sort((a, b) => a.bodyStart - b.bodyStart)) {
    const bodyFrom = lineAt(doc.bodyStart);
    // An unterminated body runs to the end of the command, as the shell reads it.
    const bodyTo = doc.bodyEnd >= command.length ? lines.length : lineAt(doc.bodyEnd);
    if (bodyFrom < next) continue;
    bash(bodyFrom);
    const language = heredocLanguage(commandAround(command, doc.opAt), known);
    out.push({ kind: 'body', lines: lines.slice(bodyFrom, bodyTo), language });
    next = bodyTo;
    if (bodyTo < lines.length) {
      const terminator = lines[bodyTo]!;
      // Inside a `$(…)` bash also ends a body at `EOF)`, which is command text past the delimiter.
      out.push(
        terminator.trim() === doc.delimiter
          ? { kind: 'terminator', line: terminator }
          : { kind: 'bash', lines: [terminator] },
      );
      next = bodyTo + 1;
    }
  }
  bash(lines.length);
  return out;
}

// The command an operator belongs to on its line: `cat <<'A' > a.py; cat <<'B' > b.sh` writes its
// second body to b.sh, not to the first file the line names. A pipe does not end it: the body of
// `cat <<'EOF' | python3` is read by python.
function commandAround(text: string, at: number): string {
  let from = at;
  while (from > 0 && !/[\n;&]/.test(text[from - 1]!)) from--;
  let to = at;
  while (to < text.length && !/[\n;&]/.test(text[to]!)) to++;
  return text.slice(from, to);
}

function lineStarts(text: string): (offset: number) => number {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return offset => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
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
export function heredocLanguage(
  line: string,
  known: (language: string) => string | undefined,
): string | undefined {
  const target = /(?:>>?|\btee(?:\s+-a)?)\s*["']?([^\s"'<>;&|]+\.[A-Za-z0-9]+)/.exec(line);
  if (target) {
    const language = known(detectLanguage(target[1]!));
    if (language) return language;
  }
  for (const word of line.split(/[\s;&|()]+/)) {
    const name = word.slice(word.lastIndexOf('/') + 1);
    if (INTERPRETERS[name]) return INTERPRETERS[name];
  }
  return undefined;
}
