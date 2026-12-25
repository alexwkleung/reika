import { describe, expect, it } from 'vitest';
import {
  allocateLiveRows,
  displayRows,
  fitTail,
  lastCall,
  markdownTail,
  streamingReasoningRows,
  tailText,
} from './Scrollback.js';

describe('markdownTail', () => {
  const code = Array.from({ length: 30 }, (_, i) => `const v${i} = 1;`);

  it('puts back the fence a cut landed inside', () => {
    const text = ['```ts', ...code].join('\n');
    expect(markdownTail(text, 2)).toEqual({
      text: ['```ts', ...code.slice(-2)].join('\n'),
      truncated: true,
    });
  });

  it('keeps the closer a closer, so the prose after it stays prose', () => {
    const text = ['```ts', ...code, '```', 'Done.'].join('\n');
    expect(markdownTail(text, 3).text).toBe(['```ts', code.at(-1), '```', 'Done.'].join('\n'));
  });

  it('leaves a tail past the block, or an uncut text, as tailText has it', () => {
    const closed = ['```ts', ...code, '```', 'one', 'two'].join('\n');
    expect(markdownTail(closed, 2)).toEqual(tailText(closed, 2));
    expect(markdownTail('```ts\nx', 5)).toEqual(tailText('```ts\nx', 5));
  });

  // #1164. Markdown lays a paragraph out from its own start, so a cut inside one re-wrapped
  // everything after it: as the stream slid the cut forward a line, the words already on screen
  // moved a few columns every flush. The cut backs up to the start of the block it landed in.
  it('backs up to the start of the block a cut landed in', () => {
    const text = ['lead', '', 'mid 0', 'mid 1', 'mid 2', 'mid 3', '', 'tail one', 'tail two'].join(
      '\n',
    );
    // tailText would start at `mid 3`, mid-paragraph; the block it belongs to starts at `mid 0`.
    expect(tailText(text, 4).text.split('\n')[0]).toBe('mid 3');
    expect(markdownTail(text, 4)).toEqual({
      text: ['mid 0', 'mid 1', 'mid 2', 'mid 3', '', 'tail one', 'tail two'].join('\n'),
      truncated: true,
    });
  });

  // The window may only ever lose lines from its front: a head that could move backward would
  // re-wrap rows that are already on screen. `truncated` from the end while the stream grows, so
  // the start offset is the whole story.
  it('never moves the head of its window backward as the text grows', () => {
    const paragraphs = Array.from({ length: 14 }, (_, p) =>
      Array.from(
        { length: 5 },
        (_, i) => `para ${p} line ${i} about the loader and its call sites in order`,
      ).join('\n'),
    );
    let prevStart = 0;
    for (let n = 1; n <= 14; n++) {
      const text = paragraphs.slice(0, n).join('\n\n');
      const { text: tail } = markdownTail(text, 6);
      const start = text.length - tail.length;
      expect(start).toBeGreaterThanOrEqual(prevStart);
      // ... and it is on a block boundary, so the blocks it keeps render as they did in full.
      expect(['', '\n'].includes(text[start - 1] ?? '')).toBe(true);
      prevStart = start;
    }
  });

  // One block deeper than the whole window has no boundary to back up to, so its window slides a
  // whole chunk at a time: still forward, just far enough not to re-wrap on every flush.
  it('slides a block too big for the window a chunk at a time', () => {
    const block = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const at = (n: number) => {
      const text = block.slice(0, n).join('\n');
      const { text: tail } = markdownTail(text, 4);
      return [text.length - tail.length, tail.split('\n').length];
    };
    expect(at(8)).toEqual([0, 8]); // still inside one window
    expect(at(16)).toEqual([block.slice(0, 12).join('\n').length + 1, 4]); // slides to a chunk edge
    expect(at(17)[0]).toBe(at(16)[0]); // ... and then holds still for a chunk
  });

  // A closed fence is not the block the cut landed in: `start` has to move to the line after its
  // closer. Left at the opener, a fence deeper than the window let the chunk slide slice back into
  // it, dropping the opener and leaving the closer to open a block over the prose after it.
  it('starts past a closed fence rather than sliding back into it', () => {
    const fence = Array.from({ length: 12 }, (_, i) => `const v${i} = 1;`);
    const prose = ['one', 'two', 'three', 'four'];
    const text = ['```ts', ...fence, '```', '', ...prose].join('\n');
    const { text: tail, truncated } = markdownTail(text, 4);
    expect(truncated).toBe(true);
    expect(tail).not.toContain('```');
    expect(tail).not.toContain('const v');
    expect(tail.trim().split('\n')).toEqual(prose);
  });

  // The back-up is bounded in lines only, so a block of long unwrapped lines still needs
  // `tailText`'s character backstop: a thought streaming with no line breaks would otherwise be
  // rendered whole on every flush. Its window is half to one allowance of `maxLines * 240` chars —
  // the bound `tailText` kept before the back-up, since the renderer's cost is per byte.
  it('keeps the character backstop on a block of long lines', () => {
    const one = markdownTail('thought '.repeat(5000), 4).text.length;
    expect(one).toBeLessThanOrEqual(4 * 240);
    expect(one).toBeGreaterThanOrEqual(2 * 240);
    const longLines = Array.from({ length: 30 }, (_, i) => `${i} `.concat('word '.repeat(80)));
    const many = markdownTail(longLines.join('\n'), 4).text.length;
    expect(many).toBeLessThanOrEqual(4 * 240);
    expect(many).toBeGreaterThanOrEqual(2 * 240);
  });

  // ... and that cut slides a chunk at a time, for the same reason the line window does: `slice
  // (-maxChars)` would move it by one stream chunk per flush, re-wrapping a long-line paragraph on
  // every flush — the flicker the back-up cannot answer, since the block has no boundary (#1164).
  it('slides its character window a chunk at a time, never backward', () => {
    // Each step appends less than a chunk (`maxLines * 120` chars), the way a stream flush does, so
    // a head that holds still between slides is observable.
    const para = (n: number) =>
      Array.from({ length: n }, (_, i) => `${i}: ${'word '.repeat(20)}`).join(' ');
    let prev = 0;
    let holds = 0;
    let slides = 0;
    for (let n = 1; n <= 30; n++) {
      const text = para(n);
      const { text: tail, truncated } = markdownTail(text, 2);
      const start = text.length - tail.length;
      expect(start).toBeGreaterThanOrEqual(prev);
      if (truncated) {
        expect(tail.length).toBeLessThanOrEqual(2 * 240);
        expect(tail.length).toBeGreaterThanOrEqual(240);
        // Once the head has moved at all, it must hold still between chunk slides.
        if (prev > 0) {
          if (start === prev) holds++;
          else slides++;
        }
      }
      prev = start;
    }
    // A chunk slides, then the head holds still for the rest of it — not a move on every append.
    expect(slides).toBeGreaterThan(0);
    expect(holds).toBeGreaterThan(0);
  });

  // Consecutive `>` lines are one paragraph inside one blockquote, so backing up to a later `>` line
  // re-wraps the quote — the same flicker the paragraph boundary exists to prevent.
  it('does not treat a mid-quote line as a block start', () => {
    const text = ['lead', '', '> q0', '> q1', '> q2', '> q3'].join('\n');
    expect(markdownTail(text, 2).text.split('\n')[0]).toBe('> q0');
  });
});

