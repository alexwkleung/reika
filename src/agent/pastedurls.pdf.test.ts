import { readFile, rm } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchUrlTool, resetSavedPages } from '../tools/fetch.js';
import { resetSpillDir, spillDir } from '../tools/_spill.js';
import type * as PdfTextModule from '../tools/_pdftext.js';
import type { PdfText } from '../tools/_pdftext.js';
import type * as SpillModule from '../tools/_spill.js';
import { expandPastedUrls } from './pastedurls.js';

const extractPdfText = vi.hoisted(() => vi.fn<() => Promise<PdfText>>());
const ocrPdfPages = vi.hoisted(() => vi.fn<(typeof PdfTextModule)['ocrPdfPages']>());
vi.mock('../tools/_pdftext.js', async importOriginal => ({
  ...(await importOriginal<typeof PdfTextModule>()),
  extractPdfText,
  ocrPdfPages,
}));

// With no sidecar `.txt`, the paste's cut says "call fetch_url" for a text layer and names the PDF
// for a scan.
const spillSibling = vi.hoisted(() => vi.fn<(typeof SpillModule)['spillSibling']>());
vi.mock('../tools/_spill.js', async importOriginal => {
  const actual = await importOriginal<typeof SpillModule>();
  spillSibling.mockImplementation(actual.spillSibling);
  return { ...actual, spillSibling };
});

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n');
const URL_ = 'https://example.com/drawings/part.pdf';
const PROMPT = `read ${URL_}`;
const opts = { mode: 'ask' as const, cwd: '/tmp' };
const originalFetch = globalThis.fetch;
const fetchMock = vi.fn<typeof fetch>();

function textLayer(text: string): void {
  extractPdfText.mockResolvedValue({ ok: true, text, pages: [text], via: 'pdftotext', cut: false });
}

beforeEach(() => {
  vi.stubEnv('REIKA_SPILL', '1');
  resetSpillDir();
  resetSavedPages();
  extractPdfText.mockReset();
  ocrPdfPages.mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(
    async () =>
      new Response(new Uint8Array(PDF), { headers: { 'content-type': 'application/pdf' } }),
  );
  globalThis.fetch = fetchMock;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await rm(spillDir(), { recursive: true, force: true });
  resetSpillDir();
  resetSavedPages();
  vi.unstubAllEnvs();
});

