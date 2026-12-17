import { describe, expect, it } from 'vitest';
import { fitResultLabel, resultLabel } from './searchresults.js';

describe('resultLabel', () => {
  it('drops https:// and keeps http://', () => {
    expect(resultLabel('https://docs.python.org/3/library/asyncio.html')).toBe(
      'docs.python.org/3/library/asyncio.html',
    );
    expect(resultLabel('http://example.com/a')).toBe('http://example.com/a');
  });

  it('drops a bare root path and the fragment, keeps the query', () => {
    expect(resultLabel('https://example.com/')).toBe('example.com');
    expect(resultLabel('https://example.com/a?id=2#top')).toBe('example.com/a?id=2');
  });

  it('returns an unparseable address as it came', () => {
    expect(resultLabel('not a url')).toBe('not a url');
  });
});

describe('fitResultLabel', () => {
  it('leaves a label that fits alone', () => {
    expect(fitResultLabel('example.com/a', 20)).toBe('example.com/a');
  });

  it('cuts the path, keeps the host, and ends in an ellipsis', () => {
    const out = fitResultLabel('docs.python.org/3/library/asyncio-task.html', 24);
    expect(out).toBe('docs.python.org/3/libra…');
    expect([...out].length).toBe(24);
  });

  it('keeps the scheme with the host for an http label', () => {
    expect(fitResultLabel('http://example.com/some/long/path', 22)).toBe('http://example.com/so…');
  });

  it('finds the host by the first slash, not a // in the path', () => {
    expect(fitResultLabel('example.com/a//b/cccccccc', 16)).toBe('example.com/a//…');
  });

  it('cuts inside the host only when the host alone does not fit', () => {
    expect(fitResultLabel('averyveryverylonghost.example.com/a', 12)).toBe('averyveryve…');
  });

  it('budgets with the width it is handed', () => {
    const wide = (s: string) => [...s].reduce((n, c) => n + (c === '界' ? 2 : 1), 0);
    const out = fitResultLabel('example.com/世界世界世界', 17, wide);
    expect(wide(out)).toBeLessThanOrEqual(17);
    expect(out.endsWith('…')).toBe(true);
  });
});
