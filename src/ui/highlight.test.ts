import chalk from 'chalk';
import hljs from 'highlight.js/lib/common';
import stripAnsi from 'strip-ansi';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  highlightCode,
  highlightLines,
  highlightShellLines,
  ScopeEmitter,
  splitScopeRows,
  type ScopeNode,
} from './highlight.js';
import { renderMarkdown } from './markdown.js';

// Colors are off under vitest (non-TTY), and highlighting is skipped entirely there.
const savedLevel = chalk.level;
beforeEach(() => {
  chalk.level = 3;
});
afterEach(() => {
  chalk.level = savedLevel;
});

// Built per use: chalk resolves a hex color to escape codes for the level it was created at.
const KEYWORD = (s: string) => chalk.hex('#d68cd6')(s);
const CLASS = (s: string) => chalk.hex('#e5d49a')(s);
const TITLE = (s: string) => chalk.hex('#b4aee0')(s);
const STRING = (s: string) => chalk.hex('#9fd49f')(s);

describe('highlightCode', () => {
  it('returns the source text unchanged under the colors', () => {
    const code = 'const a = `x${b}` < 3 && "q" !== \'r\'; // <tag> & done';
    expect(stripAnsi(highlightCode(code, 'ts'))).toBe(code);
  });

  it('colors an OpenSCAD fence, which the common set leaves out', () => {
    const code = 'module m() { cube(10); }';
    const out = highlightCode(code, 'scad');
    expect(stripAnsi(out)).toBe(code);
    expect(out).not.toBe(code);
  });

  it.each([
    ['dockerfile', 'FROM node:24'],
    ['powershell', 'Get-ChildItem -Path $HOME'],
  ])('colors a %s fence, which the common set leaves out', (language, code) => {
    const out = highlightCode(code, language);
    expect(stripAnsi(out)).toBe(code);
    expect(out).not.toBe(code);
  });

  it('colors a scope by its most specific entry', () => {
    expect(highlightCode('f(x)', 'js')).toContain(TITLE('f')); // title.function.invoke
    expect(highlightCode('class A {}', 'ts')).toContain(CLASS('A')); // title.class
  });

  it('falls back to the parent scope when a sub-scope has no entry', () => {
    // title.class.inherited has no entry of its own: it takes title.class.
    expect(highlightCode('class A extends B {}', 'ts')).toContain(CLASS('B'));
  });

  it('resumes the outer color after a nested span closes', () => {
    // C's #include is a meta span holding a keyword and a string; each keeps its own color.
    const out = highlightCode('#include <x.h>', 'c');
    expect(out).toContain(KEYWORD('include'));
    expect(out).toContain(STRING('<x.h>'));
  });

  // Downsampled, the pastel tones all land on white; 16 colors get named ones instead.
  it('keeps keywords, types and strings apart on a 16-color terminal', () => {
    chalk.level = 1;
    const out = highlightCode('class A { f() { return "s"; } }', 'ts');
    expect(out).toContain(chalk.magentaBright('class'));
    expect(out).toContain(chalk.yellowBright('A'));
    expect(out).toContain(chalk.green('"s"'));
  });

  it('leaves code alone with colors off', () => {
    chalk.level = 0;
    expect(highlightCode('const x = 1;', 'ts')).toBe('const x = 1;');
  });

  // The approval dialog's diff repaints on every keystroke and on each hold-ease frame, and a live
  // block re-renders with the whole live region — the same fence, asked for again and again.
  it('highlights an unchanged block once, however often the frame asks for it', () => {
    const spy = vi.spyOn(hljs, 'highlight');
    try {
      const code = 'const memo = "unchanged";';
      const first = highlightCode(code, 'ts');
      expect(highlightCode(code, 'ts')).toBe(first);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('tells two fences apart by language and by the terminal it was painted for', () => {
    const spy = vi.spyOn(hljs, 'highlight');
    try {
      highlightCode('class Unseen {}', 'ts');
      highlightCode('class Unseen {}', 'py');
      chalk.level = 1; // the same block on a 16-color terminal is a different string
      highlightCode('class Unseen {}', 'ts');
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
  });
});

// highlight.js drives its emitter through a private-but-stable hook (HLJSOptions.__emitter), and
// reika's theme is keyed by the scopes that hook hands over. The HTML format it replaced is no
// longer parsed, so this pins the tree's half of the contract instead: raw dotted scopes, not the
// `hljs-title function_ invoke__` CSS classes its HTML route writes, and text that arrives
// unescaped, so the five entity decodings have nothing left to undo.
describe('the highlight.js scope tree ScopeEmitter consumes', () => {
  // Rust is where a multi-part scope is reachable: `foo(` is `title.function.invoke`, which the
  // HTML route serializes as `hljs-title function_ invoke__`.
  const emitterFor = (language: string, code: string): ScopeEmitter =>
    hljs.highlight(code, { language, ignoreIllegals: true })._emitter as ScopeEmitter;

  const scopes = (node: ScopeNode): string[] =>
    node.children.flatMap(c =>
      typeof c === 'string' ? [] : [...(c.scope ? [c.scope] : []), ...scopes(c)],
    );
  const texts = (node: ScopeNode): string =>
    node.children.map(c => (typeof c === 'string' ? c : texts(c))).join('');

  it('is reika’s emitter, handed raw dotted scopes', () => {
    const emitter = emitterFor('rust', 'foo(x)');
    expect(emitter).toBeInstanceOf(ScopeEmitter);
    const found = scopes(emitter.root);
    expect(found).toContain('title.function.invoke');
    expect(found.some(s => s.startsWith('hljs-') || s.includes('_'))).toBe(false);
  });

  it('hands over text the renderer has not escaped', () => {
    const code = 'const a = 1 < 2 && "q" !== \'r\'; // <tag> & done';
    const all = texts(emitterFor('ts', code).root);
    expect(all).toContain('1 < 2 && "q" !== \'r\'');
    expect(all).toContain('// <tag> & done');
  });

  it('keeps the raw `language:` sublanguage scope, which the HTML route rewrites', () => {
    const html = '<script>let y = 1;</script>';
    expect(scopes(emitterFor('html', html).root)).toContain('language:javascript');
    // No theme entry and no parent scope to fall back to, so it adds no color of its own.
    expect(stripAnsi(highlightCode(html, 'html'))).toBe(html);
  });
});

// highlight.js calls openNode/closeNode on its hot path and startScope/endScope through its
// keyword helper, so both families have to build the same tree (its `Emitter` type declares only
// the second pair). Driven directly here, with no grammar in between.
describe('ScopeEmitter', () => {
  it('paints nested scopes through either method family', () => {
    const emitter = new ScopeEmitter();
    emitter.openNode('keyword');
    emitter.addText('const');
    emitter.startScope('string');
    emitter.addText('"x"');
    emitter.endScope();
    emitter.closeNode();
    expect(emitter.toHTML()).toBe(KEYWORD(`const${STRING('"x"')}`));
  });

  it('splices a nested language in unpainted', () => {
    const emitter = new ScopeEmitter();
    const sub = new ScopeEmitter();
    sub.openNode('keyword');
    sub.addText('let');
    sub.closeNode();
    emitter.addText('a ');
    emitter.__addSublanguage(sub, 'javascript');
    emitter.addText(' b');
    expect(emitter.toHTML()).toBe(`a ${KEYWORD('let')} b`);
  });

  it('leaves an unpainted scope transparent, and finalize drops scopes left open', () => {
    const emitter = new ScopeEmitter();
    emitter.openNode('no-theme-entry');
    emitter.addText('plain');
    emitter.finalize(); // a malformed match left the scope open
    emitter.openNode('keyword');
    emitter.addText('still');
    emitter.finalize();
    expect(emitter.toHTML()).toBe(`plain${KEYWORD('still')}`);
  });
});

describe('fenced code in markdown', () => {
  it('takes the language from the first word of the info string', () => {
    const out = renderMarkdown('```ts title="a.ts"\nconst x = 1;\n```');
    expect(out).toContain(KEYWORD('const'));
  });

  it('draws the code flush with the prose, without fence lines', () => {
    const out = stripAnsi(renderMarkdown('before\n\n```ts\nconst x = 1;\n```\n\nafter'));
    expect(out).toBe('before\n\nconst x = 1;\n\nafter');
  });
});

describe('splitScopeRows', () => {
  it('repeats each scope on every row it spans and drops what a row leaves empty', () => {
    const root: ScopeNode = {
      children: [
        { scope: 'comment', children: ['/* a\n', { scope: 'doctag', children: ['@b'] }, '\nc */'] },
        '\nx',
      ],
    };
    expect(splitScopeRows(root)).toEqual([
      { children: [{ scope: 'comment', children: ['/* a'] }] },
      { children: [{ scope: 'comment', children: [{ scope: 'doctag', children: ['@b'] }] }] },
      { children: [{ scope: 'comment', children: ['c */'] }] },
      { children: ['x'] },
    ]);
  });
});

describe('highlightLines', () => {
  it('returns one self-contained row per line with the text unchanged', () => {
    const lines = ['/* a', '   b */', 'const s = `x', 'y`;', ''];
    const rows = highlightLines(lines, 'ts');
    expect(rows.map(stripAnsi)).toEqual(lines);
    // Every style a row opens is closed on that row.
    for (const row of rows) {
      const open = new Set<string>();
      for (const [, code] of row.matchAll(/\x1b\[([0-9;]*)m/g)) {
        if (code.startsWith('38;')) open.add('fg');
        else if (code === '39') open.delete('fg');
        else if (code === '3') open.add('italic');
        else if (code === '23') open.delete('italic');
      }
      expect([...open]).toEqual([]);
    }
    expect(rows[1]).toContain('\x1b[3m'); // the comment's italic, re-opened on its second row
  });

  it('leaves the lines alone without colour or a known language', () => {
    const lines = ['const a = 1;'];
    expect(highlightLines(lines, 'astro')).toEqual(lines);
    chalk.level = 0;
    expect(highlightLines(lines, 'ts')).toEqual(lines);
  });
});

describe('highlightShellLines', () => {
  const STRING_OPEN = () => highlightCode('"x"', 'bash').split('"')[0];
  const plainOf = (rows: string[]) => rows.map(stripAnsi);

  it('keeps every line, in order, through several heredocs', () => {
    const lines = [
      "cat <<'A' > a.py; cat <<'B' > b.sh",
      "it's a",
      'b = 1',
      'A',
      "echo 'b'",
      'B',
      'echo done',
    ];
    const rows = highlightShellLines(lines);
    expect(plainOf(rows)).toEqual(lines);
    // The first body is Python: its stray apostrophe stops at its own line.
    expect(rows[2]).not.toContain(STRING_OPEN());
    expect(rows[2]).toContain(highlightCode('1', 'python'));
    expect(rows[4]).toContain(STRING_OPEN()); // the second body is bash
    expect(rows[6]).toContain(highlightCode('echo', 'bash'));
  });

  it('reads an unterminated body to the end of the command, as the shell does', () => {
    const lines = ["cat <<'EOF'", "it's", 'echo never run'];
    const rows = highlightShellLines(lines);
    expect(plainOf(rows)).toEqual(lines);
    expect(rows[2]).toBe('echo never run');
  });

  it('ends a `<<-` body at a tab-indented terminator', () => {
    const lines = ["cat <<-'EOF'", "\tit's", '\tEOF', 'echo done'];
    const rows = highlightShellLines(lines);
    expect(plainOf(rows)).toEqual(lines);
    expect(rows[3]).toContain(highlightCode('echo', 'bash'));
  });

  it('handles a heredoc inside a command substitution', () => {
    const lines = ["msg=$(cat <<'EOF'", "it's", 'EOF', ')', 'echo "$msg"'];
    expect(plainOf(highlightShellLines(lines))).toEqual(lines);
  });
});
