import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';

// string-width is patched (patches/string-width@7.2.0.patch, #1276) with a printable-ASCII fast
// path, and past it a per-character sum for punctuation and symbols that are graphemes of their
// own: unpatched, it segments graphemes and rebuilds the emoji regex per character, and that was
// half of drawing a resumed session. A lockfile or version bump can drop the patch silently.

// The patch's standalone ranges, restated so a widened range has to be widened here, where the
// checks below prove it.
const STANDALONE: [number, number][] = [
  [0xa0, 0x2ff],
  [0x2010, 0x2027],
  [0x2030, 0x205e],
  [0x20a0, 0x20c0],
  [0x2100, 0x2bff],
];
const standalone = STANDALONE.flatMap(([from, to]) =>
  Array.from({ length: to - from + 1 }, (_, i) => String.fromCharCode(from + i)),
);
// A zero-width space is a grapheme of its own, measures 0 and is outside the ranges, so appending
// one sends a string down the unpatched loop: the reference the fast path must match.
const unpatched = (text: string) => stringWidth(`${text}\u200B`);
describe('string-width patch', () => {
  it('is installed', () => {
    const source = readFileSync(createRequire(import.meta.url).resolve('string-width'), 'utf8');
    expect(source).toContain('printableAsciiRegex');
    expect(source).toContain('standaloneWidth');
  });

  it('measures printable ASCII one column per character', () => {
    for (let c = 0x20; c <= 0x7e; c++) expect(stringWidth(String.fromCharCode(c))).toBe(1);
    expect(stringWidth('const x = a[0] ?? `#*9`;')).toBe(24);
    expect(stringWidth('\x1b[31mred\x1b[39m plain')).toBe(9);
  });

  it('leaves everything else to the full measure', () => {
    expect(stringWidth('a\tb')).toBe(2);
    expect(stringWidth('漢字 ok')).toBe(7);
    expect(stringWidth('e\u0301')).toBe(1);
    expect(stringWidth('#\uFE0F\u20E3')).toBe(2);
    expect(stringWidth('\x1b[31mred', { countAnsiEscapeCodes: true })).toBe(7);
  });

  it('treats every standalone character as a grapheme of its own', () => {
    const segmenter = new Intl.Segmenter();
    const joined = standalone.filter(c => [...segmenter.segment(`a${c}${c}a`)].length !== 4);
    expect(joined).toEqual([]);
  });

  it('measures standalone characters as the unpatched loop does', () => {
    const differs = standalone.filter(c => stringWidth(c) !== unpatched(c));
    expect(differs).toEqual([]);
    expect(stringWidth('a — b → c…')).toBe(10);
    expect(stringWidth('\x1b[2m▎ \x1b[22mthinking — done ✓')).toBe(19);
  });

  it('matches the unpatched loop on mixed strings', () => {
    let seed = 1;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let n = 0; n < 2000; n++) {
      const text = Array.from({ length: 1 + Math.floor(next() * 12) }, () =>
        next() < 0.5
          ? String.fromCharCode(0x20 + Math.floor(next() * 95))
          : standalone[Math.floor(next() * standalone.length)],
      ).join('');
      expect(stringWidth(text)).toBe(unpatched(text));
    }
  });

  it('keeps joining sequences on the full measure', () => {
    expect(stringWidth('✔\uFE0F')).toBe(unpatched('✔\uFE0F'));
    expect(stringWidth('⏺\uFE0E')).toBe(unpatched('⏺\uFE0E'));
    expect(stringWidth('→\u0301')).toBe(unpatched('→\u0301'));
    expect(stringWidth('— ambiguous', { ambiguousIsNarrow: false })).toBe(12);
  });
});
