import { readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetSpillDir } from './_spill.js';
import { fetchUrlTool, parseSavedPage, resetSavedPages, UNTRUSTED_PAGE_HEADER } from './fetch.js';
import type * as PdfTextModule from './_pdftext.js';
import type { PdfOcr, PdfText } from './_pdftext.js';

const extractPdfText = vi.hoisted(() =>
  vi.fn<(path: string, opts?: { sandbox?: boolean }) => Promise<PdfText>>(),
);
type OcrOpts = {
  onRendered?: (first: number, last: number, total: number) => void;
  onPage?: (page: number) => void;
};
const ocrPdfPages = vi.hoisted(() =>
  vi.fn<(path: string, from: number, opts?: OcrOpts) => Promise<PdfOcr>>(),
);
vi.mock('./_pdftext.js', async importOriginal => ({
  ...(await importOriginal<typeof PdfTextModule>()),
  extractPdfText,
  ocrPdfPages,
}));

const originalFetch = globalThis.fetch;
const dirs: string[] = [];

beforeEach(() => {
  globalThis.fetch = vi.fn();
  resetSpillDir();
  resetSavedPages();
  process.env.REIKA_SPILL = '1';
  extractPdfText.mockReset();
  ocrPdfPages.mockReset();
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  delete process.env.REIKA_SPILL;
  resetSpillDir();
  resetSavedPages();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n');

function respond(body: Buffer, type: string, headers: Record<string, string> = {}): void {
  (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
    new Response(new Uint8Array(body), {
      status: 200,
      headers: { 'content-type': type, ...headers },
    }),
  );
}

function pathAfter(summary: string, label: string): string {
  const m = new RegExp(`${label} (\\S+?)[;)]`).exec(summary);
  expect(m, summary).not.toBeNull();
  dirs.push(dirname(m![1]));
  return m![1];
}

describe('fetch_url on a PDF (#1201)', () => {
  it('saves the PDF, extracts its text beside it, and reads like a saved page', async () => {
    respond(PDF, 'application/pdf');
    extractPdfText.mockResolvedValue({
      ok: true,
      text: 'Pin 1 is 3V3 power\n',
      via: 'pdftotext',
      cut: false,
    });
    const result = await fetchUrlTool.run({ url: 'https://example.com/rpi.pdf' }, { cwd: '/tmp' });

    const pdfPath = pathAfter(result.summary, 'saved to');
    expect(pdfPath).toMatch(/\.pdf$/);
    expect(await readFile(pdfPath)).toEqual(PDF);
    expect(extractPdfText).toHaveBeenCalledWith(pdfPath, { sandbox: undefined, signal: undefined });

    // The recap reads the text file back out of the summary, as for any saved page.
    const saved = parseSavedPage(result.summary);
    expect(saved?.path).toBe(pdfPath.replace(/\.pdf$/, '.txt'));
    expect(await readFile(saved!.path, 'utf8')).toBe('Pin 1 is 3V3 power\n');

    expect(result.payload!.startsWith(UNTRUSTED_PAGE_HEADER)).toBe(true);
    expect(result.payload).toContain('text extracted with pdftotext');
    expect(result.payload).toContain('Pin 1 is 3V3 power');
  });

  it('serves a second fetch of the URL from the saved text', async () => {
    respond(PDF, 'application/pdf');
    extractPdfText.mockResolvedValue({ ok: true, text: 'Pin 1\n', via: 'PDFKit', cut: false });
    const first = await fetchUrlTool.run({ url: 'https://example.com/a.pdf' }, { cwd: '/tmp' });
    pathAfter(first.summary, 'saved to');
    const again = await fetchUrlTool.run({ url: 'https://example.com/a.pdf' }, { cwd: '/tmp' });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(again.summary).toContain('served from the saved copy');
    expect(again.payload).toContain('Pin 1');
  });

  it('takes a PDF sent as octet-stream by its magic', async () => {
    respond(PDF, 'application/octet-stream');
    extractPdfText.mockResolvedValue({ ok: true, text: 'x\n', via: 'pdftotext', cut: false });
    const result = await fetchUrlTool.run({ url: 'https://example.com/dl' }, { cwd: '/tmp' });
    expect(pathAfter(result.summary, 'saved to')).toMatch(/\.pdf$/);
  });

  it('still refuses an octet-stream that is not a PDF, and saves nothing', async () => {
    respond(Buffer.from('PK\x03\x04 zip bytes'), 'application/octet-stream');
    const result = await fetchUrlTool.run({ url: 'https://example.com/x.zip' }, { cwd: '/tmp' });
    expect(result.summary).toContain('not a text page (content-type application/octet-stream)');
    expect(extractPdfText).not.toHaveBeenCalled();
  });

  it('keeps the PDF and names it when no text comes out', async () => {
    respond(PDF, 'application/pdf');
    ocrPdfPages.mockResolvedValue({ ok: false, reason: 'unavailable', detail: 'needs macOS' });
    extractPdfText.mockResolvedValue({
      ok: false,
      reason: 'no-text',
      detail: 'no text layer (a scan?)',
    });
    const result = await fetchUrlTool.run({ url: 'https://example.com/scan.pdf' }, { cwd: '/tmp' });
    const pdfPath = pathAfter(result.summary, 'PDF saved to');
    expect(result.summary).toContain('no text extracted: no text layer (a scan?)');
    expect(result.payload).toContain(pdfPath);
    expect(result.payload).toContain('Do not fetch the URL again');
    // Nothing to read back, so the recap does not list it.
    expect(parseSavedPage(result.summary)).toBeNull();
  });

  it('refuses a PDF as before with REIKA_SPILL=0, since there is nowhere to save it', async () => {
    process.env.REIKA_SPILL = '0';
    respond(PDF, 'application/pdf');
    const result = await fetchUrlTool.run({ url: 'https://example.com/a.pdf' }, { cwd: '/tmp' });
    expect(result.summary).toContain('not a text page (content-type application/pdf)');
    expect(extractPdfText).not.toHaveBeenCalled();
  });

  it('does not name a path to a model that cannot read one (#377)', async () => {
    respond(PDF, 'application/pdf');
    extractPdfText.mockResolvedValue({ ok: true, text: 'Pin 1\n', via: 'pdftotext', cut: false });
    const result = await fetchUrlTool.run(
      { url: 'https://example.com/a.pdf' },
      { cwd: '/tmp', toolNames: new Set(['fetch_url', 'search']) },
    );
    expect(result.summary).not.toContain('saved to');
    expect(result.payload).toContain('Pin 1');
    expect(result.payload).not.toContain('saved to');
  });

  it('refuses a PDF whose declared length is over the limit, before reading it', async () => {
    respond(PDF, 'application/pdf', { 'content-length': String(40 * 1024 * 1024) });
    const result = await fetchUrlTool.run({ url: 'https://example.com/big.pdf' }, { cwd: '/tmp' });
    expect(result.summary).toContain('a PDF over the 25MB limit (40MB), not downloaded');
    expect(result.summary).not.toContain('saved to');
    expect(extractPdfText).not.toHaveBeenCalled();
  });

  it('refuses a PDF that streams past the limit with no length declared', async () => {
    const big = Buffer.alloc(25 * 1024 * 1024 + 1, 0x20);
    PDF.copy(big);
    respond(big, 'application/pdf');
    const result = await fetchUrlTool.run({ url: 'https://example.com/big.pdf' }, { cwd: '/tmp' });
    expect(result.summary).toContain('a PDF over the 25MB limit, not downloaded');
    expect(extractPdfText).not.toHaveBeenCalled();
  });

  it('says so when the extracted text was cut at its cap', async () => {
    respond(PDF, 'application/pdf');
    extractPdfText.mockResolvedValue({ ok: true, text: 'Pin 1\n', via: 'pdftotext', cut: true });
    const result = await fetchUrlTool.run({ url: 'https://example.com/a.pdf' }, { cwd: '/tmp' });
    pathAfter(result.summary, 'saved to');
    expect(result.payload).toContain('The text ran past 64MB and was cut there.');
  });

  describe('a scanned PDF', () => {
    const batch = (from: number, count: number, total: number): PdfOcr => ({
      ok: true,
      total,
      from,
      pages: Array.from({ length: count }, (_, i) => `scanned text ${from + i + 1}`),
      next: from + count < total ? from + count : null,
    });

    beforeEach(() => {
      respond(PDF, 'application/pdf');
      extractPdfText.mockResolvedValue({ ok: false, reason: 'no-text', detail: 'no text layer' });
    });

    it('recognizes a batch at a time, the next one on a repeat fetch, with no request', async () => {
      ocrPdfPages
        .mockResolvedValueOnce(batch(0, 20, 45))
        .mockResolvedValueOnce(batch(20, 20, 45))
        .mockResolvedValueOnce(batch(40, 5, 45));
      const url = 'https://example.com/scan.pdf';

      const first = await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      const pdfPath = pathAfter(first.summary, 'saved to');
      expect(first.summary).toContain('scanned PDF');
      expect(first.summary).toContain('OCR pages 1–20 of 45');
      expect(first.payload).toContain('--- page 1 ---\nscanned text 1');
      expect(first.payload).toContain('25 more pages not recognized yet');
      expect(first.payload).toContain('recognize the next 20');
      const text = parseSavedPage(first.summary)!.path;
      expect(text).toBe(pdfPath.replace(/\.pdf$/, '.txt'));

      const budget = { searches: { used: 0, max: 3 }, fetches: { used: 0, max: 1 } };
      const second = await fetchUrlTool.run({ url }, { cwd: '/tmp', webBudget: budget });
      expect(ocrPdfPages).toHaveBeenLastCalledWith(
        pdfPath,
        20,
        expect.objectContaining({ sandbox: undefined, langs: undefined, signal: undefined }),
      );
      expect(second.summary).toContain('OCR pages 21–40 of 45');
      expect(second.payload).toContain('5 more pages');
      expect(second.payload).toContain('recognize the next 5');
      expect(second.payload).not.toContain('scanned text 1\n');

      const third = await fetchUrlTool.run({ url }, { cwd: '/tmp', webBudget: budget });
      expect(third.payload).toContain('All 45 pages recognized');
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(budget.fetches.used).toBe(0);

      const saved = await readFile(text, 'utf8');
      expect(saved).toContain('--- page 1 ---');
      expect(saved).toContain('--- page 45 ---\nscanned text 45');

      // Done: a fourth fetch is the ordinary saved-page repeat.
      const fourth = await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      expect(fourth.summary).toContain('served from the saved copy');
      expect(ocrPdfPages).toHaveBeenCalledTimes(3);
    });

    it('reports a failed later batch and stops offering more', async () => {
      ocrPdfPages
        .mockResolvedValueOnce(batch(0, 20, 30))
        .mockResolvedValueOnce({ ok: false, reason: 'failed', detail: 'PDFKit: boom' });
      const url = 'https://example.com/scan.pdf';
      pathAfter((await fetchUrlTool.run({ url }, { cwd: '/tmp' })).summary, 'saved to');
      const second = await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      expect(second.summary).toBe(
        `Fetch failed: ${url} (OCR of the scanned PDF failed: PDFKit: boom)`,
      );
    });

    it('narrates the batch in the live area, page by page', async () => {
      ocrPdfPages.mockImplementation(async (_path, from, opts) => {
        opts?.onRendered?.(from + 1, from + 3, 3);
        for (let n = from + 1; n <= from + 3; n++) opts?.onPage?.(n);
        return batch(from, 3, 3);
      });
      let live = '';
      await fetchUrlTool.run(
        { url: 'https://example.com/scan.pdf' },
        { cwd: '/tmp', onProgress: chunk => (live += chunk) },
      );
      expect(live).toBe(
        'Scanned PDF with no text layer; rendering pages for OCR…\n' +
          'Reading pages 1–3 of 3 with OCR: 1 2 3\n',
      );
    });
  });
});
