import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as PdfTextModule from './_pdftext.js';
import type { PdfOcr, PdfText } from './_pdftext.js';

const extract = vi.fn<(path: string, opts: { workDir?: string }) => Promise<PdfText>>();
const ocr = vi.fn<(path: string, from: number, opts: { workDir?: string }) => Promise<PdfOcr>>();
vi.mock('./_pdftext.js', async importOriginal => ({
  ...(await importOriginal<typeof PdfTextModule>()),
  extractPdfText: (path: string, opts: object) => extract(path, opts),
  ocrPdfPages: (path: string, from: number, opts: object) => ocr(path, from, opts),
}));

const { readTool } = await import('./read.js');
const { resetPdfDocs } = await import('./_pdfread.js');
const { expandMentions } = await import('../agent/mentions.js');

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'reika-pdfread-'));
  await writeFile(join(cwd, 'doc.pdf'), '%PDF-1.4\nbytes');
  resetPdfDocs();
  extract.mockReset();
  ocr.mockReset();
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

const read = (args: object = {}) => readTool.run({ path: 'doc.pdf', ...args }, { cwd });
const layer = (text: string): PdfText => ({
  ok: true,
  text,
  pages: [text],
  via: 'pdftotext',
  cut: false,
});

// A 5-page scan recognized two pages at a time; each page is a header, a line, and a blank between.
function scan(): void {
  extract.mockResolvedValue({ ok: false, reason: 'no-text' });
  ocr.mockImplementation(async (_path, from) => {
    const end = Math.min(5, from + 2);
    const pages = Array.from({ length: end - from }, (_, i) => `text of page ${from + i + 1}`);
    return { ok: true, total: 5, from, pages, next: end < 5 ? end : null };
  });
}

describe('read on a PDF', () => {
  it('returns the text layer through the line window, extracting once', async () => {
    extract.mockResolvedValue(layer('one\ntwo\nthree\n'));
    const first = await read({ limit: 2 });
    expect(first.summary).toBe('Read doc.pdf lines 1-2 of 3');
    expect(first.payload).toContain('This is a PDF: text extracted with pdftotext');
    expect(first.payload).toMatch(/1│one\n.*2│two/);
    expect(first.payload).toContain('call read with offset=3');
    const rest = await read({ offset: 3 });
    expect(rest.payload).toContain('│three');
    expect(rest.contentHash).toBe(first.contentHash);
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it('extracts again after the file changes', async () => {
    extract.mockResolvedValueOnce(layer('old')).mockResolvedValueOnce(layer('new'));
    await read();
    await writeFile(join(cwd, 'doc.pdf'), '%PDF-1.4\nother bytes');
    expect((await read()).payload).toContain('│new');
  });

  it('recognizes a scan a batch at a time, as reads reach past what is known', async () => {
    scan();
    const first = await read();
    expect(first.summary).toBe('Read doc.pdf lines 1-5 of 5 (OCR pages 1-2 of 5)');
    expect(first.payload).toContain('pages 3–5 of this scan are not recognized yet');
    expect(first.payload).toContain('offset=6');
    expect(ocr).toHaveBeenCalledTimes(1);

    await read({ offset: 1, limit: 3 });
    expect(ocr).toHaveBeenCalledTimes(1);

    const second = await read({ offset: 6 });
    expect(second.payload).toContain('│text of page 4');
    const last = await read({ offset: 12 });
    expect(last.payload).toContain('│text of page 5');
    expect(last.payload).not.toContain('not recognized yet');
    expect(last.summary).toBe('Read doc.pdf lines 12-14 of 14');
    await read({ offset: 12 });
    expect(ocr.mock.calls.map(c => c[1])).toEqual([0, 2, 4]);
  });

  it('points an offset past the known pages at the next ones', async () => {
    scan();
    const result = await read({ offset: 400 });
    expect(result.payload).toContain('Pages 1–2 of 5');
    expect(result.payload).toContain('offset=6');
  });

  it('keeps the pages it has when a later batch fails, and does not ask for a retry', async () => {
    scan();
    await read();
    ocr.mockResolvedValue({ ok: false, reason: 'failed', detail: 'boom' });
    const again = await read();
    expect(again.payload).toContain('│text of page 1');
    expect(again.payload).toContain('OCR failed: boom');
    expect(again.payload).not.toContain('call read with');
    expect((await read({ offset: 6 })).payload).toContain('OCR of the next pages failed: boom');
  });

  it('refuses a scan OCR cannot read, with the reason', async () => {
    extract.mockResolvedValue({ ok: false, reason: 'no-text' });
    ocr.mockResolvedValue({ ok: false, reason: 'unavailable', detail: 'needs macOS' });
    const result = await read();
    expect(result.summary).toMatch(/not text \(a PDF/);
    expect(result.payload).toContain('no text layer, and OCR could not read it: needs macOS');
    expect(result.contentHash).toBeUndefined();
  });

  it("works in reika's temp dir, never beside the user's PDF", async () => {
    scan();
    await read();
    for (const opts of [extract.mock.calls[0][1], ocr.mock.calls[0][2]]) {
      expect(opts.workDir).toMatch(/reika-[0-9a-f]{6}$/);
    }
    expect(await readdir(cwd)).toEqual(['doc.pdf']);
  });
});

describe('an @-mentioned PDF', () => {
  it('attaches the text, and tells the caller it is reading one', async () => {
    extract.mockResolvedValue(layer('quarterly totals'));
    const names: string[] = [];
    const out = await expandMentions('sum up @doc.pdf', cwd, { onPdf: n => names.push(n) });
    expect(names).toEqual(['doc.pdf']);
    expect(out.augmented).toContain('<file path="doc.pdf">\n(This is a PDF:');
    expect(out.augmented).toContain('quarterly totals');
    expect(out.augmented).not.toContain('%PDF-');
    expect(out.notices).toEqual([]);
  });

  it('says which pages of a long scan it attached', async () => {
    scan();
    const out = await expandMentions('sum up @doc.pdf', cwd);
    expect(out.augmented).toContain('Only pages 1–2 of 5');
    expect(out.notices).toEqual(['doc.pdf is a scan — attached only pages 1–2 of 5.']);
  });

  it('reports a PDF it could not read', async () => {
    extract.mockResolvedValue({ ok: false, reason: 'failed', detail: 'PDFKit: locked' });
    const out = await expandMentions('sum up @doc.pdf', cwd);
    expect(out.augmented).toBe('sum up @doc.pdf');
    expect(out.notices).toEqual([
      "Can't attach doc.pdf — No text could be extracted: PDFKit: locked.",
    ]);
  });
});
