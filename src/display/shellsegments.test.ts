import { describe, expect, it } from 'vitest';
import { heredocLanguage, shellSegments, type ShellSegment } from './shellsegments.js';

const KNOWN = new Set(['python', 'javascript', 'typescript', 'bash', 'ruby', 'perl']);
const known = (language: string) => (KNOWN.has(language) ? language : undefined);
const linesOf = (segments: ShellSegment[]) =>
  segments.flatMap(s => (s.kind === 'terminator' ? [s.line] : s.lines));

describe('shellSegments', () => {
  it('splits several heredocs by their targets, keeping every line in order', () => {
    const lines = [
      "cat <<'A' > a.py; cat <<'B' > b.sh",
      "it's a",
      'b = 1',
      'A',
      "echo 'b'",
      'B',
      'echo done',
    ];
    const segments = shellSegments(lines, known);
    expect(linesOf(segments)).toEqual(lines);
    expect(segments).toEqual([
      { kind: 'bash', lines: [lines[0]] },
      { kind: 'body', lines: ["it's a", 'b = 1'], language: 'python' },
      { kind: 'terminator', line: 'A' },
      { kind: 'body', lines: ["echo 'b'"], language: 'bash' },
      { kind: 'terminator', line: 'B' },
      { kind: 'bash', lines: ['echo done'] },
    ]);
  });

  it('reads an unterminated body to the end of the command', () => {
    const lines = ["cat <<'EOF'", "it's", 'echo never run'];
    expect(shellSegments(lines, known)).toEqual([
      { kind: 'bash', lines: ["cat <<'EOF'"] },
      { kind: 'body', lines: ["it's", 'echo never run'], language: undefined },
    ]);
  });

  it('ends a `<<-` body at a tab-indented terminator', () => {
    const lines = ["cat <<-'EOF'", "\tit's", '\tEOF', 'echo done'];
    const segments = shellSegments(lines, known);
    expect(segments.at(-2)).toEqual({ kind: 'terminator', line: '\tEOF' });
    expect(segments.at(-1)).toEqual({ kind: 'bash', lines: ['echo done'] });
  });

  it('reads `EOF)` inside a command substitution as command text', () => {
    const lines = ["msg=$(cat <<'EOF'", "it's", 'EOF)', 'echo "$msg"'];
    const segments = shellSegments(lines, known);
    expect(linesOf(segments)).toEqual(lines);
    expect(segments.some(s => s.kind === 'terminator')).toBe(false);
  });

  it('reads the interpreter at the end of a pipe', () => {
    const segments = shellSegments(["cat <<'EOF' | python3 -", 'x = 1', 'EOF'], known);
    expect(segments[1]).toEqual({ kind: 'body', lines: ['x = 1'], language: 'python' });
  });

  it('leaves a command with no heredoc as one bash run', () => {
    const lines = ['echo "a', 'b"', 'ls'];
    expect(shellSegments(lines, known)).toEqual([{ kind: 'bash', lines }]);
  });
});

describe('heredocLanguage', () => {
  it('reads the file written, then the interpreter, and otherwise nothing', () => {
    expect(heredocLanguage("cat > src/a.ts <<'EOF'", known)).toBe('typescript');
    expect(heredocLanguage("tee -a x.rb <<'EOF'", known)).toBe('ruby');
    expect(heredocLanguage("node - <<'JS'", known)).toBe('javascript');
    expect(heredocLanguage("/usr/bin/python3 <<'PY'", known)).toBe('python');
    expect(heredocLanguage("cat > notes.astro <<'EOF'", known)).toBeUndefined();
    expect(heredocLanguage("cat <<'EOF'", known)).toBeUndefined();
  });
});
