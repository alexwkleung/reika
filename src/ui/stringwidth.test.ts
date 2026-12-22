import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';

// string-width is patched (patches/string-width@7.2.0.patch, #1276) with a printable-ASCII fast
// path: unpatched, it segments graphemes and rebuilds the emoji regex per character, and that was
// half of drawing a resumed session. A lockfile or version bump can drop the patch silently.
describe('string-width patch', () => {
  it('is installed', () => {
    const source = readFileSync(createRequire(import.meta.url).resolve('string-width'), 'utf8');
    expect(source).toContain('printableAsciiRegex');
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
});
