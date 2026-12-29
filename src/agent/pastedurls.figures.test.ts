import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FigureReader } from '../types.js';
import type * as FiguresModule from '../tools/_pdffigures.js';
import type * as PdfTextModule from '../tools/_pdftext.js';
import type { PdfText } from '../tools/_pdftext.js';

const extractPdfText = vi.hoisted(() =>
  vi.fn<(path: string, opts?: { sandbox?: boolean }) => Promise<PdfText>>(),
);
const ocrPdfPages = vi.hoisted(() => vi.fn<(typeof PdfTextModule)['ocrPdfPages']>());
let figurePages = new Set<number>();
vi.mock('../tools/_pdftext.js', async importOriginal => ({
  ...(await importOriginal<typeof PdfTextModule>()),
  extractPdfText,
  ocrPdfPages,
  renderPdfPages: async (_path: string, from: number, _n: number, o: { dir: string }) => {
    const file = join(o.dir, `rendered-${from + 1}.png`);
    await writeFile(file, String(from + 1));
    return { total: 99, files: [file] };
  },
}));
vi.mock('../tools/_pdffigures.js', async importOriginal => ({
  ...(await importOriginal<typeof FiguresModule>()),
  scanPdfPages: async (_path: string, pages: number[]) => pages.map(page => ({ page })),
  pageHasFigure: (scan: { page: number }) => figurePages.has(scan.page),
}));

const { expandPastedUrls } = await import('./pastedurls.js');
const { fetchUrlTool, resetSavedPages } = await import('../tools/fetch.js');
const { resetSpillDir, spillDir } = await import('../tools/_spill.js');
const { readTool } = await import('../tools/read.js');
const { resetPdfDocs } = await import('../tools/_pdfread.js');
const { HOSTED_FETCH_SKIP_NOTE, resetPdfFigures } = await import('../tools/_pdfdescribe.js');

const PDF_A = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\nA\n');
const PDF_B = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\nB\n');
const URL_A = 'https://example.com/drawings/a.pdf';
const URL_B = 'https://example.com/logs/b.pdf';
const originalFetch = globalThis.fetch;

// Every page is `lines` lines of `p<N>\n`, so page N starts at line lines*(N-1)+1.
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

function reader(max = 30, local = true) {
  const asked: number[] = [];
  const figures: FigureReader = {
    describe: async image => {
      const page = Number(Buffer.from(image).toString());
      asked.push(page);
      return { ok: true, text: `chart on page ${page}` };
    },
    local,
    budget: { used: 0, max },
  };
  return { figures, asked };
}

beforeEach(() => {
  process.env.REIKA_SPILL = '1';
  resetSpillDir();
  resetSavedPages();
  resetPdfDocs();
  resetPdfFigures();
  extractPdfText.mockReset();
  ocrPdfPages.mockReset();
  ocrPdfPages.mockResolvedValue({ ok: false, reason: 'unavailable', detail: 'test' });
  figurePages = new Set();
  globalThis.fetch = vi.fn(
    async (url: string) =>
      new Response(new Uint8Array(String(url).includes('b.pdf') ? PDF_B : PDF_A), {
        headers: { 'content-type': 'application/pdf' },
      }),
  ) as unknown as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  delete process.env.REIKA_SPILL;
  await rm(spillDir(), { recursive: true, force: true });
  resetSpillDir();
  resetSavedPages();
  resetPdfFigures();
});