// #1164: a long thinking stream flickered and shifted. Both causes were in the pre-trim the live
// Thinking block applies to every flush: a cut inside a fence lost the opener (so the tail's code
// parsed as prose, ran together into one wrapped paragraph, and its closer swallowed what followed
// it), and a cut inside a paragraph re-wrapped it from the cut, moving the rows on screen every
// flush. `markdownTail` answers both; these pin the frame-level property they were breaking.
describe('streamingReasoningRows', () => {
  const bound = 14;
  const columns = 80;

  // What the live block shows: the last `bound - 2` rows (the region's pool, less the block's fixed
  // rows). Frames are taken a line at a time, as a model's stream arrives.
  const frames = (text: string, b = bound): string[][] => {
    const lines = text.split('\n');
    return Array.from({ length: lines.length }, (_, n) => {
      const { rows } = streamingReasoningRows(lines.slice(0, n + 1).join('\n'), 0, b, columns);
      return rows.slice(-(b - 2));
    });
  };

  // A settled row — everything but the bottom one, which is still receiving characters — has to be
  // on screen the next frame too: it may move up as rows append underneath it, never change.
  const settled = (fs: string[][]): string[] => {
    const lost: string[] = [];
    for (let i = 1; i < fs.length; i++) {
      const prev = fs[i - 1];
      const cur = fs[i];
      if (cur.length < prev.length) lost.push(`frame ${i}: height ${prev.length} -> ${cur.length}`);
      for (const row of prev.slice(1, -1)) {
        if (row.trim() && !cur.includes(row)) lost.push(`frame ${i}: ${JSON.stringify(row)}`);
      }
    }
    return lost;
  };

  // The shape the reporter saw: a long thought, longer than the pre-trim's window, streaming one
  // line at a time. Every row above the one still being written has to stay put.
  it('holds every settled row while a long thought streams', () => {
    const thought = [
      ...Array.from({ length: 20 }, (_, i) => `first thought ${i} about the loader.`),
      '',
      ...Array.from(
        { length: 90 },
        (_, i) => `sentence ${i} of the long run about the loader sites.`,
      ),
      '',
      'then the answer.',
    ].join('\n');
    const fs = frames(thought);
    expect(fs.at(-1)).toContain('then the answer.');
    expect(settled(fs)).toEqual([]);
  });

  it('keeps a fenced block in a long thought as code, one line to a row', () => {
    const thought = [
      ...Array.from({ length: 40 }, (_, i) => `thought ${i} about the loader.`),
      '',
      '```ts',
      ...Array.from({ length: 70 }, (_, i) => `const v${i} = load(${i});`),
      '```',
      '',
      'Then the answer: it should be loaded once.',
    ].join('\n');
    const fs = frames(thought);
    expect(settled(fs)).toEqual([]);
    // The regression: past the pre-trim, the tail's code was parsed as prose — several statements
    // run onto one wrapped row — and the closing fence then swallowed the prose after it.
    const codeRows = [...new Set(fs.flat().filter(r => /const v\d+/.test(r)))];
    expect(codeRows.length).toBeGreaterThan(0);
    for (const row of codeRows) expect(row).toMatch(/^  const v\d+ = load\(\d+\);$/);
    expect(fs.at(-1)).toContain('Then the answer: it should be loaded once.');
  });

  // The line window is not the only slide. A thought that streams as one long paragraph with long
  // lines has no block boundary to back up to and no line count to trim, so it goes through
  // `markdownTail`'s character backstop. That cut has to slide a chunk at a time like the line one:
  // `slice(-maxChars)` moved it with every appended line, so the paragraph re-wrapped on every
  // flush — the same flicker, in the one shape the back-up cannot answer (#1164).
  it('re-wraps a long-line paragraph only at a chunk slide, not on every flush', () => {
    // Every token is unique, so a wrapped row identifies one position in the paragraph and the
    // comparison below is not fooled by two rows that happen to read the same.
    const thought = Array.from({ length: 100 }, (_, i) =>
      Array.from({ length: 40 }, (_, k) => `w${i}x${k}`).join(' '),
    ).join('\n');
    const fs = frames(thought, 8);
    expect(fs.at(-1)?.join(' ')).toContain('w99x39');
    // A frame appends several wrapped rows at once, so rows leave the top of the block between
    // frames: compare from the bottom row up, the way the block scrolls.
    const rewrapped = (prev: string[], cur: string[]): boolean => {
      if (cur.length < prev.length) return true;
      const anchor = prev.at(-2);
      if (anchor === undefined) return false;
      const at = cur.lastIndexOf(anchor);
      if (at === -1) return true;
      for (let i = 1; prev.length - 2 - i >= 0 && at - i >= 0; i++) {
        if (cur[at - i] !== prev[prev.length - 2 - i]) return true;
      }
      return false;
    };
    const changed = fs.filter((_, i) => i > 0 && rewrapped(fs[i - 1], fs[i]));
    expect(changed.length).toBeGreaterThan(0); // the window does slide
    expect(changed.length).toBeLessThanOrEqual(8); // ... a chunk at a time, not every flush
  });
});

