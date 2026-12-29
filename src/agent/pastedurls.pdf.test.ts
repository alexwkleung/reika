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

// The sidecar `.txt` failing to land is what puts the paste's cut on its "call fetch_url" wording.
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
