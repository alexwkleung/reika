import { describe, expect, it } from 'vitest';
import {
  diffVersionRuns,
  highlightDiffRows,
  rowOfOffset,
  runEndCut,
  tokenizeRuns,
  type EndMode,
  type RunTokens,
  type ScopeTree,
} from './coderuns.js';
import { assignLineNumbers, parseDiffBlocks } from './diffrows.js';

const rowsOf = (diff: string) => assignLineNumbers(parseDiffBlocks(diff.split('\n')), 1).lines;

describe('diffVersionRuns', () => {
  it('puts context in both versions, removed rows in the old one and added rows in the new one', () => {
    const rows = rowsOf(['  a', '- b', '- c', '+ d', '  e', '+ f'].join('\n'));
    expect(diffVersionRuns(rows)).toEqual({ old: [0, 1, 2, 4], new: [0, 3, 4, 5] });
  });
});

describe('highlightDiffRows', () => {
  // Tags each row with the run it was painted in, so the test reads which version each row took.
  const tagRuns = (rows: ReturnType<typeof rowsOf>) => {
    const runs: string[][] = [];
    const painted = highlightDiffRows(rows, lines => {
      runs.push(lines);
      return lines.map(line => `${runs.length}:${line}`);
    });
    return { runs, painted };
  };

  it('takes a removed row from the old run and an added or context row from the new one', () => {
    const { runs, painted } = tagRuns(rowsOf(['  a', '- b', '+ c', '  d'].join('\n')));
    expect(runs).toEqual([
      ['a', 'b', 'd'],
      ['a', 'c', 'd'],
    ]);
    expect(painted).toEqual(['2:a', '1:b', '2:c', '2:d']);
  });

  it('runs no old version when nothing was removed', () => {
    const { runs, painted } = tagRuns(rowsOf(['+ a', '+ b'].join('\n')));
    expect(runs).toEqual([['a', 'b']]);
    expect(painted).toEqual(['1:a', '1:b']);
  });
});

describe('tokenizeRuns', () => {
  const single = (line: string) => `single:${line}`;
  const lines = ['a', 'b', 'c', 'd'];

  it('keeps a whole run the tokenizer accepts', () => {
    const calls: string[][] = [];
    const out = tokenizeRuns(
      lines,
      run => {
        calls.push(run);
        return { rows: run.map(l => `run:${l}`) };
      },
      single,
    );
    expect(out).toEqual(['run:a', 'run:b', 'run:c', 'run:d']);
    expect(calls).toHaveLength(1);
  });

  it('keeps the rows up to an unsafe opener and starts over on the row after it', () => {
    const calls: string[][] = [];
    const out = tokenizeRuns(
      lines,
      run => {
        calls.push(run);
        // The first run leaves a scope open from its second row; the restart closes everything.
        return calls.length === 1
          ? { rows: run.map(l => `first:${l}`), unsafeOpenAt: 1 }
          : { rows: run.map(l => `second:${l}`) };
      },
      single,
    );
    expect(calls).toEqual([lines, ['c', 'd']]);
    expect(out).toEqual(['first:a', 'first:b', 'second:c', 'second:d']);
  });

  it('keeps a scope opened on the last row, which spans nothing', () => {
    const out = tokenizeRuns(
      lines,
      run => ({ rows: run.map(l => `run:${l}`), unsafeOpenAt: run.length - 1 }),
      single,
    );
    expect(out).toEqual(['run:a', 'run:b', 'run:c', 'run:d']);
  });

  it('retokenizes the rows above a broken one, paints that row alone and resumes below it', () => {
    const calls: string[][] = [];
    const out = tokenizeRuns(
      lines,
      (run): RunTokens<string> => {
        calls.push(run);
        if (run.includes('c') && run.length > 1) return { brokeAt: run.indexOf('c') };
        return { rows: run.map(l => `run:${l}`) };
      },
      single,
    );
    expect(calls).toEqual([lines, ['a', 'b'], ['d']]);
    expect(out).toEqual(['run:a', 'run:b', 'single:c', 'run:d']);
  });

  it('paints a row broken at the start of its run alone', () => {
    const out = tokenizeRuns(
      lines,
      (run): RunTokens<string> =>
        run[0] === 'a' ? { brokeAt: 0 } : { rows: run.map(l => `run:${l}`) },
      single,
    );
    expect(out).toEqual(['single:a', 'run:b', 'run:c', 'run:d']);
  });

  it('falls back to single lines when the tokenizer gives up or miscounts', () => {
    expect(tokenizeRuns(lines, () => null, single)).toEqual(lines.map(single));
    expect(tokenizeRuns(lines, () => ({ rows: ['x'] }), single)).toEqual(lines.map(single));
  });

  it('stops restarting after a bounded number of tokenizer calls', () => {
    const many = Array.from({ length: 100 }, (_, i) => `l${i}`);
    let calls = 0;
    const out = tokenizeRuns(
      many,
      run => {
        calls++;
        return { rows: run.map(l => `run:${l}`), unsafeOpenAt: 0 };
      },
      single,
    );
    expect(calls).toBeLessThan(30);
    expect(out).toHaveLength(100);
    expect(out[0]).toBe('run:l0');
    expect(out.at(-1)).toBe('single:l99');
  });
});

describe('runEndCut', () => {
  const language: EndMode = {};
  const mode = (scope: unknown, parent: EndMode, extra: Partial<EndMode> = {}): EndMode => ({
    scope,
    parent,
    ...extra,
  });

  it('reports nothing for a run that closed everything', () => {
    const root: ScopeTree = { children: [{ scope: 'keyword', children: ['const'] }, ' a'] };
    expect(runEndCut(language, root, 'const a')).toEqual({});
  });

  it('reports the row a still-open string began on', () => {
    const code = 'a\n`b\nc';
    const root: ScopeTree = { children: ['a\n', { scope: 'string', children: ['`b\nc'] }] };
    expect(runEndCut(mode('string', language), root, code)).toEqual({ unsafeOpenAt: 1 });
  });

  it('lets a comment, and what is inside one, stay open', () => {
    const code = '/* a\nb';
    const root: ScopeTree = {
      children: [{ scope: 'comment', children: ['/* a\n', { scope: 'doctag', children: ['b'] }] }],
    };
    const comment = mode('comment', language);
    expect(runEndCut(mode('doctag', comment), root, code)).toEqual({});
  });

  it('reports the row an unclosed embedded language began on as broken', () => {
    // JSX: the embedded `xml` mode with a skip mode under it, its text handed over in one piece.
    const code = 'return (\n  <Box>\n    <Text>';
    const root: ScopeTree = {
      children: [{ scope: 'keyword', children: ['return'] }, ' (\n  ', '<Box>\n    <Text>'],
    };
    const embed = mode(undefined, language, { subLanguage: 'xml' });
    expect(runEndCut(mode(undefined, embed), root, code)).toEqual({ brokeAt: 1 });
  });
});

describe('rowOfOffset', () => {
  it('counts the line breaks before an offset', () => {
    expect(rowOfOffset('ab\ncd\nef', 0)).toBe(0);
    expect(rowOfOffset('ab\ncd\nef', 2)).toBe(0);
    expect(rowOfOffset('ab\ncd\nef', 3)).toBe(1);
    expect(rowOfOffset('ab\ncd\nef', 7)).toBe(2);
  });
});
