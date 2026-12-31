import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetSpillDir } from './_spill.js';
import type * as SpillModule from './_spill.js';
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

const spillSibling = vi.hoisted(() => vi.fn<(typeof SpillModule)['spillSibling']>());
vi.mock('./_spill.js', async importOriginal => {
  const actual = await importOriginal<typeof SpillModule>();
  spillSibling.mockImplementation(actual.spillSibling);
  return { ...actual, spillSibling };
});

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
      pages: [],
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
    extractPdfText.mockResolvedValue({
      ok: true,
      text: 'Pin 1\n',
      pages: ['Pin 1\n'],
      via: 'PDFKit',
      cut: false,
    });
    const first = await fetchUrlTool.run({ url: 'https://example.com/a.pdf' }, { cwd: '/tmp' });
    pathAfter(first.summary, 'saved to');
    const again = await fetchUrlTool.run({ url: 'https://example.com/a.pdf' }, { cwd: '/tmp' });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(again.summary).toContain('served from the saved copy');
    expect(again.payload).toContain('Pin 1');
  });

  it('takes a PDF sent as octet-stream by its magic', async () => {
    respond(PDF, 'application/octet-stream');
    extractPdfText.mockResolvedValue({
      ok: true,
      text: 'x\n',
      pages: ['x\n'],
      via: 'pdftotext',
      cut: false,
    });
    const result = await fetchUrlTool.run({ url: 'https://example.com/dl' }, { cwd: '/tmp' });
    expect(pathAfter(result.summary, 'saved to')).toMatch(/\.pdf$/);
  });

  it('still refuses an octet-stream that is not a PDF, and saves nothing', async () => {
    respond(Buffer.from('PK\x03\x04 zip bytes'), 'application/octet-stream');
    const result = await fetchUrlTool.run({ url: 'https://example.com/x.zip' }, { cwd: '/tmp' });
    expect(result.summary).toContain('not a text page (content-type application/octet-stream)');
    expect(extractPdfText).not.toHaveBeenCalled();
  });

  it('finds the header past the first byte when the server declared a PDF (#1515)', async () => {
    extractPdfText.mockResolvedValue({
      ok: true,
      text: 'Pin 1\n',
      pages: ['Pin 1\n'],
      via: 'pdftotext',
      cut: false,
    });
    // A leading newline: pdftotext and PDFKit both read the file, and readers accept the header
    // a little further in.
    const shifted = Buffer.concat([Buffer.from('\n'), PDF]);
    respond(shifted, 'application/pdf');
    const accepted = await fetchUrlTool.run({ url: 'https://example.com/1.pdf' }, { cwd: '/tmp' });
    const pdfPath = pathAfter(accepted.summary, 'saved to');
    expect(await readFile(pdfPath)).toEqual(shifted);

    // An octet-stream has only the magic to vouch for it, so it still has to open with it.
    respond(shifted, 'application/octet-stream');
    const refused = await fetchUrlTool.run({ url: 'https://example.com/2.pdf' }, { cwd: '/tmp' });
    expect(refused.summary).toContain('not a text page (content-type application/octet-stream)');
  });

  it.each([
    { offset: 1019, taken: true },
    { offset: 1020, taken: false },
  ])('looks for the header in the first 1,024 bytes only: $offset', async ({ offset, taken }) => {
    extractPdfText.mockResolvedValue({
      ok: true,
      text: 'Pin 1\n',
      pages: ['Pin 1\n'],
      via: 'pdftotext',
      cut: false,
    });
    respond(Buffer.concat([Buffer.alloc(offset, 0x20), PDF]), 'application/x-pdf');
    const result = await fetchUrlTool.run({ url: 'https://example.com/a.pdf' }, { cwd: '/tmp' });
    if (taken) pathAfter(result.summary, 'saved to');
    else expect(result.summary).toContain('not a text page (content-type application/x-pdf)');
  });

  it('does not record the URL as a source when the PDF could not be saved (#1515)', async () => {
    respond(PDF, 'application/pdf');
    const gone = await mkdtemp(join(tmpdir(), 'reika-gone-'));
    await rm(gone, { recursive: true, force: true });
    const tmp = process.env.TMPDIR;
    process.env.TMPDIR = gone;
    try {
      const fetchedUrls = new Set<string>();
      const result = await fetchUrlTool.run(
        { url: 'https://example.com/a.pdf' },
        { cwd: '/tmp', fetchedUrls },
      );
      expect(result.summary).toBe(
        'Fetch failed: https://example.com/a.pdf (a PDF, and it could not be saved)',
      );
      expect([...fetchedUrls]).toEqual([]);
      expect(extractPdfText).not.toHaveBeenCalled();
    } finally {
      if (tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmp;
    }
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
    extractPdfText.mockResolvedValue({
      ok: true,
      text: 'Pin 1\n',
      pages: ['Pin 1\n'],
      via: 'pdftotext',
      cut: false,
    });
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

  it('calls an octet-stream over the limit a file, since the server never said PDF (#1515)', async () => {
    respond(PDF, 'application/octet-stream', {
      'content-length': String(30 * 1024 * 1024),
    });
    const result = await fetchUrlTool.run({ url: 'https://example.com/a.zip' }, { cwd: '/tmp' });
    expect(result.summary).toBe(
      'Fetch failed: https://example.com/a.zip (a file over the 25MB limit (30MB), not downloaded. ' +
        'Its text cannot be read from part of the file)',
    );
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
    extractPdfText.mockResolvedValue({
      ok: true,
      text: 'Pin 1\n',
      pages: ['Pin 1\n'],
      via: 'pdftotext',
      cut: true,
    });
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

    it('keeps the scan when a batch is cancelled, so the next fetch retries the same pages', async () => {
      ocrPdfPages
        .mockResolvedValueOnce(batch(0, 20, 45))
        .mockResolvedValueOnce({
          ok: false,
          reason: 'failed',
          detail: 'PDFKit: aborted',
          stopped: 'cancelled',
        })
        .mockResolvedValueOnce(batch(20, 20, 45));
      const url = 'https://example.com/scan.pdf';
      const pdfPath = pathAfter(
        (await fetchUrlTool.run({ url }, { cwd: '/tmp' })).summary,
        'saved to',
      );
      const cancelled = await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      expect(cancelled.summary).toBe(
        `Fetch failed: ${url} (OCR of the scanned PDF failed: PDFKit: aborted)`,
      );
      const retried = await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      expect(ocrPdfPages).toHaveBeenLastCalledWith(pdfPath, 20, expect.anything());
      expect(retried.summary).toContain('OCR pages 21–40 of 45');
      expect(retried.payload).toContain('--- page 21 ---\nscanned text 21');
      // From the saved PDF, not a second request.
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('keeps the scan when the first batch is cancelled, so the next fetch reads the saved PDF', async () => {
      ocrPdfPages
        .mockResolvedValueOnce({
          ok: false,
          reason: 'failed',
          detail: 'PDFKit: aborted',
          stopped: 'cancelled',
        })
        .mockResolvedValueOnce(batch(0, 20, 45));
      const url = 'https://example.com/scan.pdf';
      const first = await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      const pdfPath = pathAfter(first.summary, 'saved to');
      expect(first.summary).toContain('OCR of the scanned PDF failed: PDFKit: aborted');
      expect(first.payload).toContain(`The PDF is saved to ${pdfPath}.`);
      const retried = await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      expect(ocrPdfPages).toHaveBeenLastCalledWith(pdfPath, 0, expect.anything());
      expect(retried.summary).toContain('OCR pages 1–20 of 45');
      expect(retried.payload).toContain('--- page 1 ---\nscanned text 1');
      // From the saved PDF, not a second request.
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    const timeout: PdfOcr = {
      ok: false,
      reason: 'failed',
      detail: 'PDFKit: timed out after 60s',
      stopped: 'timeout',
    };
    const cancel: PdfOcr = {
      ok: false,
      reason: 'failed',
      detail: 'PDFKit: aborted',
      stopped: 'cancelled',
    };
    const url = 'https://example.com/scan.pdf';

    it('retries a timed-out batch once, then gives the scan up', async () => {
      (globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        async () =>
          new Response(new Uint8Array(PDF), { headers: { 'content-type': 'application/pdf' } }),
      );
      ocrPdfPages.mockResolvedValue(timeout);
      const first = await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      pathAfter(first.summary, 'saved to');
      expect(first.payload).toContain('Call fetch_url on the same URL again');
      const second = await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      expect(second).toEqual({
        summary: `Fetch failed: ${url} (OCR of the scanned PDF failed: PDFKit: timed out after 60s, twice in a row. Do not fetch the URL again)`,
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      // Given up: another fetch is an ordinary request, which the turn's budget bounds.
      await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it('forgets a timeout once a batch succeeds', async () => {
      ocrPdfPages
        .mockResolvedValueOnce(timeout)
        .mockResolvedValueOnce(batch(0, 20, 45))
        .mockResolvedValueOnce(timeout)
        .mockResolvedValueOnce(batch(20, 20, 45));
      pathAfter((await fetchUrlTool.run({ url }, { cwd: '/tmp' })).summary, 'saved to');
      await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      const last = await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      expect(last.summary).toContain('OCR pages 21–40 of 45');
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('keeps the scan however often it is cancelled', async () => {
      ocrPdfPages.mockResolvedValue(cancel);
      pathAfter((await fetchUrlTool.run({ url }, { cwd: '/tmp' })).summary, 'saved to');
      for (let i = 0; i < 3; i++) {
        const again = await fetchUrlTool.run({ url }, { cwd: '/tmp' });
        expect(again.summary).toBe(
          `Fetch failed: ${url} (OCR of the scanned PDF failed: PDFKit: aborted)`,
        );
      }
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('records the URL as a source only once a page was read', async () => {
      ocrPdfPages.mockResolvedValueOnce(cancel).mockResolvedValue(batch(0, 20, 45));
      const fetchedUrls = new Set<string>();
      const stopped = await fetchUrlTool.run({ url }, { cwd: '/tmp', fetchedUrls });
      pathAfter(stopped.summary, 'saved to');
      expect([...fetchedUrls]).toEqual([]);
      await fetchUrlTool.run({ url }, { cwd: '/tmp', fetchedUrls });
      expect([...fetchedUrls]).toEqual([url]);
    });

    it('names no path for a stopped batch to a model that cannot read one', async () => {
      ocrPdfPages.mockResolvedValue(cancel);
      const result = await fetchUrlTool.run(
        { url },
        { cwd: '/tmp', toolNames: new Set(['fetch_url', 'search']) },
      );
      expect(result.payload).toContain('Call fetch_url on the same URL again');
      expect(result.summary + result.payload).not.toContain('saved to');
    });

    it('does not record the URL as a source of a new turn when the batch fails', async () => {
      ocrPdfPages
        .mockResolvedValueOnce(batch(0, 20, 30))
        .mockResolvedValueOnce({ ok: false, reason: 'failed', detail: 'PDFKit: boom' });
      const url = 'https://example.com/scan.pdf';
      const firstTurn = new Set<string>();
      await fetchUrlTool.run({ url }, { cwd: '/tmp', fetchedUrls: firstTurn });
      expect([...firstTurn]).toEqual([url]);
      const laterTurn = new Set<string>();
      const failed = await fetchUrlTool.run({ url }, { cwd: '/tmp', fetchedUrls: laterTurn });
      expect(failed.summary).toContain('OCR of the scanned PDF failed: PDFKit: boom');
      expect([...laterTurn]).toEqual([]);
    });

    it('says how much of a cut batch was shown, and where the rest is', async () => {
      const page = 'x'.repeat(70 * 1024);
      ocrPdfPages.mockResolvedValueOnce({ ok: true, total: 1, from: 0, pages: [page], next: null });
      const url = 'https://example.com/scan.pdf';
      const result = await fetchUrlTool.run({ url }, { cwd: '/tmp' });
      const text = parseSavedPage(result.summary)!.path;
      const batchChars = `--- page 1 ---\n${page}`.length;
      expect(result.payload).toContain(`Showing 65536 of ${batchChars} chars of this batch`);
      expect(result.payload).toContain(text);
      expect(result.payload).toContain('Do not re-run this fetch for the rest of this batch.');
    });

    it('says a cut batch cannot be read further when there is no file the model can open', async () => {
      const pages = ['x'.repeat(70 * 1024)];
      ocrPdfPages.mockResolvedValue({ ok: true, total: 1, from: 0, pages, next: null });
      const pathless = await fetchUrlTool.run(
        { url },
        { cwd: '/tmp', toolNames: new Set(['fetch_url', 'search']) },
      );
      expect(pathless.payload).toContain('The rest is not reachable in this mode');
      expect(pathless.payload).not.toContain('.txt');

      respond(PDF, 'application/pdf');
      spillSibling.mockResolvedValueOnce(null);
      const other = 'https://example.com/other.pdf';
      const unsaved = await fetchUrlTool.run({ url: other }, { cwd: '/tmp' });
      pathAfter(unsaved.summary, 'saved to');
      expect(unsaved.payload).toContain('The rest could not be saved');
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

describe('fetch_url downloading a PDF slowly (#1207)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    extractPdfText.mockResolvedValue({
      ok: true,
      text: 'Pin 1\n',
      pages: ['Pin 1\n'],
      via: 'pdftotext',
      cut: false,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // A body of `chunks` pieces, each arriving `gapMs` after the last, `Infinity` pieces for one that
  // never ends. The first piece carries the PDF magic.
  function slowPdf(chunks: number, gapMs: number, chunkBytes = 100 * 1024, declare = true): void {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent >= chunks) return controller.close();
        await new Promise(r => setTimeout(r, gapMs));
        const chunk = new Uint8Array(chunkBytes);
        if (sent === 0) chunk.set(PDF.subarray(0, 8));
        sent++;
        controller.enqueue(chunk);
      },
    });
    const headers: Record<string, string> = { 'content-type': 'application/pdf' };
    if (declare && Number.isFinite(chunks)) headers['content-length'] = String(chunks * chunkBytes);
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Response(body, { status: 200, headers }),
    );
  }

  async function run(ms: number, ctx: Partial<Parameters<typeof fetchUrlTool.run>[1]> = {}) {
    let live = '';
    const pending = fetchUrlTool.run(
      { url: 'https://example.com/manual.pdf' },
      { cwd: '/tmp', onProgress: c => (live += c), ...ctx },
    );
    await vi.advanceTimersByTimeAsync(ms);
    return { result: await pending, live: () => live };
  }

  it('finishes a download that runs past 15s while data keeps arriving', async () => {
    slowPdf(10, 2_500);
    const { result, live } = await run(30_000);
    expect(result.summary).toMatch(/^Fetched .*\(PDF, 1000KB, saved to /);
    pathAfter(result.summary, 'saved to');
    expect(live()).toBe('Downloading PDF (1.0 MB): 10% 20% 30% 40% 50% 60% 70% 80% 90% 100%\n');
  });

  it('counts megabytes when no length is declared', async () => {
    slowPdf(5, 1_000, 1024 * 1024, false);
    const { result, live } = await run(10_000);
    pathAfter(result.summary, 'saved to');
    expect(live()).toBe('Downloading PDF: 2 MB 4 MB\n');
  });

  it('shows no progress for a download that is over within a second', async () => {
    slowPdf(3, 100);
    const { result, live } = await run(1_000);
    pathAfter(result.summary, 'saved to');
    expect(live()).toBe('');
  });

  it('gives up when no data arrives for 15s, and says how far it got', async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(PDF));
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/pdf', 'content-length': '2097152' },
        },
      ),
    );
    const { result } = await run(20_000);
    expect(result.summary).toBe(
      'Fetch failed: https://example.com/manual.pdf (the PDF download stalled: no data for 15s after 0.0 MB of 2.0 MB)',
    );
  });

  // These pieces of a declared PDF, then silence.
  function stallAfter(...pieces: Uint8Array[]): void {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const piece of pieces) controller.enqueue(piece);
          },
        }),
        { status: 200, headers: { 'content-type': 'application/pdf' } },
      ),
    );
  }

  it.each([0, 3])('calls it a stall when only %s bytes arrived', async bytes => {
    if (bytes) stallAfter(new Uint8Array(PDF.subarray(0, bytes)));
    else stallAfter();
    const { result } = await run(20_000);
    expect(result.summary).toBe(
      'Fetch failed: https://example.com/manual.pdf (the PDF download stalled: no data for 15s after 0.0 MB)',
    );
  });

  it('refuses a declared PDF with no header as soon as the window is full', async () => {
    stallAfter(new Uint8Array(1024));
    const { result } = await run(100);
    expect(result.summary).toContain('not a text page (content-type application/pdf)');
  });

  it('finds a header split across chunks', async () => {
    const pieces = [Buffer.from('\n\n\n\n\n%P'), PDF.subarray(2)].map(b => new Uint8Array(b));
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const piece of pieces) controller.enqueue(piece);
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'application/pdf' } },
      ),
    );
    const { result } = await run(100);
    pathAfter(result.summary, 'saved to');
  });

  it('reports a cancel as a cancel before the header was checked', async () => {
    stallAfter(new Uint8Array(100));
    const turn = new AbortController();
    setTimeout(() => turn.abort(), 1_000);
    const { result } = await run(2_000, { signal: turn.signal });
    expect(result.summary).toContain('the PDF download was stopped at 0.0 MB');
  });

  // A declared PDF whose bytes hold no header and then stall is not a PDF, not a stalled PDF (#1515).
  it('still refuses a body with no PDF header when it stalls before the window is full', async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]));
          },
        }),
        { status: 200, headers: { 'content-type': 'application/pdf' } },
      ),
    );
    const { result } = await run(20_000);
    expect(result.summary).toBe(
      'Fetch failed: https://example.com/manual.pdf (not a text page (content-type application/pdf) — nothing to extract)',
    );
  });

  it('gives up at the ceiling even while data keeps arriving', async () => {
    slowPdf(Infinity, 10_000, 1024);
    const { result } = await run(6 * 60_000);
    expect(result.summary).toMatch(
      /\(the PDF download was still running after 5 minutes, at 0\.0 MB\)$/,
    );
  });

  it('stops on the turn being aborted', async () => {
    slowPdf(100, 1_000);
    const turn = new AbortController();
    setTimeout(() => turn.abort(), 3_000);
    const { result } = await run(5_000, { signal: turn.signal });
    expect(result.summary).toMatch(
      /^Fetch failed: https:\/\/example\.com\/manual\.pdf \(the PDF download was stopped at 0\.\d MB of 9\.8 MB\)$/,
    );
    expect(extractPdfText).not.toHaveBeenCalled();
  });
});
