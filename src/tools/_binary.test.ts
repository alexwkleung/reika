import { describe, expect, it } from 'vitest';
import { binaryKind } from './_binary.js';

describe('binaryKind on a PDF', () => {
  const pdf = '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n';

  it('knows one by its first bytes, whatever its name', () => {
    expect(binaryKind(Buffer.from(pdf), '/repo/download')).toBe('a PDF');
  });

  // `fetch_url` saves such a file and names it to the model, so `read` has to open it (#1515).
  it('accepts a header further in when the name says PDF', () => {
    expect(binaryKind(Buffer.from(`\n${pdf}`), '/repo/fetch-1.pdf')).toBe('a PDF');
    expect(binaryKind(Buffer.from(`\n${pdf}`), '/repo/MANUAL.PDF')).toBe('a PDF');
  });

  it('leaves a text file that mentions the header as text', () => {
    expect(binaryKind(Buffer.from(`A PDF opens with ${pdf}`), '/repo/notes.md')).toBeNull();
  });
});