describe('figures in a PDF fetched from a pasted link', () => {
  it('describes up to three figure pages after the text cut, and names the rest for read', async () => {
    pdfText(5);
    figurePages = new Set([1, 2, 3, 4, 5]);
    const { figures, asked } = reader();
    const pages: [string, number][] = [];
    const r = await expandPastedUrls(`read ${URL_A}`, {
      mode: 'ask',
      cwd: '/tmp',
      figures,
      onFigurePage: (name, page) => pages.push([name, page]),
    });
    const pdf = /saved to (\S+\.pdf)/.exec(r.blocks[0])![1];
    expect(pages).toEqual([
      ['a.pdf', 1],
      ['a.pdf', 2],
      ['a.pdf', 3],
    ]);
    expect(asked).toEqual([1, 2, 3]);
    expect(r.blocks[0]).toContain(`<image path="${pdf}" page="1">\nchart on page 1\n</image>`);
    expect(r.blocks[0]).toContain(
      `pages 4, 5 have figures that are not described — call read on ${pdf} with offset=31 to have them described`,
    );
    expect(r.notices.map(n => n.text)).toContain(
      'a.pdf: described pages 1–3 · pages 4–5 not described.',
    );
  });

  it('puts the descriptions after the 8k cut so the cut cannot drop them', async () => {
    // 5 pages of ~2550 chars: the first 8k of payload reaches into page 4, never page 5.
    pdfText(5, 850);
    figurePages = new Set([1, 2, 3, 4, 5]);
    const { figures, asked } = reader();
    const [block] = (await expandPastedUrls(`read ${URL_A}`, { mode: 'ask', cwd: '/tmp', figures }))
      .blocks;
    expect(block.length).toBeLessThan(12_000);
    expect(asked).toEqual([1, 2, 3]);
    expect(block).toContain('…(truncated — the full text is in ');
    expect(block.indexOf('<image')).toBeGreaterThan(block.indexOf('(truncated —'));
    expect(block).toContain('page 4 has a figure that is not described');
    expect(block).not.toContain('page 5 has a figure');
  });

  it('changes nothing without a vision model', async () => {
    pdfText(3);
    figurePages = new Set([1, 2, 3]);
    const plain = await expandPastedUrls(`read ${URL_A}`, { mode: 'ask', cwd: '/tmp' });
    expect(plain.blocks[0]).not.toContain('<image');
    expect(plain.notices.map(n => n.text).join('\n')).not.toContain('described');
  });

  it('sends a chosen link to a hosted vision model, and an incidental one to neither', async () => {
    pdfText(2);
    figurePages = new Set([1, 2]);
    const { figures, asked } = reader(30, false);
    const chosen = await expandPastedUrls(`read ${URL_A}`, { mode: 'ask', cwd: '/tmp', figures });
    const pdfA = /saved to (\S+\.pdf)/.exec(chosen.blocks[0])![1];
    expect(asked).toEqual([1, 2]);
    expect(chosen.blocks[0]).toContain('chart on page 1');

    // Headless `apply` on a link the prompt does not ask to read: nobody chose that fetch.
    asked.length = 0;
    const incidental = await expandPastedUrls(`the server logged an error at ${URL_B}`, {
      mode: 'apply',
      cwd: '/tmp',
      figures,
    });
    const pdfB = /saved to (\S+\.pdf)/.exec(incidental.blocks[0])![1];
    expect(asked).toEqual([]);
    expect(incidental.blocks[0]).toContain(HOSTED_FETCH_SKIP_NOTE);

    // A later read of the saved PDFs follows the same rule.
    const readChosen = await readTool.run({ path: pdfA }, { cwd: '/tmp', figures });
    expect(readChosen.payload).toContain('chart on page 1');
    const readIncidental = await readTool.run({ path: pdfB }, { cwd: '/tmp', figures });
    expect(readIncidental.payload).not.toContain('chart on page');
    expect(readIncidental.payload).toContain(HOSTED_FETCH_SKIP_NOTE);

    // A link the model fetches itself is not one the user chose.
    asked.length = 0;
    const tool = await fetchUrlTool.run({ url: URL_B }, { cwd: '/tmp', figures });
    expect(asked).toEqual([]);
    expect(tool.payload).toContain(HOSTED_FETCH_SKIP_NOTE);
  });

  it('gives each link its own page budget and never calls the coming turn spent', async () => {
    pdfText(3);
    figurePages = new Set([1, 2, 3]);
    const { figures } = reader(2);
    figures.budget.used = 2; // what an @-mention in the same prompt used
    const { blocks } = await expandPastedUrls(`read ${URL_A} and ${URL_B}`, {
      mode: 'ask',
      cwd: '/tmp',
      figures,
    });
    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      expect(block).toContain('chart on page 2');
      expect(block).toMatch(/page 3 has a figure that is not described — call read on \S+\.pdf/);
      expect(block).not.toContain('used up');
    }
  });

  it('names the PDF for pages past the figure check, and no read in a turn without it', async () => {
    pdfText(70);
    figurePages = new Set([1, 2, 3, 4]);
    const { figures } = reader();
    const opts = { mode: 'ask' as const, cwd: '/tmp', figures };
    const [block] = (await expandPastedUrls(`read ${URL_A}`, opts)).blocks;
    const pdf = /saved to (\S+\.pdf)/.exec(block)![1];
    expect(block).toContain(
      `pages from 61 on were not checked for figures — call read on ${pdf} with offset=601`,
    );
    resetPdfFigures();
    const [minimal] = (await expandPastedUrls(`read ${URL_A}`, { ...opts, canRead: false })).blocks;
    expect(minimal).toContain('page 4 has a figure that is not described)');
    expect(minimal).toContain('pages from 61 on were not checked for figures)');
    expect(minimal).not.toContain('call read');
  });

  it('cuts a scan at 8k, keeps how to get the rest, and lets a later read describe it', async () => {
    extractPdfText.mockResolvedValue({ ok: false, reason: 'no-text' });
    ocrPdfPages.mockResolvedValue({
      ok: true,
      from: 0,
      pages: Array.from({ length: 20 }, () => 'Figure 1: load\n' + 'word '.repeat(600)),
      total: 30,
      next: 20,
    });
    const { figures, asked } = reader(30, false);
    const [block] = (await expandPastedUrls(`read ${URL_A}`, { mode: 'ask', cwd: '/tmp', figures }))
      .blocks;
    expect(block.length).toBeLessThan(10_000);
    expect(block).toMatch(/…\(truncated — the text so far is in \S+\.txt\)/);
    expect(block).toContain('10 more pages not recognized yet. Call fetch_url on the same URL');
    const pdf = /saved to (\S+\.pdf)/.exec(block)![1];
    const read = await readTool.run({ path: pdf }, { cwd: '/tmp', figures });
    expect(read.payload).not.toContain(HOSTED_FETCH_SKIP_NOTE);
    expect(asked).toContain(1);
  });
});
