import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ignore from 'ignore';
import { imageReadTool, MAX_OCR_IMAGE_BYTES, READ_IMAGES_DESCRIPTION, readTool } from './read.js';
import type { OcrProvider } from '../ocr/types.js';

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'reika-read-'));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

const ctx = () => ({ cwd, ignore: ignore() });

describe('readTool', () => {
  it('appends a continuation marker pointing at the next offset when truncated', async () => {
    const lines = Array.from({ length: 500 }, (_, i) => `line${i + 1}`);
    await writeFile(join(cwd, 'big.txt'), lines.join('\n'), 'utf8');
    const result = await readTool.run({ path: 'big.txt' }, ctx());
    expect(result.payload).toContain('200 more lines below');
    expect(result.payload).toContain('offset=301');
    expect(result.summary).toMatch(/lines 1-300 of 500/);
  });

  it('omits the marker when the read reaches EOF', async () => {
    await writeFile(join(cwd, 'small.txt'), ['a', 'b', 'c'].join('\n'), 'utf8');
    const result = await readTool.run({ path: 'small.txt' }, ctx());
    expect(result.payload).not.toContain('more line');
    expect(result.summary).toMatch(/lines 1-3 of 3/);
  });

  it('does not claim a phantom extra line for files ending in a newline', async () => {
    await writeFile(join(cwd, 'nl.txt'), 'a\nb\nc\n', 'utf8');
    const result = await readTool.run({ path: 'nl.txt' }, ctx());
    expect(result.summary).toMatch(/of 3/);
    expect(result.payload).not.toContain('more line');
  });

  it('explains a past-EOF read instead of returning an empty payload', async () => {
    await writeFile(join(cwd, 'short.txt'), ['a', 'b'].join('\n'), 'utf8');
    const result = await readTool.run({ path: 'short.txt', offset: 50 }, ctx());
    expect(result.summary).toMatch(/past end of file/);
    expect(result.payload).toContain('past the end');
    expect(result.payload).not.toBe('');
  });

  it('paging with offset lands on the right lines and continues correctly', async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `L${i + 1}`);
    await writeFile(join(cwd, 'p.txt'), lines.join('\n'), 'utf8');
    const result = await readTool.run({ path: 'p.txt', offset: 5, limit: 3 }, ctx());
    expect(result.payload).toContain('    5│L5');
    expect(result.payload).toContain('    7│L7');
    expect(result.payload).toContain('offset=8');
    expect(result.summary).toMatch(/lines 5-7 of 10/);
  });
  // macOS names screenshots with U+202F before AM/PM; a model copying the name from a listing
  // types a plain space. Reading it should not need a rename.
  it('finds a file whose name differs only in whitespace', async () => {
    const real = 'Screenshot 2026-12-20 at 12.26.23\u202fPM.txt';
    await writeFile(join(cwd, real), 'a\nb\n', 'utf8');
    const result = await readTool.run({ path: 'Screenshot 2026-12-20 at 12.26.23 PM.txt' }, ctx());
    expect(result.summary).toContain(real);
    expect(result.payload).toContain('│a');
  });

  it('finds a file with a no-break space, and reports the on-disk name', async () => {
    const real = 'notes\u00a0today.txt';
    await writeFile(join(cwd, real), 'hello\n', 'utf8');
    const result = await readTool.run({ path: 'notes today.txt' }, ctx());
    expect(result.summary).toContain(real);
    expect(result.payload).toContain('hello');
  });

  it('refuses to guess between two names that differ only in whitespace', async () => {
    await writeFile(join(cwd, 'a b.txt'), 'one\n', 'utf8');
    await writeFile(join(cwd, 'a\u00a0b.txt'), 'two\n', 'utf8');
    await expect(readTool.run({ path: 'a  b.txt' }, ctx())).rejects.toThrow(/ENOENT/);
  });

  // Spill locators (tools/_spill.ts) live in the OS temp dir, so an out-of-cwd read is the
  // common case rather than an oddity; a `../../..` chain is what the model would copy next.
  it('echoes an out-of-cwd path as given instead of a ../ chain', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'reika-read-outside-'));
    const path = join(outside, 'spilled.txt');
    await writeFile(path, ['a', 'b', 'c'].join('\n'), 'utf8');
    const result = await readTool.run({ path }, ctx());
    expect(result.summary).toContain(path);
    expect(result.summary).not.toContain('..');
    await rm(outside, { recursive: true, force: true });
  });
});

