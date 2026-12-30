import chalk from 'chalk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderMarkdown, renderReasoningMarkdown } from '../ui/markdown.js';
import { completeLiveMarkdown, supplyTableDelimiters } from './livemarkdown.js';

// Every visible character with the SGR codes it was drawn under, so a restyle counts as a change.
function drawnCells(rendered: string): string[] {
  const cells: string[] = [];
  let style: string[] = [];
  // eslint-disable-next-line no-control-regex
  for (const [, link, sgr, ch] of rendered.matchAll(
    /\u001b\]8;;([^\u0007]*)\u0007|\u001b\[([\d;]*)m|([\s\S])/gu,
  )) {
    if (link !== undefined) continue;
    if (sgr !== undefined) {
      const closes = { '22': /^[12]$/, '23': /^3$/, '24': /^4$/, '39': /^(38|3\d$|9\d$)/ }[sgr];
      style = closes ? style.filter(s => !closes.test(s)) : [...style, sgr];
    } else if (ch!.trim()) {
      cells.push(`${ch}${style.toSorted().join('|')}`);
    }
  }
  return cells;
}

describe('completeLiveMarkdown while streaming', () => {
  const level = chalk.level;
  beforeEach(() => {
    chalk.level = 3; // 0 under vitest, where a restyle would be invisible
  });
  afterEach(() => {
    chalk.level = level;
  });

  // Known exceptions, left out: a table's columns widen, a link and a bare URL take their colour
  // once recognised, and a code block's keywords colour as each word completes.
  it.each([
    ['bold', 'Some **bold phrase** after.\n'],
    ['italic', 'Some *italic phrase* after.\n'],
    ['underscores', 'Some __bold__ and _italic words_ after.\n'],
    ['bold italic', 'Some ***both at once*** after.\n'],
    ['strikethrough', 'This is ~~struck out~~ now.\n'],
    ['inline code', 'Call `render(**kwargs)` then stop.\n'],
    ['code opening on a space', 'The chip is ` · 12s` here.\n'],
    ['double backticks', 'Use ``a`b`` here.\n'],
    ['code inside bold', '**bold with `code` inside** done.\n'],
    ['bold inside italic', '*one **two** three* done.\n'],
    ['bold across a line break', 'A **bold phrase that\nwraps a line** end.\n'],
    ['heading', 'Intro.\n\n## A `coded` heading\n\nBody.\n'],
    ['list under a paragraph', 'Items:\n- **one**: a\n- `two`: b\n  - nested *c*\n'],
    ['ordered list', 'Steps:\n1. first\n2. second\n'],
    ['task list', '- [ ] todo one\n- [x] done two\n'],
    ['quote', '> quoted **line**\n> second\n\nafter\n'],
    ['rule', 'above\n\n---\n\nbelow\n'],
    ['plain fence', 'Look:\n\n```\na **b `c\n```\n\nDone.\n'],
    ['literal markers', 'Run src/*.ts, 2 * 3, ~5, snake_case and a_b_c here.\n'],
    ['entity', 'a &amp; b\n'],
    ['inline math', 'So \\(x_i^2 * y_j\\) and **bold \\(a^*\\) end** here.\n'],
    ['display math', 'So:\n\\[\nx = 1\n- \\frac{a}{b}\n\\]\n\nThen.\n'],
    ['dollar math', 'So:\n\n$$\nx_1 = 2\n$$\n\nThen.\n'],
    ['single-dollar math', 'So $s^2 = \\frac{a_i}{b}$ and $x$, or $2^{10}$ here.\n'],
    ['math fence', 'So:\n\n```math\nx_1 = 2\n```\n\nThen.\n'],
    ['prices and variables', 'From $5 to $10, $HOME and $PATH, pid $$ here.\n'],
  ])('never changes what is already drawn: %s', (_, source) => {
    let drawn: string[] = [];
    for (let end = 1; end <= source.length; end++) {
      const next = drawnCells(renderMarkdown(completeLiveMarkdown(source.slice(0, end)), 60));
      expect(next.slice(0, drawn.length), JSON.stringify(source.slice(0, end))).toEqual(drawn);
      drawn = next;
    }
    expect(drawn).toEqual(drawnCells(renderMarkdown(source, 60)));
  });
});

