import { readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetSpillDir } from './_spill.js';
import { fetchUrlTool, parseSavedPage, resetSavedPages, UNTRUSTED_PAGE_HEADER } from './fetch.js';
import type { PdfText } from './_pdftext.js';

const extractPdfText = vi.hoisted(() =>
  vi.fn<(path: string, opts?: { sandbox?: boolean }) => Promise<PdfText>>(),
);
vi.mock('./_pdftext.js', () => ({ extractPdfText }));

const originalFetch = globalThis.fetch;
const dirs: string[] = [];

beforeEach(() => {
  globalThis.fetch = vi.fn();
  resetSpillDir();
  resetSavedPages();
  process.env.REIKA_SPILL = '1';
  extractPdfText.mockReset();
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  delete process.env.REIKA_SPILL;
  resetSpillDir();
  resetSavedPages();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n');

function respond(body: Buffer, type: string): void {
  (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
    new Response(new Uint8Array(body), { status: 200, headers: { 'content-type': type } }),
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
    extractPdfText.mockResolvedValue({ ok: true, text: 'Pin 1 is 3V3 power\n', via: 'pdftotext' });
    const result = await fetchUrlTool.run({ url: 'https://example.com/rpi.pdf' }, { cwd: '/tmp' });

    const pdfPath = pathAfter(result.summary, 'saved to');
    expect(pdfPath).toMatch(/\.pdf$/);
    expect(await readFile(pdfPath)).toEqual(PDF);
    expect(extractPdfText).toHaveBeenCalledWith(pdfPath, { sandbox: undefined });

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
    extractPdfText.mockResolvedValue({ ok: true, text: 'Pin 1\n', via: 'PDFKit' });
    const first = await fetchUrlTool.run({ url: 'https://example.com/a.pdf' }, { cwd: '/tmp' });
    pathAfter(first.summary, 'saved to');
    const again = await fetchUrlTool.run({ url: 'https://example.com/a.pdf' }, { cwd: '/tmp' });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(again.summary).toContain('served from the saved copy');
    expect(again.payload).toContain('Pin 1');
  });

  it('takes a PDF sent as octet-stream by its magic', async () => {
    respond(PDF, 'application/octet-stream');
    extractPdfText.mockResolvedValue({ ok: true, text: 'x\n', via: 'pdftotext' });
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
    extractPdfText.mockResolvedValue({ ok: true, text: 'Pin 1\n', via: 'pdftotext' });
    const result = await fetchUrlTool.run(
      { url: 'https://example.com/a.pdf' },
      { cwd: '/tmp', toolNames: new Set(['fetch_url', 'search']) },
    );
    expect(result.summary).not.toContain('saved to');
    expect(result.payload).toContain('Pin 1');
    expect(result.payload).not.toContain('saved to');
  });
});
