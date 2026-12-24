import chalk from 'chalk';
import stripAnsi from 'strip-ansi';
import stringWidth from 'string-width';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { highlightCode, resolveLanguage } from './highlight.js';
import {
  hideDanglingMarkers,
  openFenceBefore,
  renderInlineMarkdown,
  renderMarkdown,
  renderReasoningMarkdown,
} from './markdown.js';
import { theme, themeChalk } from './theme.js';

describe('renderReasoningMarkdown', () => {
  const grey = (text: string) => themeChalk(theme.secondary)(text);
  const code = (row: string) => `  ${grey(row)}`;
  const level = chalk.level;
  beforeEach(() => {
    chalk.level = 3;
  });
  afterEach(() => {
    chalk.level = level;
  });

  it('sets a code block apart by an indent and one grey, with no highlighter colors', () => {
    const out = renderReasoningMarkdown(
      'Check:\n```ts\nif (x) {\n\n  return "a";\n}\n```\nThen go on.',
      60,
    );
    expect(out.split('\n').filter(Boolean)).toEqual([
      'Check:',
      code('if (x) {'),
      code('  return "a";'),
      code('}'),
      'Then go on.',
    ]);
  });

  it('keeps the code style inside a list and a quote', () => {
    expect(renderReasoningMarkdown('- **run**\n  ```sh\n  ls\n  ```', 60)).toBe(
      `  • run\n    ${code('ls')}`,
    );
    expect(renderReasoningMarkdown('> `a` then\n> ```\n> b\n> ```', 60)).toBe(
      `│ ${grey('a')} then\n│\n│ ${code('b')}`,
    );
  });

  it('wraps an indented code block inside the width it was given', () => {
    const out = renderReasoningMarkdown('```\n' + 'word '.repeat(30) + '\n```', 40);
    const rows = stripAnsi(out).split('\n');
    expect(rows.length).toBeGreaterThan(3);
    for (const row of rows) {
      expect(row).toMatch(/^ {2}\S/);
      expect(row.length).toBeLessThanOrEqual(40);
    }
  });

  it('greys inline code and drops every other style around it', () => {
    expect(renderReasoningMarkdown('**bold `a` text** and *`b`* [x `c`](http://e.com)', 80)).toBe(
      `bold ${grey('a')} text and ${grey('b')} x ${grey('c')} (http://e.com)`,
    );
  });

  it('keeps the grey on both rows of inline code that wraps', () => {
    const out = renderReasoningMarkdown('see `one two three four five six seven` ok', 24);
    const rows = out.split('\n');
    expect(rows.length).toBe(2);
    for (const row of rows) expect(row).toContain(grey('|').split('|')[0]);
    expect(out.endsWith(' ok')).toBe(true);
  });

  it("gives reasoning the reply's structure with no styling but the code grey", () => {
    const out = renderReasoningMarkdown(
      '**Plan**\n\n# Head\n\n- read `a.ts`\n- see [docs](http://example.com)\n\n> *q*\n\n| a |\n|---|\n| `b` |\n\n---',
      60,
    );
    expect(out.replaceAll(grey('a.ts'), 'a.ts').replaceAll(grey('b'), 'b')).toBe(stripAnsi(out));
    expect(out).toContain('Plan');
    expect(out).toContain(`• read ${grey('a.ts')}`);
    expect(out).not.toMatch(/\*\*|`|\]\(/);
  });

  it("keeps a link's URL even where the terminal takes OSC 8 hyperlinks", () => {
    vi.stubEnv('FORCE_HYPERLINK', '1');
    try {
      const out = renderReasoningMarkdown('see [the docs](https://example.com/a) here', 60);
      expect(out).toBe('see the docs (https://example.com/a) here');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('hideDanglingMarkers', () => {
  it('holds back an unclosed bold or code opener on the last line', () => {
    expect(hideDanglingMarkers('Let me check **the loo')).toBe('Let me check the loo');
    expect(hideDanglingMarkers('**done** and `foo')).toBe('**done** and foo');
    expect(hideDanglingMarkers('1. *Step')).toBe('1. Step');
  });

  it('holds back a trailing half-streamed marker', () => {
    expect(hideDanglingMarkers('check *')).toBe('check ');
    expect(hideDanglingMarkers('check **')).toBe('check ');
    expect(hideDanglingMarkers('*')).toBe('');
  });

  it('holds back a last line that would read as a setext underline', () => {
    expect(hideDanglingMarkers('Established:\n-')).toBe('Established:\n');
    expect(hideDanglingMarkers('Established:\n- ')).toBe('Established:\n');
    expect(hideDanglingMarkers('Still open\n==')).toBe('Still open\n');
    expect(hideDanglingMarkers('Established:\n- a')).toBe('Established:\n- a');
    expect(hideDanglingMarkers('```\nx\n-')).toBe('```\nx\n-');
  });

  it('keeps a paragraph line from rendering as a heading while a bullet streams', () => {
    const level = chalk.level;
    chalk.level = 3; // under vitest it is 0, which would strip the heading's bold
    try {
      const live = (s: string) => renderMarkdown(hideDanglingMarkers(s), 60);
      expect(live('Established:\n-')).toBe(live('Established:'));
      expect(live('Established:')).not.toContain('\u001b[1m');
    } finally {
      chalk.level = level;
    }
  });

  it('leaves balanced markers, arithmetic and list markers alone', () => {
    for (const s of ['**a** and *b* and `c`', '2 * 3 = 6', '* item', '  * nested item']) {
      expect(hideDanglingMarkers(s)).toBe(s);
    }
  });

  it('does not count stars inside a code span', () => {
    expect(hideDanglingMarkers('use `a ** b` here')).toBe('use `a ** b` here');
    expect(hideDanglingMarkers('use `**kwargs')).toBe('use **kwargs');
  });

  it('shows only the text of a link still streaming', () => {
    expect(hideDanglingMarkers('see [the docs](https://ex')).toBe('see the docs');
    expect(hideDanglingMarkers('see [the do')).toBe('see the do');
    expect(hideDanglingMarkers('see [the docs]')).toBe('see the docs');
    expect(hideDanglingMarkers('see [docs](http://x.y) now')).toBe('see [docs](http://x.y) now');
    expect(hideDanglingMarkers('read arr[i')).toBe('read arr[i');
  });

  it('only touches the last line', () => {
    expect(hideDanglingMarkers('an **odd line\nnext **one')).toBe('an **odd line\nnext one');
  });

  it('hides a fence line until its newline, at either end of the block', () => {
    const block = 'Plan:\n```ts\nxxx\n```\ndone';
    for (let i = 1; i <= block.length; i++) {
      const out = renderReasoningMarkdown(hideDanglingMarkers(block.slice(0, i)), 60);
      expect(out, JSON.stringify(block.slice(0, i))).not.toContain('`');
    }
    expect(hideDanglingMarkers('a\n``ts')).toBe('a\n');
    expect(hideDanglingMarkers('a\n```\nx\n``')).toBe('a\n```\nx\n');
  });

  it('leaves a code span that opens a line alone', () => {
    expect(hideDanglingMarkers('``a`b`` is code')).toBe('``a`b`` is code');
    expect(hideDanglingMarkers('`foo')).toBe('foo');
  });

  it('leaves the text alone inside an open fence', () => {
    const s = '```py\ndef f(**kwargs';
    expect(hideDanglingMarkers(s)).toBe(s);
  });
});

describe('renderInlineMarkdown', () => {
  it('styles inline markers without leaving raw syntax and stays single-line', () => {
    const out = renderInlineMarkdown('Add `favorites` to **PlayerState** in `src/state.ts`');
    expect(out).toContain('favorites');
    expect(out).toContain('src/state.ts');
    expect(out).not.toContain('`');
    expect(out).not.toContain('**');
    expect(out).not.toContain('\n');
  });

  it('keeps colons inside codespans', () => {
    const out = renderInlineMarkdown('read `src/a.ts:120` first');
    expect(out).toContain('src/a.ts:120');
  });

  it('leaves plain text unchanged', () => {
    expect(renderInlineMarkdown('just plain text')).toBe('just plain text');
  });
});

describe('renderMarkdown lists', () => {
  it('renders unordered bullets as • not literal *', () => {
    const out = renderMarkdown('Title:\n\n* one\n* two');
    expect(out).toContain('• one');
    expect(out).toContain('• two');
    expect(out).not.toContain('* one');
  });

  it('numbers ordered list items', () => {
    const out = renderMarkdown('Steps:\n\n1. first\n2. second\n3. third');
    expect(out).toContain('1. first');
    expect(out).toContain('2. second');
    expect(out).toContain('3. third');
    expect(out).not.toContain('* first');
  });

  it('keeps a single blank line between a paragraph and a following list', () => {
    const out = renderMarkdown('Title:\n\n* one\n* two');
    // One blank line (\n\n), not the doubled \n\n\n the old override produced.
    expect(out).toContain('Title:\n\n  • one');
    expect(out).not.toContain('\n\n\n');
  });

  it('recognizes a list even without a blank line before it', () => {
    const out = renderMarkdown('Title:\n* one\n* two');
    expect(out).toContain('• one');
    expect(out).not.toContain('* one');
  });

  it('leaves asterisks inside code blocks untouched', () => {
    const out = renderMarkdown('code:\n\n```c\nint x = 2 * 3;\n```');
    expect(out).toContain('2 * 3');
    expect(out).not.toContain('2 • 3');
  });

  it('keeps colons inside inline code within a list item', () => {
    const out = renderMarkdown('- Run `http://localhost:3000` now');
    expect(out).toContain('http://localhost:3000');
  });

  it('keeps colons inside ordered-list inline code', () => {
    const out = renderMarkdown('1. `git:status`\n2. plain');
    expect(out).toContain('git:status');
  });
});

describe('renderMarkdown links', () => {
  it('renders the link text and href, never `undefined`', () => {
    const out = renderMarkdown('see [the docs](https://example.com/docs) here');
    expect(out).not.toContain('undefined');
    expect(out).toContain('the docs');
    expect(out).toContain('https://example.com/docs');
  });

  // chalk.level is 0 under vitest (non-TTY), which strips every style — force colors on so the
  // assertions below see the escape codes.
  const savedLevel = chalk.level;
  afterEach(() => {
    chalk.level = savedLevel;
  });

  it('paints a bare URL in the link color, not dim (#397)', () => {
    chalk.level = 3;
    const out = renderMarkdown('see https://example.com/docs here');
    expect(out).toContain(chalk.hex(theme.link)('https://example.com/docs'));
    expect(out).not.toContain('\u001b[2m'); // dim, the old style
  });

  it('paints the href of a markdown link the same way', () => {
    chalk.level = 3;
    const out = renderMarkdown('see [the docs](https://example.com/docs) here');
    expect(out).toContain(chalk.hex(theme.link)('https://example.com/docs'));
    expect(out).not.toContain('\u001b[2m');
  });

  // Under vitest stdout is a pipe, so the default is the no-hyperlink branch (the assertions
  // above rely on that). FORCE_HYPERLINK=1 is supports-hyperlinks' override, re-read per render.
  it('does not underline where the terminal has no OSC 8 hyperlinks', () => {
    chalk.level = 3;
    const out = renderMarkdown('see https://example.com/docs here');
    expect(out).not.toContain('\u001b[4m');
  });

  it('underlines where the terminal takes OSC 8 hyperlinks', () => {
    chalk.level = 3;
    vi.stubEnv('FORCE_HYPERLINK', '1');
    try {
      const out = renderMarkdown('see https://example.com/docs here');
      expect(out).toContain(chalk.hex(theme.link).underline('https://example.com/docs'));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('shows only the text of a markdown link, as an OSC 8 hyperlink to the href', () => {
    chalk.level = 3;
    vi.stubEnv('FORCE_HYPERLINK', '1');
    try {
      const out = renderMarkdown('see [the docs](https://example.com/a+b) here');
      const text = chalk.hex(theme.link).underline('the docs');
      expect(out).toBe(`see \u001b]8;;https://example.com/a+b\u0007${text}\u001b]8;;\u0007 here`);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('renderMarkdown hard line breaks', () => {
  it('breaks the line on two trailing spaces', () => {
    expect(renderMarkdown('first line  \nsecond line')).toBe('first line\nsecond line');
  });

  it('breaks the line on a trailing backslash', () => {
    expect(renderMarkdown('first line\\\nsecond line')).toBe('first line\nsecond line');
  });

  it('still joins a soft break', () => {
    expect(renderMarkdown('first line \nsecond line')).toBe('first line second line');
  });
});

describe('renderMarkdown blockquotes', () => {
  it('draws a left border instead of an indent', () => {
    const out = renderMarkdown('> quoted line');
    expect(out).toBe('│ quoted line');
  });

  it('keeps the border continuous across a blank line between quoted paragraphs', () => {
    const out = renderMarkdown('> first\n>\n> second');
    expect(out).toBe('│ first\n│\n│ second');
  });

  it('stacks the bar on nested quotes', () => {
    const out = renderMarkdown('> outer\n>\n> > inner');
    expect(out).toBe('│ outer\n│\n│ │ inner');
  });

  it('separates the quote from surrounding paragraphs with one blank line', () => {
    const out = renderMarkdown('before\n\n> quote\n\nafter');
    expect(out).toBe('before\n\n│ quote\n\nafter');
  });

  it('keeps every bullet of a quoted list at the same column', () => {
    const out = renderMarkdown('> - one\n> - two');
    const [first, second] = out.split('\n');
    expect(first).toBe('│   • one');
    expect(second).toBe('│   • two');
  });

  it('draws the quote in palette greys, never dim, with code keeping its own color', () => {
    const level = chalk.level;
    chalk.level = 3;
    try {
      const out = renderMarkdown('> see `a:b` here');
      expect(out).not.toContain('\u001b[2m');
      expect(out).toContain(chalk.hex(theme.muted)('│'));
      expect(out).toContain(chalk.hex(theme.inlineCode)('a:b'));
      // The quote's grey resumes after the code span rather than falling back to the default.
      expect(out).toContain(chalk.hex(theme.secondary)(' here'));
    } finally {
      chalk.level = level;
    }
  });

  it('still runs inline renderers inside the quote', () => {
    const out = renderMarkdown('> see `a:b` and **bold**');
    expect(out).toContain('a:b');
    expect(out).toContain('bold');
    expect(out).not.toContain('**');
  });
});

describe('renderMarkdown tables', () => {
  const table = '| Flag | Default |\n| --- | --- |\n| `REIKA_WARM` | off |';

  const savedLevel = chalk.level;
  afterEach(() => {
    chalk.level = savedLevel;
  });

  it('renders header cells bold white, not cyan', () => {
    chalk.level = 3;
    const out = renderMarkdown(table);
    expect(out).toContain('\u001b[1m\u001b[37m'); // bold + white opener on the header row
    expect(out).not.toContain('\u001b[36m'); // cyan, the old header color
  });

  it('keeps the header text intact', () => {
    const out = renderMarkdown(table);
    expect(out).toContain('Flag');
    expect(out).toContain('Default');
    expect(out).toContain('REIKA_WARM');
  });

  // #439: a table laid out at its natural content width left any line past the pane for Ink
  // to wrap — which tore the borders mid-glyph.
  const wide = [
    '| File | Resolution |',
    '| --- | --- |',
    "| src/config.ts | Kept main's '8' + the \"last round IS the report round (#340)\" comment; re-added visionModel / visionBaseURL / visionApiKey below it |",
    '| .env.example | Same — main also lowered the shipped example 500→8; kept 8, vision block below it |',
  ].join('\n');

  it('fits a wide table inside the block width', () => {
    for (const line of stripAnsi(renderMarkdown(wide, 60)).split('\n')) {
      expect(line.length).toBeLessThanOrEqual(60);
    }
  });

  it('keeps every row the same width so the borders line up', () => {
    const rows = stripAnsi(renderMarkdown(wide, 60))
      .split('\n')
      .filter(line => line.length > 0);
    expect(new Set(rows.map(line => line.length)).size).toBe(1);
  });

  it('wraps the long column rather than overflowing it', () => {
    const out = stripAnsi(renderMarkdown(wide, 60));
    // The prose column continues onto further `│ … │` rows instead of running off the edge.
    expect(out.split('\n').filter(line => line.startsWith('│')).length).toBeGreaterThan(4);
    expect(out).toContain('│ Kept main');
  });

  it('leaves a table that already fits untouched', () => {
    expect(stripAnsi(renderMarkdown(table, 80))).toBe(stripAnsi(renderMarkdown(table, 120)));
  });

  it('honors column alignment', () => {
    const out = stripAnsi(
      renderMarkdown('| n | name |\n| --: | :-: |\n| 7 | ab |\n| 100 | abcdef |'),
    );
    expect(out).toContain('│   7 │   ab   │');
    expect(out).toContain('│ 100 │ abcdef │');
  });

  it('splits a word longer than its cell rather than dropping it', () => {
    const long = 'x'.repeat(80);
    const out = stripAnsi(renderMarkdown(`| k | v |\n| - | - |\n| a | ${long} |`, 40));
    expect(out.replace(/[│\s]/g, '')).toContain('a' + long);
    for (const line of out.split('\n')) expect(line.length).toBeLessThanOrEqual(40);
  });

  it('fits a table nested in a list within the block width', () => {
    const nested = `- item:\n\n  ${wide.split('\n').join('\n  ')}\n`;
    for (const line of stripAnsi(renderMarkdown(nested, 60)).split('\n')) {
      expect(line.length).toBeLessThanOrEqual(60);
    }
  });

  // A cell holding a bare `✔` measures two columns to string-width and draws in one, so padding
  // it by the measurement left the row a column short of its own borders and the right edge
  // stepped in — on the rows with a check mark in them, which is where a table of test results
  // shows it. Cells are padded by `drawnWidth` now, and the columns that costs Ink come out of
  // the fit budget.
  const ticks = [
    '| File | Result |',
    '| --- | --- |',
    '| src/ui/markdown.ts | borders square ✔ |',
    '| src/ui/Scrollback.tsx | untouched |',
  ].join('\n');

  it('draws every row of a table the same width when a cell holds a one-cell ✔', () => {
    for (const width of [30, 46, 60, 120]) {
      const rows = stripAnsi(renderMarkdown(ticks, width))
        .split('\n')
        .filter(line => line.length > 0);
      // `✔` is one column on a terminal, so code points ARE columns in these rows — and the
      // border row drawn from the same `widths` has to come out the same length as the cell rows.
      expect(new Set(rows.map(line => [...line].length)).size).toBe(1);
    }
  });

  it('keeps the slack a padded cell costs Ink inside the block width', () => {
    // Ink re-wraps any row that measures past the pane, which would tear the border it just lined
    // up — the #439 failure. Every width here is also one the table has to shrink to fit.
    for (let width = 24; width <= 80; width++) {
      for (const line of renderMarkdown(ticks, width).split('\n')) {
        expect(stringWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });
});

describe('unsupported fence languages', () => {
  // Highlighting is skipped entirely at chalk.level 0 (non-TTY test run), which
  // would make these tests vacuous — force colors on.
  const savedLevel = chalk.level;
  afterEach(() => {
    chalk.level = savedLevel;
    vi.restoreAllMocks();
  });

  it('renders an unknown language without console spam or the yellow fallback', () => {
    chalk.level = 3;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = renderMarkdown('```astro\n<button onclick={() => toggle()}>x</button>\n```');
    // highlight.js console.error()s "Could not find the language …" before
    // throwing; Ink folds that into the frame as chat spam.
    expect(consoleError).not.toHaveBeenCalled();
    expect(out).toContain('toggle()');
    expect(out).not.toContain('[33m');
  });

  it('highlightCode falls back to plaintext for unknown languages without console spam', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = highlightCode('const x = 1;', 'astro');
    expect(consoleError).not.toHaveBeenCalled();
    expect(out).toContain('const x = 1;');
  });

  it('resolveLanguage keeps supported names, rewrites unknown and missing ones to plaintext', () => {
    expect(resolveLanguage('ts')).toBe('ts');
    expect(resolveLanguage('astro')).toBe('plaintext');
    expect(resolveLanguage('')).toBe('plaintext');
    expect(resolveLanguage(undefined)).toBe('plaintext');
  });

  it('leaves an unlabeled fence plain rather than guessing a language', () => {
    chalk.level = 3;
    expect(renderMarkdown('```\nSELECT * FROM t;\n```')).toBe('SELECT * FROM t;');
  });
});

// Issue #154, fourth surface. A model answering about Go or a Makefile emits tab-indented code
// fences, and a renderer passes tabs straight through. Ink measures a tab as zero columns and
// the terminal draws it as eight, so the live block's row budget — the guard that keeps the
// dynamic frame under the viewport height — undercounts exactly the lines that are widest.
describe('markdown terminal-unsafe characters', () => {
  const TAB = '\t';

  it('flattens tabs inside a code fence', () => {
    const md = ['```go', 'func main() {', `${TAB}if ok {`, `${TAB}${TAB}run()`, '}', '```'].join(
      '\n',
    );
    const out = renderMarkdown(md);
    expect(out).not.toContain(TAB);
    expect(out).toContain('run()');
  });

  it('keeps code-fence indentation proportional after flattening', () => {
    const md = ['```go', `${TAB}one`, `${TAB}${TAB}two`, '```'].join('\n');
    const lines = renderMarkdown(md).split('\n');
    const one = lines.find(l => l.includes('one'))!;
    const two = lines.find(l => l.includes('two'))!;
    expect(two.indexOf('two')).toBeGreaterThan(one.indexOf('one'));
  });

  it('flattens tabs in reasoning text', () => {
    expect(renderReasoningMarkdown(`plan:${TAB}step one`, 60)).not.toContain(TAB);
  });

  it('leaves ordinary prose unchanged', () => {
    expect(renderMarkdown('Just a **sentence** with `code`.')).toContain('sentence');
  });
});

// Every rendered line has to fit the App's content width (columns minus the paddingX gutter),
// or Ink hard-wraps the last word onto a row of its own. Lists were the exposure: tight items
// kept the model's own soft line breaks unreflowed and then took the list tab, loose items
// were reflowed at the full width and then indented by tab + marker.
describe('renderMarkdown wraps to the content width', () => {
  const COLS = 60;
  const CONTENT = COLS - 2;
  const setColumns = (value: number | undefined) =>
    Object.defineProperty(process.stdout, 'columns', { value, configurable: true });
  const prev = process.stdout.columns;
  afterEach(() => setColumns(prev));

  const widths = (out: string) => out.split('\n').map(l => l.length);
  const LONG = 'the quick brown fox jumps over the lazy dog again and again and again';

  it('reflows a tight list item across the model’s own soft line breaks', () => {
    setColumns(COLS);
    // A model that hard-wraps its prose at the pane width, plus the list tab, overflowed by two.
    const line = 'Guinness World Record: In 2011, they were recognized for the';
    const out = renderMarkdown(`7. ${line}\n   most followers at the time.\n8. next item`);
    expect(Math.max(...widths(out))).toBeLessThanOrEqual(CONTENT);
    expect(out).not.toContain('the\n'); // the model's own break is gone
    expect(out).toContain('  8. next item');
  });

  it('keeps every line of a loose list inside the content width', () => {
    setColumns(COLS);
    const out = renderMarkdown(`- ${LONG}\n\n- ${LONG}`);
    expect(Math.max(...widths(out))).toBeLessThanOrEqual(CONTENT);
  });

  it('hangs continuation lines under the item text', () => {
    setColumns(COLS);
    const [first, second] = renderMarkdown(`10. ${LONG}`).split('\n');
    expect(first.startsWith('  10. ')).toBe(true);
    expect(second.startsWith('      ')).toBe(true);
    expect(second.charAt(6)).not.toBe(' ');
  });

  it('puts a nested list on its own lines, narrower still', () => {
    setColumns(COLS);
    const out = renderMarkdown(`- parent\n  - ${LONG}\n- sibling`);
    const lines = out.split('\n');
    expect(lines[0]).toBe('  • parent');
    expect(lines[1].startsWith('    • ')).toBe(true);
    expect(Math.max(...widths(out))).toBeLessThanOrEqual(CONTENT);
    expect(lines.at(-1)).toBe('  • sibling');
  });

  it('accounts for the blockquote bar', () => {
    setColumns(COLS);
    const out = renderMarkdown(`> ${LONG}`);
    expect(Math.max(...widths(out))).toBeLessThanOrEqual(CONTENT);
    expect(out.split('\n').every(l => l.startsWith('│ '))).toBe(true);
  });

  it('reads the terminal width at render time, not import time', () => {
    setColumns(COLS);
    const narrow = Math.max(...widths(renderMarkdown(LONG)));
    setColumns(120);
    const wide = Math.max(...widths(renderMarkdown(LONG)));
    expect(narrow).toBeLessThanOrEqual(CONTENT);
    expect(wide).toBe(LONG.length);
  });

  // #431: a nested row (subagent reply, compaction note) is narrower than the terminal-derived
  // default, and a caller that knows its block's width passes it. Paragraphs and list bodies
  // both wrap to it; the list's own tab and marker still come out of the same columns.
  it('wraps to an explicit width instead of the terminal’s', () => {
    setColumns(120);
    const NESTED = CONTENT - 4;
    const prose = renderMarkdown(`${LONG} ${LONG}`, NESTED);
    expect(Math.max(...widths(prose))).toBeLessThanOrEqual(NESTED);
    expect(Math.max(...widths(prose))).toBeGreaterThan(NESTED - 12); // wrapped there, not narrower
    const list = renderMarkdown(`- ${LONG} ${LONG}\n- ${LONG}`, NESTED);
    expect(Math.max(...widths(list))).toBeLessThanOrEqual(NESTED);
    expect(list.split('\n')[1].startsWith('    ')).toBe(true);
  });

  it('falls back to the terminal width when no width is given', () => {
    setColumns(COLS);
    expect(renderMarkdown(LONG)).toBe(renderMarkdown(LONG, CONTENT));
  });
});

describe('renderMarkdown inline code that wraps', () => {
  const savedLevel = chalk.level;
  afterEach(() => {
    chalk.level = savedLevel;
  });

  // wrap-ansi re-opens a named color at a break but not a hex one, so a wrapped code span drew
  // its first row in the code color and the rest as plain prose.
  it('keeps the code color on every row the span wraps onto', () => {
    chalk.level = 3;
    const open = chalk.hex(theme.inlineCode)('x').split('x')[0];
    const out = renderMarkdown(
      'errors: `src/ui/Approval.tsx:263 TS2345: Argument of type Span is not assignable to string` end',
      30,
    );
    const rows = out.split('\n');
    expect(rows.length).toBeGreaterThan(2);
    for (const row of rows.slice(1, -1)) expect(row.startsWith(open)).toBe(true);
    expect(stripAnsi(rows[1]).startsWith(' ')).toBe(false);
  });
});

// A fence used to reach Ink unwrapped: wrap-ansi re-opens only the innermost style and no hex color
// at a break, so a comment went italic-only and a string went plain from its second row on.
describe('code fence wrapping', () => {
  const level = chalk.level;
  afterEach(() => {
    chalk.level = level;
  });
  const gray = '\x1b[38;2;127;132;142m';
  const green = '\x1b[38;2;159;212;159m';
  const words = 'one two three four five six seven eight nine ten eleven twelve thirteen';

  it('keeps a comment and a string colored on every row', () => {
    chalk.level = 3;
    const out = renderMarkdown(`\`\`\`ts\n// ${words}\nconst s = "${words}";\n\`\`\``, 30);
    const rows = out.split('\n');
    const comment = rows.filter(r => r.includes(gray));
    const string = rows.filter(r => r.includes(green));
    expect(comment.length).toBeGreaterThan(1);
    expect(string.length).toBeGreaterThan(1);
    expect(comment.length + string.length).toBe(rows.length);
    for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(30);
  });

  it('keeps a multi-line comment colored past its wrapped rows', () => {
    chalk.level = 3;
    const rows = renderMarkdown(`\`\`\`ts\n/* ${words}\n   ${words} */\n\`\`\``, 30).split('\n');
    for (const row of rows) expect(row).toContain(gray);
  });

  it('fits a fence to the column of the list that holds it', () => {
    const md = `- item\n\n  \`\`\`ts\n  const s = "${words}";\n  \`\`\``;
    const rows = stripAnsi(renderMarkdown(md, 30)).split('\n').slice(2);
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(row.startsWith('    ')).toBe(true);
      expect(row.length).toBeLessThanOrEqual(30);
    }
  });

  it('keeps a line’s indent and drops only the space a break landed on', () => {
    const fills = `    ${'a'.repeat(16)}`;
    const rows = renderMarkdown(`\`\`\`\n${fills} bbbb\n\`\`\``, 20).split('\n');
    expect(rows).toEqual([fills, 'bbbb']);
  });

  it('breaks a token with no space in it', () => {
    const rows = renderMarkdown(`\`\`\`\n${'x'.repeat(50)}\n\`\`\``, 20).split('\n');
    expect(rows.map(r => r.length)).toEqual([20, 20, 10]);
  });
});

describe('openFenceBefore', () => {
  it('finds the fence still open at the cut', () => {
    const text = 'a\n```ts title="x"\ncode\ncode';
    expect(openFenceBefore(text, text.lastIndexOf('code'))).toBe('```ts title="x"');
  });

  it('finds nothing past a closed fence', () => {
    const text = '```ts\ncode\n```\nprose';
    expect(openFenceBefore(text, text.length)).toBe('');
  });

  it('is not closed by a shorter run, another marker, or a line with an info string', () => {
    expect(openFenceBefore('````md\n```\n~~~~\n````ts\n', 22)).toBe('````md');
  });

  it('closes on a longer run of the same marker', () => {
    expect(openFenceBefore('```\ncode\n`````\n', 15)).toBe('');
  });
});