describe('readTool on a binary file', () => {
  it('refuses a PDF no text can be extracted from, and says why', async () => {
    await writeFile(join(cwd, 'doc.pdf'), '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n');
    const result = await readTool.run({ path: 'doc.pdf' }, ctx());
    expect(result.summary).toMatch(/^Read doc\.pdf: not text \(a PDF, \d+ bytes\)$/);
    expect(result.payload).toContain('not a text file');
    expect(result.payload).toMatch(/No text could be extracted: .*(pdftotext|PDFKit)/);
    expect(result.contentHash).toBeUndefined();
  });

  it('refuses a file with a NUL byte and names a PNG by its magic', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    await writeFile(join(cwd, 'logo.png'), png);
    const result = await readTool.run({ path: 'logo.png' }, ctx());
    expect(result.summary).toContain('a PNG image');
    expect(result.payload).toContain('`file logo.png`');
  });

  it('quotes a path the shell would split', async () => {
    await writeFile(join(cwd, "it's here.bin"), Buffer.from([1, 0, 2]));
    const result = await readTool.run({ path: "it's here.bin" }, ctx());
    expect(result.summary).toContain('binary data');
    expect(result.payload).toContain(`\`file 'it'\\''s here.bin'\``);
  });

  it('still reads a text file that merely mentions %PDF- later on', async () => {
    await writeFile(join(cwd, 'notes.txt'), 'magic is %PDF-\n', 'utf8');
    const result = await readTool.run({ path: 'notes.txt' }, ctx());
    expect(result.summary).toMatch(/lines 1-1 of 1/);
  });
});

// #1204: no vision model, so an image's text comes from system OCR.
describe('readTool on an image with system OCR', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);
  const never: OcrProvider = async () => {
    throw new Error('must not be called');
  };

  it('returns the recognized text, labelled as OCR and without a line gutter', async () => {
    await writeFile(join(cwd, 'shot.png'), PNG);
    const seen: Uint8Array[] = [];
    const ocrImage: OcrProvider = async bytes => {
      seen.push(bytes);
      return { ok: true, text: 'TypeError: x is not a function' };
    };
    const result = await readTool.run({ path: 'shot.png' }, { ...ctx(), ocrImage });
    expect(Buffer.from(seen[0]!).equals(PNG)).toBe(true);
    expect(result.summary).toBe(
      `Read shot.png: image (image/png, ${PNG.length} bytes), text recognized by system OCR`,
    );
    expect(result.payload).toContain('not the image itself');
    expect(result.payload).toContain('<image path="shot.png">\nTypeError: x is not a function');
    expect(result.payload).not.toContain('│');
  });

  it.each([
    [{ ok: false, reason: 'no-text' } as const, 'System OCR found no text in it.'],
    [
      { ok: false, reason: 'unavailable', detail: 'install tesseract-ocr' } as const,
      'System OCR is unavailable: install tesseract-ocr.',
    ],
    [
      { ok: false, reason: 'failed', detail: 'timed out' } as const,
      'System OCR failed: timed out.',
    ],
  ])('keeps the refusal and says why on %o', async (outcome, why) => {
    await writeFile(join(cwd, 'shot.png'), PNG);
    const result = await readTool.run(
      { path: 'shot.png' },
      { ...ctx(), ocrImage: async () => outcome },
    );
    expect(result.summary).toContain('not text (a PNG image');
    expect(result.payload).toContain(why);
    expect(result.payload).toContain('`file shot.png`');
  });

  it('does not run OCR on an oversized image, another binary, or text opening like a BMP', async () => {
    await writeFile(join(cwd, 'big.png'), Buffer.concat([PNG, Buffer.alloc(MAX_OCR_IMAGE_BYTES)]));
    await writeFile(join(cwd, 'a.bin'), Buffer.from([1, 0, 2]));
    await writeFile(join(cwd, 'cars.txt'), 'BMW\n', 'utf8');
    const withOcr = { ...ctx(), ocrImage: never };
    expect((await readTool.run({ path: 'big.png' }, withOcr)).payload).toContain('too large');
    expect((await readTool.run({ path: 'a.bin' }, withOcr)).summary).toContain('binary data');
    expect((await readTool.run({ path: 'cars.txt' }, withOcr)).payload).toContain('│BMW');
  });
});

