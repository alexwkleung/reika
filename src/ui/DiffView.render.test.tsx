import chalk from 'chalk';
import React from 'react';
import { render } from 'ink-testing-library';
import stripAnsi from 'strip-ansi';
import stringWidth from 'string-width';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DiffView } from './DiffView.js';
import { highlightCode } from './highlight.js';
import { drawnWidth } from './termtext.js';

const savedLevel = chalk.level;
afterEach(() => {
  chalk.level = savedLevel;
});

const frameFor = (diff: string) =>
  render(<DiffView diff={diff} path="a.txt" maxWidth={60} />).lastFrame() ?? '';

describe('DiffView on a 16-color terminal', () => {
  // Downsampled, both row tints land on black and the markers on cyan/white: the two sides read
  // the same. The side has to be carried by named red and green instead.
  it('tells added from removed rows by named color, without a black row tint', () => {
    chalk.level = 1;
    const frame = frameFor('- old words here\n+ new words here');
    const [removed, added] = frame.split('\n').filter(l => /^[+-] /.test(stripAnsi(l)));
    expect(removed).toContain('\x1b[31m');
    expect(added).toContain('\x1b[32m');
    expect(frame).not.toContain('\x1b[40m');
    expect(frame).toContain('\x1b[41m'); // the changed word
    expect(frame).toContain('\x1b[42m');
  });

  it('keeps the tinted rows at full color', () => {
    chalk.level = 3;
    expect(frameFor('- old\n+ new')).toContain('\x1b[48;2;');
  });
});

// A changed line holding a glyph the terminal draws in ONE cell and string-width spends TWO on
// (`✔`, `⚠`, `⏺` — `drawnWidth`, termtext.ts) used to come out of the pad a column short per
// glyph, so the block's right edge stepped in on exactly those rows. Padding by the drawn width
// makes such a row MEASURE wider than it draws, and Ink re-wraps what runs past the width it was
// given — the pad landed on a row of its own under the block (#439). The row box is handed that
// ink width as slack instead, so the full-width pad survives Ink's layout.
describe('DiffView rows carrying a pictograph the terminal draws narrow', () => {
  const drawn = (row: string): number => drawnWidth(stripAnsi(row));
  // Every glyph here is one the terminal draws in one cell: a check mark, a warning sign, and the
  // record glyph in both presentations. `✓` (U+2713) is not an emoji at all and is the control.
  const GLYPHS = ['✔', '⚠', '⏺', '\u23FA\uFE0E', '✓'];

  it('pads each one to the same width as a row of plain text', () => {
    chalk.level = 3;
    for (const glyph of GLYPHS) {
      const frame = frameFor(
        ['  before', `- done ${glyph} ok`, `+ done ${glyph} ok`, '  after'].join('\n'),
      );
      const changed = frame.split('\n').filter(l => stripAnsi(l).includes(`done ${glyph} ok`));
      expect(changed).toHaveLength(2);
      for (const row of changed) expect(drawn(row)).toBe(60);
    }
  });

  // The row is allowed to MEASURE a column wider than it draws — that is what lets the pad reach
  // the full width — so what this pins is that contract, not the tear: Ink's re-wrap of an
  // over-wide row only bites where the diff sits inside a width-bounded block, which the Scrollback
  // test ('keeps a row holding a one-cell pictograph padded and untorn') reproduces.
  it('measures one column wider than it draws, so the pad can fill', () => {
    chalk.level = 3;
    const changed = frameFor(['  before', '+ done ✔ ok', '  after'].join('\n'))
      .split('\n')
      .find(l => stripAnsi(l).includes('done ✔ ok'))!;
    expect(stringWidth(stripAnsi(changed))).toBe(61); // ink
    expect(drawn(changed)).toBe(60); // and what the screen spends
  });
});

// A comment is gray then italic, and wrap-ansi re-opened only the italic on each continuation row,
// so a wrapped comment turned the default foreground after its first row (#852).
describe('DiffView wrapping a syntax-highlighted comment', () => {
  it('keeps the comment color on every row it wraps onto', () => {
    chalk.level = 3;
    const comment = '// a comment long enough to wrap across several rows of the diff view';
    const frame = render(
      <DiffView
        diff={['  before', `+ ${comment}`, `  ${comment}`].join('\n')}
        path="a.ts"
        maxWidth={30}
      />,
    ).lastFrame()!;
    const rows = frame.split('\n').filter(l => /comment|rows|diff|wrap|several/.test(stripAnsi(l)));
    expect(rows.length).toBeGreaterThan(4);
    for (const row of rows) expect(row).toContain('\x1b[38;2;127;132;142m');
  });
});

