// Decoded as UTF-8, a binary file reads as lines of garbage with a valid hash, which a model
// cannot tell from a real read (#1201). The NUL test is the one `_treediff.ts` uses; a PDF is
// named by its magic too, since one with uncompressed streams can open with no NUL at all.
const BINARY_SNIFF_BYTES = 8000;

// Readers accept junk before the header (some producers write a BOM or a newline ahead of it).
export const PDF_HEADER_WINDOW = 1024;

// `declared` is something besides the bytes saying PDF: a content type, or a file's name. Without
// it the header must come first, or a text file that mentions `%PDF-` would be taken for one.
export function hasPdfHeader(bytes: Uint8Array, declared: boolean): boolean {
  const at = Buffer.from(bytes.subarray(0, PDF_HEADER_WINDOW)).indexOf('%PDF-');
  return declared ? at >= 0 : at === 0;
}

export function binaryKind(bytes: Buffer, path: string): string | null {
  const head = bytes.subarray(0, BINARY_SNIFF_BYTES);
  if (hasPdfHeader(head, /\.pdf$/i.test(path))) return 'a PDF';
  if (!head.includes(0)) return null;
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'a PNG image';
  }
  if (head[0] === 0xff && head[1] === 0xd8) return 'a JPEG image';
  if (head.subarray(0, 2).toString('latin1') === 'PK') return 'a zip archive';
  if (head.subarray(0, 16).toString('latin1') === 'SQLite format 3\0') return 'a SQLite database';
  return 'binary data';
}
