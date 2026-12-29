import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OcrOutcome } from '../ocr/types.js';
import type { FigureReader } from '../types.js';
import type * as FiguresModule from './_pdffigures.js';
import type * as PdfTextModule from './_pdftext.js';
import type { PdfText } from './_pdftext.js';

const extractPdfText = vi.hoisted(() =>
  vi.fn<(path: string, opts?: { sandbox?: boolean }) => Promise<PdfText>>(),
);
const scanned = vi.hoisted(() => [] as number[][]);
let figurePages = new Set<number>();
vi.mock('./_pdftext.js', async importOriginal => ({
  ...(await importOriginal<typeof PdfTextModule>()),
  extractPdfText,
  ocrPdfPages: async () => ({ ok: false, reason: 'unavailable', detail: 'test' }),
  renderPdfPages: async (_path: string, from: number, _n: number, o: { dir: string }) => {
    const file = join(o.dir, `rendered-${from + 1}.png`);
    await writeFile(file, String(from + 1));
    return { total: 99, files: [file] };
  },
}));
vi.mock('./_pdffigures.js', async importOriginal => ({
  ...(await importOriginal<typeof FiguresModule>()),
  scanPdfPages: async (_path: string, pages: number[]) => {
    scanned.push(pages);
    return pages.map(page => ({ page }));
  },
  pageHasFigure: (scan: { page: number }) => figurePages.has(scan.page),
}));

const { fetchUrlTool, resetSavedPages } = await import('./fetch.js');
const { resetSpillDir, spillDir } = await import('./_spill.js');
const { readTool } = await import('./read.js');
const { resetPdfDocs } = await import('./_pdfread.js');
const { HOSTED_FETCH_SKIP_NOTE, resetPdfFigures } = await import('./_pdfdescribe.js');

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n');
const originalFetch = globalThis.fetch;
const URL_ = 'https://example.com/drawings/part.pdf';

beforeEach(() => {
  globalThis.fetch = vi.fn(
    async () =>
      new Response(new Uint8Array(PDF), { headers: { 'content-type': 'application/pdf' } }),
  ) as unknown as typeof fetch;
  process.env.REIKA_SPILL = '1';
  resetSpillDir();
  resetSavedPages();
  resetPdfDocs();
  resetPdfFigures();
  extractPdfText.mockReset();
  scanned.length = 0;
  figurePages = new Set();
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  delete process.env.REIKA_SPILL;
  await rm(spillDir(), { recursive: true, force: true });
  resetSpillDir();
  resetSavedPages();
  resetPdfFigures();
});

// Every page is `lines` lines of `p<N>\n`, so a page of 10 lines is 30 chars and page N starts at
// line 10(N-1)+1.
function pdfText(pages: number, lines = 10): void {
  const texts = Array.from({ length: pages }, (_, i) => `p${i + 1}\n`.repeat(lines));
  extractPdfText.mockResolvedValue({
    ok: true,
    text: texts.join(''),
    pages: texts,
    via: 'pdftotext',
    cut: false,
  });
}

function reader(max = 30, local = true, answer?: (page: number) => OcrOutcome) {
  const asked: number[] = [];
  const figures: FigureReader = {
    describe: async image => {
      const page = Number(Buffer.from(image).toString());
      asked.push(page);
      return answer?.(page) ?? { ok: true, text: `chart on page ${page}` };
    },
    local,
    budget: { used: 0, max },
  };
  return { figures, asked };
}