// A changed word inside a comment splits the line into parts, and each unchanged part used to be
// highlighted on its own: a run from the middle of the comment has no `//`, so it came out in the
// default color, on the first row as well as the wrapped ones (#852).
describe('DiffView highlighting a changed word inside a comment', () => {
  it('keeps the comment color on the unchanged text after the changed word', () => {
    chalk.level = 3;
    const frame = render(
      <DiffView
        diff={[
          '- // above the question, the options and the hint, and the hint - then the input and status bar',
          '+ // above the question, the options and the hint - then the input and status bar',
        ].join('\n')}
        path="a.ts"
        maxWidth={40}
      />,
    ).lastFrame()!;
    const rows = frame.split('\n').filter(l => /then|status|input/.test(stripAnsi(l)));
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      const before = row.slice(0, row.search(/then|status|input/));
      const fg = before.match(/\x1b\[(?:38;[0-9;]+|39)m/g) ?? [];
      expect(fg.at(-1)).toBe('\x1b[38;2;127;132;142m');
    }
  });
});

// #642: a hunk is highlighted per version of the file, so a construct that spans rows keeps its
// scope on the rows after the first. Every colour here is read off `highlightCode` AFTER the level
// is set: built at collection time, chalk is at level 0 under vitest and they would all be ''.
describe('DiffView highlights a hunk per version of the file (#642)', () => {
  type Cell = { ch: string; fg?: string; italic: boolean };
  // The foreground and italic in force at each visible character of a frame row.
  const cells = (row: string): Cell[] => {
    const out: Cell[] = [];
    let fg: string | undefined;
    let italic = false;
    for (const m of row.matchAll(/\x1b\[([0-9;]*)m|([^\x1b])/gu)) {
      if (m[2] !== undefined) {
        out.push({ ch: m[2], fg, italic });
        continue;
      }
      const p = m[1].split(';').map(Number);
      for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === 38 || c === 48) {
          if (c === 38) fg = p.slice(i, i + (p[i + 1] === 2 ? 5 : 3)).join(';');
          i += p[i + 1] === 2 ? 4 : 2;
        } else if (c === 39) fg = undefined;
        else if (c === 0) [fg, italic] = [undefined, false];
        else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) fg = String(c);
        else if (c === 3) italic = true;
        else if (c === 23) italic = false;
      }
    }
    return out;
  };
  // The cells of the first occurrence of `text` in the frame's row containing `rowText`.
  const at = (frame: string, rowText: string, text: string): Cell[] => {
    const row = frame.split('\n').find(r => stripAnsi(r).includes(rowText));
    if (row === undefined) throw new Error(`no row with ${rowText}`);
    const c = cells(row);
    const i = c
      .map(x => x.ch)
      .join('')
      .indexOf(
        text,
        c
          .map(x => x.ch)
          .join('')
          .indexOf(rowText),
      );
    return c.slice(i, i + text.length);
  };
  const fgOf = (painted: string) => cells(painted)[0]?.fg;
  const render64 = (diff: string, path = 'a.ts') =>
    render(<DiffView diff={diff} path={path} maxWidth={64} />).lastFrame() ?? '';

  let KEYWORD: string | undefined;
  let COMMENT: string | undefined;
  let STRING: string | undefined;
  beforeEach(() => {
    chalk.level = 3;
    KEYWORD = fgOf(highlightCode('const', 'ts'));
    COMMENT = fgOf(highlightCode('// x', 'ts'));
    STRING = fgOf(highlightCode('"x"', 'ts'));
    expect(new Set([KEYWORD, COMMENT, STRING, undefined]).size).toBe(4);
  });

  it('keeps a block comment and a template literal on their continuation rows', () => {
    const frame = render64(
      [
        '+ /* note',
        '+    still the comment */',
        '+ const s = `one',
        '+ two words',
        '+ three`;',
      ].join('\n'),
    );
    for (const cell of at(frame, 'still the comment', 'still')) {
      expect(cell).toMatchObject({ fg: COMMENT, italic: true });
    }
    for (const cell of at(frame, 'two words', 'two words')) expect(cell.fg).toBe(STRING);
    expect(at(frame, 'const s', 'const')[0].fg).toBe(KEYWORD);
  });

  it('never carries a scope from the removed side into the added side', () => {
    const frame = render64(['- /* left open', '- still removed', '+ const x = 1;'].join('\n'));
    expect(at(frame, 'still removed', 'still')[0].fg).toBe(COMMENT);
    for (const cell of at(frame, 'const x', 'const')) expect(cell.fg).toBe(KEYWORD);
  });

  it('carries a construct opened on a context row into both the removed and the added rows', () => {
    const frame = render64(
      ['  /*', '- gone line here', '+ kept line here', '+ another kept line', '  */'].join('\n'),
    );
    expect(at(frame, 'gone line here', 'here')[0].fg).toBe(COMMENT);
    expect(at(frame, 'kept line here', 'here')[0].fg).toBe(COMMENT);
    expect(at(frame, 'another kept line', 'another')[0].fg).toBe(COMMENT);
  });

  it('shows the new version reading of a context row below a change', () => {
    // The removed side opened a comment the added side did not: the context row is code.
    const frame = render64(['- /* opened here', '+ let y = 0;', '  const z = 2;'].join('\n'));
    expect(at(frame, 'const z', 'const')[0].fg).toBe(KEYWORD);
  });

  it('leaves the unchanged text of a paired line in its own colour, not the token before it', () => {
    const frame = render64(['- const a = 1; foo(bar);', '+ const a = 2; foo(bar);'].join('\n'));
    for (const rowText of ['const a = 1;', 'const a = 2;']) {
      expect(at(frame, rowText, 'const')[0].fg).toBe(KEYWORD);
      for (const text of ['a =', 'bar', ');']) {
        for (const cell of at(frame, rowText, text)) expect(cell.fg).toBeUndefined();
      }
    }
  });

  it('keeps a JSDoc tag italic inside the block comment around it', () => {
    const frame = render64(['+ /**', '+  * @param x the thing', '+  */'].join('\n'));
    for (const cell of at(frame, '@param x', '@param x the thing')) expect(cell.italic).toBe(true);
  });

  it('keeps a hunk that starts inside a string from painting the code after it', () => {
    // The context reaches into a template literal: its closing backtick reads as an opening one.
    const frame = render64(
      ['  still inside the template', '  `;', '+ const x = 1;', "+ let y = 'two';"].join('\n'),
    );
    expect(at(frame, 'const x', 'const')[0].fg).toBe(KEYWORD);
    expect(at(frame, 'let y', "'two'")[0].fg).toBe(STRING);
  });

  it('does not pair apostrophes in prose across rows', () => {
    const frame = render64(
      ["  it's prose the hunk", '  starts inside of', "  and that's all", '+ const z = 3;'].join(
        '\n',
      ),
    );
    for (const cell of at(frame, 'starts inside of', 'starts')) expect(cell.fg).not.toBe(STRING);
    expect(at(frame, 'const z', 'const')[0].fg).toBe(KEYWORD);
  });

  it('colours the tags of a JSX element the hunk ends inside', () => {
    // highlight.js hands JSX to its xml grammar only when the element closes; one left open at
    // the end of the hunk, with a tag inside it open too, came out unpainted from its first tag
    // down.
    const NAME = fgOf(stripLead(highlightCode('<Text>', 'xml')));
    const frame = render64(
      [
        '  return (',
        '-   <Box flexDirection="column">',
        '+   <Box flexDirection="row">',
        '      <Text wrap="wrap">',
        '        <Text color={theme.muted}>x</Text>',
      ].join('\n'),
      'a.tsx',
    );
    expect(at(frame, '<Text color', 'Text')[0].fg).toBe(NAME);
  });
});

// The first painted character's cells, skipping the `<` a tag opens with.
function stripLead(painted: string): string {
  return painted.replace(/^((?:\x1b\[[0-9;]*m)*)</, '$1');
}