describe('tailText', () => {
  it('returns text unchanged when within the line budget', () => {
    const t = 'a\nb\nc';
    expect(tailText(t, 5)).toEqual({ text: t, truncated: false });
  });

  it('keeps only the last maxLines rows and flags truncation', () => {
    const t = ['l1', 'l2', 'l3', 'l4', 'l5'].join('\n');
    const out = tailText(t, 2);
    expect(out.text).toBe('l4\nl5');
    expect(out.truncated).toBe(true);
  });

  it('applies a character backstop for long unwrapped lines', () => {
    const t = 'x'.repeat(10_000); // single line, no newlines
    const out = tailText(t, 3, 100);
    expect(out.text.length).toBe(100);
    expect(out.truncated).toBe(true);
  });

  it('never exceeds the budget regardless of input shape', () => {
    const t = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n');
    const out = tailText(t, 10);
    expect(out.text.split('\n').length).toBeLessThanOrEqual(10);
    expect(out.truncated).toBe(true);
  });
});

describe('displayRows', () => {
  it('counts wrapped rows, not logical lines, so a long line costs many rows', () => {
    const t = 'w '.repeat(15).trim(); // "w w w ..." → 29 chars, 3 rows at width 10
    expect(displayRows(t, 10)).toHaveLength(3);
  });
});