describe('figures in a PDF fetch_url saved', () => {
  it('describes the figure pages the shown text covers and names the rest with a read on the PDF', async () => {
    pdfText(5);
    figurePages = new Set([1, 2, 3, 4, 5]);
    const { figures, asked } = reader();
    const result = await fetchUrlTool.run({ url: URL_ }, { cwd: '/tmp', figures });
    const pdf = /saved to (\S+\.pdf)/.exec(result.summary)![1];
    expect(asked).toEqual([1, 2, 3]);
    expect(result.payload).toContain(`<image path="${pdf}" page="1">\nchart on page 1\n</image>`);
    expect(result.payload).not.toContain('chart on page 4');
    expect(result.payload).toContain(
      `pages 4, 5 have figures that are not described — call read on ${pdf} with offset=31 to have them described`,
    );
    expect(result.rowNote).toBe('described pages 1–3 · pages 4–5 not described');
    expect(result.visionNotes).toEqual([
      { label: 'Page 1', text: 'chart on page 1' },
      { label: 'Page 2', text: 'chart on page 2' },
      { label: 'Page 3', text: 'chart on page 3' },
    ]);
    // After the extracted text, before the footer.
    expect(result.payload!.indexOf('chart on page 3')).toBeLessThan(
      result.payload!.indexOf('Full page saved to'),
    );
  });

  it('changes nothing without a vision model', async () => {
    pdfText(3);
    figurePages = new Set([1, 2, 3]);
    const plain = await fetchUrlTool.run({ url: URL_ }, { cwd: '/tmp' });
    expect(scanned).toEqual([]);
    resetSavedPages();
    const off = await fetchUrlTool.run({ url: URL_ }, { cwd: '/tmp', ...reader(0) });
    const noPaths = (s = '') => s.replaceAll(/\S+\.(?:pdf|txt)/g, '<file>');
    expect(noPaths(off.payload)).toBe(noPaths(plain.payload));
    expect(noPaths(off.summary)).toBe(noPaths(plain.summary));
    expect(scanned).toEqual([]);
  });

  it('only checks the pages within the text the result shows', async () => {
    // 4 pages of 30000 chars: the first 64KB reaches into page 3, and never page 4.
    pdfText(4, 10_000);
    figurePages = new Set([1, 2, 3, 4]);
    const { figures, asked } = reader();
    const result = await fetchUrlTool.run({ url: URL_ }, { cwd: '/tmp', figures });
    expect(scanned).toEqual([[1, 2, 3]]);
    expect(asked).toEqual([1, 2, 3]);
    expect(result.payload).not.toContain('page 4');
  });

  it('serves the descriptions again on a repeat fetch from the saved text', async () => {
    pdfText(5);
    figurePages = new Set([1, 2, 3, 4, 5]);
    const first = reader();
    const one = await fetchUrlTool.run({ url: URL_ }, { cwd: '/tmp', figures: first.figures });
    expect(first.asked).toEqual([1, 2, 3]);
    const again = reader();
    const result = await fetchUrlTool.run({ url: URL_ }, { cwd: '/tmp', figures: again.figures });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    // The three already described are free; the repeat fetch describes the next two.
    expect(again.asked).toEqual([4, 5]);
    expect(result.summary).toContain('served from the saved copy');
    expect(result.payload).toContain('<image');
    expect(result.payload).toContain('chart on page 1');
    expect(result.payload).toContain('chart on page 5');
    expect(result.payload).not.toContain('not described');
    expect(one.payload).toContain('call read on ');
  });

  it('keeps a PDF the model fetched itself from a hosted vision model, and says why', async () => {
    pdfText(2);
    figurePages = new Set([1, 2]);
    const { figures, asked } = reader(30, false);
    const result = await fetchUrlTool.run({ url: URL_ }, { cwd: '/tmp', figures });
    const pdf = /saved to (\S+\.pdf)/.exec(result.summary)![1];
    expect(asked).toEqual([]);
    expect(scanned).toEqual([]);
    expect(result.payload).toContain(HOSTED_FETCH_SKIP_NOTE);
    const read = await readTool.run({ path: pdf }, { cwd: '/tmp', figures });
    expect(asked).toEqual([]);
    expect(read.payload).toContain(HOSTED_FETCH_SKIP_NOTE);
  });

  it('stops the wait when the turn is cancelled during a description', async () => {
    pdfText(3);
    figurePages = new Set([1, 2, 3]);
    const turn = new AbortController();
    const asked: number[] = [];
    const figures: FigureReader = {
      describe: async (_image, signal) => {
        asked.push(1);
        setTimeout(() => turn.abort(), 0);
        return new Promise(resolve => {
          signal?.addEventListener('abort', () =>
            resolve({ ok: false, reason: 'failed', detail: 'aborted' }),
          );
        });
      },
      local: true,
      budget: { used: 0, max: 30 },
    };
    const result = await fetchUrlTool.run(
      { url: URL_ },
      { cwd: '/tmp', figures, signal: turn.signal },
    );
    expect(asked).toEqual([1]);
    expect(result.payload).toContain('the vision model failed: aborted');
  });
});