describe('a pasted link to a PDF', () => {
  it('gives the model its text and the path of the saved PDF', async () => {
    textLayer('Width 46.2 mm');
    const onPdf = vi.fn();
    const r = await expandPastedUrls(PROMPT, { ...opts, onPdf });
    expect(r.fetched).toEqual([URL_]);
    expect(r.notices).toEqual([{ text: expect.stringContaining('PDF'), tone: 'info' }]);
    expect(r.blocks[0]).toContain('Width 46.2 mm');
    const path = /saved to (\S+\.pdf)/.exec(r.blocks[0])![1];
    expect(await readFile(path)).toEqual(PDF);
    expect(onPdf).toHaveBeenCalledWith('part.pdf');
  });

  it('cuts a long text and names the file that holds the rest', async () => {
    textLayer('x'.repeat(20_000));
    const [block] = (await expandPastedUrls(PROMPT, opts)).blocks;
    expect(block.length).toBeLessThan(9000);
    const path = /truncated — the full text is in (\S+)\)/.exec(block)![1];
    expect((await readFile(path, 'utf8')).trimEnd()).toHaveLength(20_000);
  });

  it('shows a text just under the cut whole, with no footer about reading the file', async () => {
    textLayer('x'.repeat(7700));
    const [block] = (await expandPastedUrls(PROMPT, { ...opts, canFetch: false })).blocks;
    expect(block).toContain('x'.repeat(7700));
    expect(block).not.toContain('truncated');
    expect(block).not.toContain('offset/limit');
    expect(block).toMatch(/full page saved to \S+\.txt/);
  });

  it('is served from the saved copy when the model fetches the link again', async () => {
    textLayer('Width 46.2 mm');
    await expandPastedUrls(PROMPT, opts);
    const again = await fetchUrlTool.run({ url: URL_ }, { cwd: '/tmp' });
    expect(again.payload).toContain('Width 46.2 mm');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // #1489: with no text file to point at and no `fetch_url` in the turn, the cut names nothing.
  it('drops the fetch_url wording for a cut text with no file to point at, in a turn without it', async () => {
    textLayer('x'.repeat(20_000));
    spillSibling.mockResolvedValueOnce(null);
    const [has] = (await expandPastedUrls(PROMPT, opts)).blocks;
    expect(has).toContain('…(truncated — call fetch_url for the full text)');
    spillSibling.mockResolvedValueOnce(null);
    const [lacks] = (await expandPastedUrls(PROMPT, { ...opts, canFetch: false })).blocks;
    expect(lacks).toContain('…(truncated)');
    expect(lacks).not.toContain('fetch_url');
  });

  it('names no fetch_url for a scan in a turn without it, and keeps the path of the text so far', async () => {
    extractPdfText.mockResolvedValue({ ok: false, reason: 'no-text', detail: 'no text layer' });
    ocrPdfPages.mockResolvedValue({
      ok: true,
      total: 30,
      from: 0,
      pages: Array.from({ length: 20 }, () => 'scanned text'),
      next: 20,
    });
    const [named] = (await expandPastedUrls(PROMPT, opts)).blocks;
    expect(named).toContain('10 more pages not recognized yet. Call fetch_url on the same URL');
    const [lacks] = (await expandPastedUrls(PROMPT, { ...opts, canFetch: false })).blocks;
    expect(lacks).toContain('10 more pages not recognized yet.');
    expect(lacks).toMatch(/Every page recognized so far is in \S+\.txt\./);
    expect(lacks).not.toContain('fetch_url');
  });

  it.each([true, false])(
    'names the PDF for a short scan with no saved text (canFetch: %s)',
    async canFetch => {
      extractPdfText.mockResolvedValue({ ok: false, reason: 'no-text', detail: 'no text layer' });
      ocrPdfPages.mockResolvedValue({
        ok: true,
        total: 30,
        from: 0,
        pages: Array.from({ length: 20 }, () => 'short'),
        next: 20,
      });
      spillSibling.mockResolvedValueOnce(null);
      const [block] = (await expandPastedUrls(PROMPT, { ...opts, canFetch })).blocks;
      expect(block).not.toContain('truncated');
      expect(block).not.toContain('.txt');
      expect(block).toContain('10 more pages not recognized yet.');
      expect(block.includes('Call fetch_url')).toBe(canFetch);
      const path = /saved to (.+?\.pdf); OCR/.exec(block)?.[1];
      expect(path).toBeDefined();
      expect(await readFile(path!)).toEqual(PDF);
    },
  );

  // #1491: a scan still being recognized holds only the pages read so far, and a scan with no
  // `.txt` has only its PDF to point at.
  describe('a pasted scan past the cut', () => {
    const longPage = 'scanned text '.repeat(40);

    function scanned(next: number | null, pages: number, total = 30): void {
      extractPdfText.mockResolvedValue({ ok: false, reason: 'no-text', detail: 'no text layer' });
      ocrPdfPages.mockResolvedValue({
        ok: true,
        total,
        from: 0,
        pages: Array.from({ length: pages }, () => longPage),
        next,
      });
    }

    it('words the cut as the text so far while pages are left', async () => {
      scanned(20, 20);
      const [named] = (await expandPastedUrls(PROMPT, opts)).blocks;
      expect(named).toContain('10 more pages not recognized yet. Call fetch_url on the same URL');
      const path = /truncated — the text so far is in (\S+)\)/.exec(named)![1];
      expect(path).toMatch(/\.txt$/);
      expect(named).not.toContain('the full text is in');
      expect((await readFile(path, 'utf8')).length).toBeGreaterThan(8000);
    });

    it('keeps the text-so-far wording in a turn without fetch_url', async () => {
      scanned(20, 20);
      const [lacks] = (await expandPastedUrls(PROMPT, { ...opts, canFetch: false })).blocks;
      expect(lacks).toMatch(/truncated — the text so far is in \S+\.txt\)/);
      expect(lacks).not.toContain('fetch_url');
    });

    it('names the PDF when the text file could not be written', async () => {
      scanned(20, 20);
      spillSibling.mockResolvedValueOnce(null);
      const [named] = (await expandPastedUrls(PROMPT, opts)).blocks;
      const path = /truncated — the PDF is saved to (\S+)\)/.exec(named)![1];
      expect(path).toMatch(/\.pdf$/);
      expect(await readFile(path)).toEqual(PDF);
      expect(named).not.toContain('call fetch_url for the full text');
      // The footer still offers the next batch, which reads the saved PDF.
      expect(named).toContain('Call fetch_url on the same URL again');
      expect(named).not.toContain('Every page recognized so far is in');
    });

    it('names the PDF and no fetch_url in a turn without it', async () => {
      scanned(20, 20);
      spillSibling.mockResolvedValueOnce(null);
      const [lacks] = (await expandPastedUrls(PROMPT, { ...opts, canFetch: false })).blocks;
      expect(lacks).toMatch(/truncated — the PDF is saved to \S+\.pdf\)/);
      expect(lacks).not.toContain('fetch_url');
      expect(lacks).not.toContain('10 more pages not recognized yet. Call');
      expect(lacks).toContain('10 more pages not recognized yet.');
    });

    it('keeps the full-text wording once every page is recognized', async () => {
      scanned(null, 30);
      const [done] = (await expandPastedUrls(PROMPT, opts)).blocks;
      expect(done).toMatch(/truncated — the full text is in \S+\.txt\)/);
      expect(done).toContain('All 30 pages recognized');
    });

    it.each([true, false])(
      'names the PDF for a finished scan with no text file (canFetch %s)',
      async canFetch => {
        scanned(null, 30);
        spillSibling.mockResolvedValueOnce(null);
        const [done] = (await expandPastedUrls(PROMPT, { ...opts, canFetch })).blocks;
        const path = /truncated — the PDF is saved to (\S+)\)/.exec(done)![1];
        expect(await readFile(path)).toEqual(PDF);
        expect(done).not.toContain('fetch_url');
      },
    );

    it('marks the cut of a batch over the tool cap once', async () => {
      extractPdfText.mockResolvedValue({ ok: false, reason: 'no-text', detail: 'no text layer' });
      const pages = ['x'.repeat(70 * 1024)];
      ocrPdfPages.mockResolvedValue({ ok: true, total: 1, from: 0, pages, next: null });
      const [block] = (await expandPastedUrls(PROMPT, opts)).blocks;
      expect(block).toContain('truncated — the full text is in');
      expect(block).not.toContain('chars of this batch');
    });

    it.each([true, false])(
      'warns and counts nothing fetched when the first batch is stopped (canFetch %s)',
      async canFetch => {
        extractPdfText.mockResolvedValue({ ok: false, reason: 'no-text', detail: 'no text layer' });
        ocrPdfPages.mockResolvedValue({
          ok: false,
          reason: 'failed',
          detail: 'PDFKit: timed out after 60s',
          stopped: 'timeout',
        });
        const r = await expandPastedUrls(PROMPT, { ...opts, canFetch });
        expect(r.fetched).toEqual([]);
        expect(r.notices).toEqual([
          { text: expect.stringContaining('Fetch failed'), tone: 'warn' },
        ]);
        expect(r.blocks[0]).toContain('The PDF is saved to');
        expect(r.blocks[0].includes('Call fetch_url')).toBe(canFetch);
      },
    );

    it('keeps the full-text wording for a finished scan in a turn without fetch_url', async () => {
      scanned(null, 30);
      const [done] = (await expandPastedUrls(PROMPT, { ...opts, canFetch: false })).blocks;
      expect(done).toMatch(/truncated — the full text is in \S+\.txt\)/);
      expect(done).not.toContain('fetch_url');
    });
  });

  it('extracts nothing once the line is cancelled', async () => {
    const stop = new AbortController();
    fetchMock.mockImplementation(async () => {
      stop.abort();
      return new Response(new Uint8Array(PDF), { headers: { 'content-type': 'application/pdf' } });
    });
    const r = await expandPastedUrls(PROMPT, { ...opts, signal: stop.signal });
    expect(r.blocks).toEqual([]);
    expect(extractPdfText).not.toHaveBeenCalled();
  });

  it('is still refused with spilling off, since there is no file to keep it in', async () => {
    vi.stubEnv('REIKA_SPILL', '0');
    const r = await expandPastedUrls(PROMPT, opts);
    expect(r.blocks).toEqual([]);
    expect(r.notices[0]).toMatchObject({ tone: 'warn' });
  });
});