describe('fitTail', () => {
  it('shows every row when they fit', () => {
    expect(fitTail({ rows: ['a', 'b', 'c'], cut: false }, 5)).toEqual({
      text: 'a\nb\nc',
      marker: false,
    });
  });

  it('counts the marker inside the allowance', () => {
    const rows = Array.from({ length: 20 }, (_, i) => `row ${i}`);
    const tail = fitTail({ rows, cut: false }, 8);
    // The whole point: the live frame can never be taller than its share, which is
    // what keeps Ink from crossing `outputHeight >= rows` and clearing scrollback.
    expect(tail.marker).toBe(true);
    expect(tail.text.split('\n')).toEqual(rows.slice(-7));
  });

  it('marks a pre-trimmed block even when its rows fit', () => {
    expect(fitTail({ rows: ['a'], cut: true }, 5).marker).toBe(true);
  });
});

describe('allocateLiveRows', () => {
  it('gives a lone block what it needs, up to the pool', () => {
    expect(allocateLiveRows([4], 20)).toEqual([4]);
    expect(allocateLiveRows([50], 20)).toEqual([20]);
  });

  // The regression: an even split dropped a 20-row reasoning tail to 10 the moment a 1-row
  // answer began, so the frame shrank and the input jumped up mid-turn.
  it('takes rows from the older block only as the newer one grows', () => {
    expect(allocateLiveRows([50, 1], 20)).toEqual([19, 1]);
    expect(allocateLiveRows([50, 6], 20)).toEqual([14, 6]);
  });

  it('never grows past the pool, and leaves each older block its floor', () => {
    expect(allocateLiveRows([50, 50], 20)).toEqual([3, 17]);
    expect(allocateLiveRows([50, 50, 50], 20)).toEqual([3, 3, 14]);
  });

  it('keeps the total from shrinking as a new block streams in', () => {
    let prev = 0;
    for (let answer = 1; answer <= 40; answer++) {
      const total = allocateLiveRows([50, answer], 20).reduce((a, b) => a + b, 0);
      expect(total).toBeGreaterThanOrEqual(prev);
      prev = total;
    }
  });
});

describe('lastCall', () => {
  const counted = () => {
    let calls = 0;
    const run = lastCall((text: string, width: number) => {
      calls++;
      return `${text}@${width}`;
    });
    return { run, calls: () => calls };
  };

  it('computes once while every argument is identical', () => {
    const { run, calls } = counted();
    expect(run('hello', 80)).toBe('hello@80');
    expect(run('hello', 80)).toBe('hello@80');
    expect(run('hello', 80)).toBe('hello@80');
    expect(calls()).toBe(1);
  });

  // The invalidation rule the live blocks depend on: a block whose text did not change but whose
  // width did (a resize) has to be rebuilt, or it keeps rows wrapped for the old terminal.
  it('recomputes when any argument changes, width as much as text', () => {
    const { run, calls } = counted();
    run('hello', 80);
    run('hello', 100);
    expect(calls()).toBe(2);
    run('hello!', 100);
    expect(calls()).toBe(3);
    run('hello!', 100);
    expect(calls()).toBe(3);
  });

  // An empty string and a same-length one are different arguments; identity is what is compared.
  it('treats an equal-length but different string as a miss', () => {
    const { run, calls } = counted();
    run('abc', 80);
    run('xyz', 80);
    expect(calls()).toBe(2);
  });

  // One entry, so the cache cannot grow with the session — and alternating between two inputs
  // thrashes rather than accumulating. Both are the intended shape: the live region computes each
  // block in turn, and only the block that is streaming changes between renders.
  it('holds one entry: alternating inputs recompute every time', () => {
    const { run, calls } = counted();
    run('a', 10);
    run('b', 10);
    run('a', 10);
    run('b', 10);
    expect(calls()).toBe(4);
  });

  // The live blocks pass `() => chalk.level` here: the paint is baked into the rows (the prose
  // marker, inline code, a highlighted fence), and the level is not an argument. Unchanged
  // ambient value → a hit; a changed one → a miss, so a block cannot keep the paint it was built
  // under after the level moves.
  it('recomputes when the ambient input changes, and not otherwise', () => {
    let calls = 0;
    let level = 0;
    const run = lastCall(
      (text: string) => {
        calls++;
        return `${level}:${text}`;
      },
      () => level,
    );
    expect(run('a')).toBe('0:a');
    expect(run('a')).toBe('0:a');
    expect(calls).toBe(1);
    level = 3;
    expect(run('a')).toBe('3:a');
    expect(run('a')).toBe('3:a');
    expect(calls).toBe(2);
  });
});
