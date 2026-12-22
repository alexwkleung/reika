import { readFile, rm } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchUrlTool, resetSavedPages } from '../tools/fetch.js';
import { resetSpillDir, spillDir } from '../tools/_spill.js';
import type * as PdfTextModule from '../tools/_pdftext.js';
import type { PdfText } from '../tools/_pdftext.js';
import { expandPastedUrls } from './pastedurls.js';

const extractPdfText = vi.hoisted(() => vi.fn<() => Promise<PdfText>>());
vi.mock('../tools/_pdftext.js', async importOriginal => ({
  ...(await importOriginal<typeof PdfTextModule>()),
  extractPdfText,
}));

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n');
const URL_ = 'https://example.com/drawings/part.pdf';
const PROMPT = `can we download this pdf? ${URL_}`;
const opts = { mode: 'ask' as const, cwd: '/tmp' };
const originalFetch = globalThis.fetch;
const fetchMock = vi.fn<typeof fetch>();

function textLayer(text: string): void {
  extractPdfText.mockResolvedValue({ ok: true, text, via: 'pdftotext', cut: false });
}

beforeEach(() => {
  vi.stubEnv('REIKA_SPILL', '1');
  resetSpillDir();
  resetSavedPages();
  extractPdfText.mockReset();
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

  it('is served from the saved copy when the model fetches the link again', async () => {
    textLayer('Width 46.2 mm');
    await expandPastedUrls(PROMPT, opts);
    const again = await fetchUrlTool.run({ url: URL_ }, { cwd: '/tmp' });
    expect(again.payload).toContain('Width 46.2 mm');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('names no path in chat, which cannot open one', async () => {
    textLayer('x'.repeat(20_000));
    const [block] = (await expandPastedUrls(PROMPT, { ...opts, canOpenFiles: false })).blocks;
    expect(block).not.toContain('saved to');
    expect(block).toContain('call fetch_url for the full text');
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