describe('completeLiveMarkdown', () => {
  it('closes what is open, before a trailing space', () => {
    expect(completeLiveMarkdown('check **the loo')).toBe('check **the loo**');
    expect(completeLiveMarkdown('check **the ')).toBe('check **the** ');
    expect(completeLiveMarkdown('**a *b `c')).toBe('**a *b `c`***');
    expect(completeLiveMarkdown('*a **b**')).toBe('*a **b***');
  });

  it('holds back only a marker that is still ambiguous', () => {
    expect(completeLiveMarkdown('check **')).toBe('check ');
    expect(completeLiveMarkdown('**bold*')).toBe('**bold**');
    expect(completeLiveMarkdown('para\n-')).toBe('para\n');
    expect(completeLiveMarkdown('para\n- **')).toBe('para\n');
    expect(completeLiveMarkdown('a\n``ts')).toBe('a\n');
  });

  it('leaves finished and literal text alone', () => {
    for (const s of ['**a** and *b* and `c`', '2 * 3 = 6', '* item', 'read arr[i', 'src/*.ts x'])
      expect(completeLiveMarkdown(s)).toBe(s);
  });

  it('shows only the text of a link still streaming', () => {
    expect(completeLiveMarkdown('see [the do')).toBe('see the do');
    expect(completeLiveMarkdown('see [the docs](https://ex')).toBe('see the docs');
    expect(completeLiveMarkdown('see [**the do')).toBe('see **the do**');
    expect(completeLiveMarkdown('see [docs](http://x.y) now')).toBe('see [docs](http://x.y) now');
  });

  it('hides math until it closes, but not prose behind an opener that is not math', () => {
    expect(completeLiveMarkdown('so \\(x_i + ')).toBe('so ');
    expect(completeLiveMarkdown('**so** \\(x_i\\) an')).toBe('**so** \\(x_i\\) an');
    expect(completeLiveMarkdown('see \\[the docs for')).toBe('see \\[the docs for');
    expect(completeLiveMarkdown('pid $$ is the shell')).toBe('pid $$ is the shell');
    expect(completeLiveMarkdown('it costs $5 and')).toBe('it costs $5 and');
    expect(completeLiveMarkdown('set $HOME')).toBe('set $HOME');
    expect(completeLiveMarkdown('| 1 | $5 | 6 | 7 | 8 | 9')).toContain('$5');
    expect(completeLiveMarkdown('so $\\frac{a}{b')).toBe('so ');
    const long = `\\(${'x + '.repeat(80)}`;
    expect(completeLiveMarkdown(long)).not.toBe('');
  });

  it('never adds to code', () => {
    for (const s of ['```py\ndef f(**kwargs', '- x\n\n    ```py\n    f(**k', 'a\n\n    f(**kwargs'])
      expect(completeLiveMarkdown(s)).toBe(s);
  });

  it('draws a table from its header row and never as raw pipes', () => {
    const table = '| Name | **Val** |\n| --- | --- |\n| a | `one` |\n';
    for (let end = 3; end <= table.length; end++) {
      const out = renderMarkdown(completeLiveMarkdown(table.slice(0, end)), 60);
      expect(out, JSON.stringify(table.slice(0, end))).toMatch(/^\S*┌/);
      expect(out).not.toMatch(/[|*`]/);
    }
  });
});

describe('supplyTableDelimiters', () => {
  const rows = '| Directive | Meaning |\n| `max-age=N` | fresh for N |\n| no-store | never |';

  it('draws a thought table written without its delimiter row, at every step of the stream', () => {
    for (let end = 3; end <= rows.length; end++) {
      const out = renderReasoningMarkdown(completeLiveMarkdown(rows.slice(0, end)), 60);
      expect(out, JSON.stringify(rows.slice(0, end))).toMatch(/^┌/);
      expect(out).not.toMatch(/[|`]/);
    }
    expect(renderReasoningMarkdown(`Table:\n${rows}\n\nThen.`, 60)).toContain('│ no-store');
  });

  it('gives the page the same table when it runs before the stream is completed', () => {
    for (let end = 3; end <= rows.length; end++) {
      const source = completeLiveMarkdown(supplyTableDelimiters(rows.slice(0, end)));
      expect(renderMarkdown(source, 60), JSON.stringify(rows.slice(0, end))).toMatch(/^┌/);
    }
  });

  it('leaves a complete table, one still sending its delimiter, a lone row and code alone', () => {
    for (const s of [
      '| a | b |\n|---|---|\n| c | d |',
      '| a | b |\n| -',
      'x\n| a | b |\ny',
      '```\n| a | b |\n| c | d |\n```',
      '|x| is the length\n|y| too',
    ])
      expect(supplyTableDelimiters(s)).toBe(s);
  });
});
