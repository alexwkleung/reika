import { describe, expect, it, vi } from 'vitest';
import type wrapAnsi from 'wrap-ansi';

// `wrapLines` memoizes its wrap-ansi pass, so a streaming block only pays for the lines each flush
// added. Count the calls to prove the second pass over a line is free, and keep the real wrapper
// underneath so the rows compared are wrap-ansi's own.
const calls = { count: 0 };
vi.mock('wrap-ansi', async importOriginal => {
  const actual = await importOriginal<{ default: typeof wrapAnsi }>();
  const wrap = actual.default;
  return {
    default: (...args: Parameters<typeof wrap>) => {
      calls.count++;
      return wrap(...args);
    },
  };
});

const { wrapLines } = await import('./layout.js');

// Long enough that no width below wraps it: the fast path never reaches the cache.
const LINE = 'alpha bravo charlie delta echo foxtrot golf hotel india juliett kilo lima mike';

describe('wrapLines memo', () => {
  it('wraps a line once and hands back the same rows on the next pass', () => {
    const first = wrapLines(LINE, 30);
    const wrapped = calls.count;
    expect(first.split('\n').length).toBeGreaterThan(1);
    expect(wrapLines(LINE, 30)).toBe(first);
    expect(calls.count).toBe(wrapped);
  });

  it('keys on width and trim, so neither borrows the other’s rows', () => {
    const wide = wrapLines(LINE, 60);
    const narrow = wrapLines(LINE, 20);
    const trimmed = wrapLines(LINE, 60, true);
    expect(wide).not.toBe(narrow);
    expect(trimmed).not.toBe(wide);
    expect(wide.split('\n').length).toBeLessThan(narrow.split('\n').length);
  });

  it('a growing block only rewraps the lines that are new', () => {
    const before = calls.count;
    const one = wrapLines(`${LINE}\n${LINE}`, 30);
    const afterTwo = calls.count;
    const two = wrapLines(`${LINE}\n${LINE}\n${LINE}`, 30);
    // ONE new line's wrap, not the three the text holds.
    expect(calls.count - afterTwo).toBe(afterTwo - before);
    expect(two.startsWith(one)).toBe(true);
  });
});