// REIKA_VISION_MODEL's `read`: an image comes back as the vision model's description, anything else
// exactly as readTool returns it.
describe('imageReadTool', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);

  it('describes an image with the vision model and labels it a description', async () => {
    await writeFile(join(cwd, 'shot.png'), PNG);
    const seen: Uint8Array[] = [];
    const describeImage: OcrProvider = async bytes => {
      seen.push(bytes);
      return { ok: true, text: 'A red error banner: "build failed".' };
    };
    const result = await imageReadTool.run({ path: 'shot.png' }, { ...ctx(), describeImage });
    expect(Buffer.from(seen[0]!).equals(PNG)).toBe(true);
    expect(result.summary).toBe(
      `Read shot.png: image (image/png, ${PNG.length} bytes), described by the vision model`,
    );
    expect(result.payload).toContain('not the image itself');
    expect(result.payload).toContain('<image path="shot.png">');
    expect(result.payload).toContain('A red error banner: "build failed".');
    expect(result.contentHash).toMatch(/^[0-9a-f]{40}$/);
  });

  // #1363: what the vision model said is drawn under the row, so a misreading is visible on
  // screen. Display-only: the model's own bytes are exactly what they were without it.
  it('carries the description for the user without changing what the model gets', async () => {
    await writeFile(join(cwd, 'shot.png'), PNG);
    const describeImage: OcrProvider = async () => ({
      ok: true,
      text: 'A bar chart: May is tallest.',
    });
    const result = await imageReadTool.run({ path: 'shot.png' }, { ...ctx(), describeImage });
    expect(result.visionNotes).toEqual([{ text: 'A bar chart: May is tallest.' }]);
    expect(result.summary).toBe(
      `Read shot.png: image (image/png, ${PNG.length} bytes), described by the vision model`,
    );
    expect(result.payload).toBe(
      "(A vision model's description of shot.png, not the image itself.)\n" +
        '<image path="shot.png">\nA bar chart: May is tallest.\n</image>',
    );
    // One image, so no label: the row above names the file.
    expect(result.visionNotes?.[0]?.label).toBeUndefined();
  });

  it('carries no description when the vision model failed', async () => {
    await writeFile(join(cwd, 'shot.png'), PNG);
    const describeImage: OcrProvider = async () => ({ ok: false, reason: 'no-text' });
    const result = await imageReadTool.run({ path: 'shot.png' }, { ...ctx(), describeImage });
    expect(result.visionNotes).toBeUndefined();
  });

  it('says why when the vision model fails, without pretending to have read it', async () => {
    await writeFile(join(cwd, 'shot.png'), PNG);
    const describeImage: OcrProvider = async () => ({
      ok: false,
      reason: 'failed',
      detail: 'could not reach vl at http://127.0.0.1:8000/v1: ECONNREFUSED',
    });
    const result = await imageReadTool.run({ path: 'shot.png' }, { ...ctx(), describeImage });
    expect(result.summary).toContain('image not described');
    expect(result.payload).toContain('could not describe it: could not reach vl');
  });

  it('reads a text file exactly as readTool does', async () => {
    await writeFile(join(cwd, 'a.txt'), 'one\ntwo\n', 'utf8');
    const describeImage: OcrProvider = async () => {
      throw new Error('must not be called for text');
    };
    const plain = await readTool.run({ path: 'a.txt' }, ctx());
    expect(await imageReadTool.run({ path: 'a.txt' }, { ...ctx(), describeImage })).toEqual(plain);
  });

  it('refuses an image as readTool does when there is no reader', async () => {
    await writeFile(join(cwd, 'shot.png'), PNG);
    const plain = await readTool.run({ path: 'shot.png' }, ctx());
    expect(await imageReadTool.run({ path: 'shot.png' }, ctx())).toEqual(plain);
  });

  it('is readTool with one sentence added to the description', () => {
    expect(imageReadTool.name).toBe('read');
    expect(imageReadTool.parameters).toBe(readTool.parameters);
    expect(imageReadTool.description).toBe(`${readTool.description} ${READ_IMAGES_DESCRIPTION}`);
  });

  it('hands the reader the turn’s abort signal, since a vision request has no time limit', async () => {
    await writeFile(join(cwd, 'shot.png'), PNG);
    const signal = new AbortController().signal;
    const seen: (AbortSignal | undefined)[] = [];
    const reader: OcrProvider = async (_bytes, s) => {
      seen.push(s);
      return { ok: true, text: 'x' };
    };
    await imageReadTool.run({ path: 'shot.png' }, { ...ctx(), describeImage: reader, signal });
    await readTool.run({ path: 'shot.png' }, { ...ctx(), ocrImage: reader, signal });
    expect(seen).toEqual([signal, signal]);
  });
});
