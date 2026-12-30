import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OcrOutcome } from '../ocr/types.js';
import type { FigureReader } from '../types.js';
import type * as FiguresModule from './_pdffigures.js';
import type * as PdfTextModule from './_pdftext.js';
import type { PdfOcr, PdfText } from './_pdftext.js';

const extract = vi.fn<() => Promise<PdfText>>();
const ocr = vi.fn<(path: string, from: number) => Promise<PdfOcr>>();
const scanned = vi.fn<(pages: number[]) => void>();
let figurePages = new Set<number>();
let scanFailure = '';
vi.mock('./_pdftext.js', async importOriginal => ({
  ...(await importOriginal<typeof PdfTextModule>()),
  extractPdfText: () => extract(),
  ocrPdfPages: (path: string, from: number) => ocr(path, from),
  renderPdfPages: async (_path: string, from: number, _n: number, o: { dir: string }) => {
    const file = join(o.dir, `rendered-${from + 1}.png`);
    await writeFile(file, String(from + 1));
    return { total: 99, files: [file] };
  },
}));
vi.mock('./_pdffigures.js', async importOriginal => ({
  ...(await importOriginal<typeof FiguresModule>()),
  scanPdfPages: async (_path: string, pages: number[]) => {
    scanned(pages);
    return scanFailure ? { failure: scanFailure } : pages.map(page => ({ page }));
  },
  pageHasFigure: (scan: { page: number }) => figurePages.has(scan.page),
}));

const { readTool } = await import('./read.js');
const { resetPdfDocs } = await import('./_pdfread.js');
const { resetPdfFigures } = await import('./_pdfdescribe.js');
const { spillDir } = await import('./_spill.js');
const { expandMentions } = await import('../agent/mentions.js');

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'reika-pdfdescribe-'));
  await writeFile(join(cwd, 'doc.pdf'), '%PDF-1.4\nbytes');
  resetPdfDocs();
  resetPdfFigures();
  extract.mockReset();
  ocr.mockReset();
  scanned.mockReset();
  figurePages = new Set();
  scanFailure = '';
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

// Ten lines a page, so page N starts at line 10(N-1)+1.
function pdf(pages: number, blank: number[] = []): void {
  const texts = Array.from({ length: pages }, (_, i) =>
    blank.includes(i + 1) ? '' : `p${i + 1}\n`.repeat(10),
  );
  extract.mockResolvedValue({
    ok: true,
    text: texts.join(''),
    pages: texts,
    via: 'pdftotext',
    cut: false,
  });
}

function reader(max = 6, answer?: (page: number) => OcrOutcome) {
  const asked: number[] = [];
  const figures: FigureReader = {
    describe: async image => {
      const page = Number(Buffer.from(image).toString());
      asked.push(page);
      return answer?.(page) ?? { ok: true, text: `chart on page ${page}` };
    },
    local: true,
    budget: { used: 0, max },
  };
  return { figures, asked };
}

const read = (args: object, figures?: FigureReader, path = 'doc.pdf') =>
  readTool.run({ path, ...args }, { cwd, figures });

describe('figures in a PDF read', () => {
  it('changes nothing without a vision model', async () => {
    pdf(3);
    figurePages = new Set([1, 2, 3]);
    const plain = await read({ limit: 30 });
    expect(plain.payload).not.toContain('figures on');
    expect(scanned).not.toHaveBeenCalled();
    const off = await read({ limit: 30 }, reader(0).figures);
    expect(off.payload).toBe(plain.payload);
  });

  it('describes only the pages in the line window, after the numbered lines', async () => {
    pdf(5);
    figurePages = new Set([1, 3, 5]);
    const { figures, asked } = reader();
    const plain = await read({ offset: 11, limit: 20 });
    const got = await read({ offset: 11, limit: 20 }, figures);
    expect(scanned.mock.calls).toEqual([[[2, 3]]]);
    expect(asked).toEqual([3]);
    expect(got.payload).toContain('<image path="doc.pdf" page="3">\nchart on page 3\n</image>');
    const numbered = (s: string) => s.split('\n').filter(l => /^\s*\d+│/.test(l));
    expect(numbered(got.payload!)).toEqual(numbered(plain.payload!));
    expect(got.payload!.indexOf('30│')).toBeLessThan(got.payload!.indexOf('<image'));
    expect(got.payload!.indexOf('</image>')).toBeLessThan(got.payload!.indexOf('offset=31'));
    expect(got.summary).toBe(plain.summary);
  });

  it('stops at three new pages and names the offset that gets the next ones', async () => {
    pdf(5);
    figurePages = new Set([1, 2, 3, 4, 5]);
    const { figures, asked } = reader();
    const first = await read({}, figures);
    expect(asked).toEqual([1, 2, 3]);
    expect(first.rowNote).toBe('described pages 1–3 · pages 4–5 not described');
    expect(first.summary).not.toContain('described');
    expect(first.payload).toContain(
      'pages 4, 5 have figures that are not described — call read with offset=31 to have them described',
    );
    expect(first.newFigures).toBe(true);
    const next = await read({ offset: 31 }, figures);
    expect(asked).toEqual([1, 2, 3, 4, 5]);
    expect(next.payload).toContain('chart on page 5');
    expect(next.payload).not.toContain('not described');
  });

  it('names only the lines of the pages the next read can describe', async () => {
    pdf(9);
    figurePages = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const { figures, asked } = reader(30);
    expect((await read({}, figures)).payload).toContain('call read with offset=31 limit=30 to');
    const next = await read({ offset: 31, limit: 30 }, figures);
    expect(asked).toEqual([1, 2, 3, 4, 5, 6]);
    expect(next.payload).toContain('call read with offset=61 to continue');
    expect((await read({ offset: 31, limit: 30 }, figures)).newFigures).toBeUndefined();
  });

  it('does not ask again about a page it knows, and a known page is free', async () => {
    pdf(2);
    figurePages = new Set([1, 2]);
    const { figures, asked } = reader(6, page =>
      page === 1 ? { ok: true, text: '**NO FIGURE.**' } : { ok: true, text: 'a pie chart' },
    );
    const first = await read({}, figures);
    expect(first.payload).not.toContain('NO FIGURE');
    expect(first.payload).toContain('a pie chart');
    expect(first.rowNote).toBe('described page 2 · no figure on page 1');
    const again = await read({}, figures);
    expect(again.payload).toBe(first.payload);
    expect(asked).toEqual([1, 2]);
    expect(figures.budget.used).toBe(2);
    expect(scanned).toHaveBeenCalledTimes(1);
  });

  // #1363: the descriptions ride out for the user to read under the row, labelled by page, and
  // only for the pages that had a figure. Display-only: the model's payload and summary are the
  // same strings with or without them.
  it('carries each description for the user, cached pages included', async () => {
    pdf(3);
    figurePages = new Set([1, 2, 3]);
    const { figures } = reader(6, page =>
      page === 2
        ? { ok: true, text: 'Bar chart: May is tallest, April second.' }
        : { ok: true, text: `chart on page ${page}` },
    );
    const first = await read({}, figures);
    expect(first.visionNotes).toEqual([
      { label: 'Page 1', text: 'chart on page 1' },
      { label: 'Page 2', text: 'Bar chart: May is tallest, April second.' },
      { label: 'Page 3', text: 'chart on page 3' },
    ]);
    const again = await read({}, figures);
    expect(again.payload).toBe(first.payload);
    // Already described earlier in this session, and the row still says `described pages 1–3`: the
    // preview names them again rather than going quiet on the pages the user is looking at.
    expect(again.visionNotes).toEqual(first.visionNotes);
  });

  it('leaves the pages it did not describe out of the preview', async () => {
    pdf(3);
    figurePages = new Set([1, 2, 3]);
    const { figures } = reader(1);
    const got = await read({}, figures);
    expect(got.visionNotes).toEqual([{ label: 'Page 1', text: 'chart on page 1' }]);
    const failed = await read({ offset: 1, limit: 10 }, undefined);
    expect(failed.visionNotes).toBeUndefined();
  });

  it("says so when the turn's pages are used up", async () => {
    pdf(3);
    figurePages = new Set([1, 2, 3]);
    const { figures, asked } = reader(1);
    const got = await read({}, figures);
    expect(asked).toEqual([1]);
    expect(got.payload).toContain("this turn's limit of 1 pages is used up");
    expect(got.payload).not.toContain('to have them described');
  });

  it('stops at a failure, says why, and tries again on the next read', async () => {
    pdf(3);
    figurePages = new Set([1, 2]);
    let down = true;
    const { figures, asked } = reader(6, () =>
      down
        ? { ok: false, reason: 'failed', detail: 'could not reach it' }
        : { ok: true, text: 'fine' },
    );
    const got = await read({}, figures);
    expect(asked).toEqual([1]);
    expect(got.payload).toContain('│p3');
    expect(got.rowNote).toBe('pages 1–2 not described (the vision model failed)');
    expect(got.payload).toContain('pages 1, 2 have figures that are not described');
    expect(got.payload).toContain('the vision model failed: could not reach it');
    down = false;
    expect((await read({}, figures)).payload).toContain('page="2"');
  });

  it('still returns the text when the pages cannot be checked', async () => {
    pdf(2);
    scanFailure = 'PDFKit: could not open the PDF';
    const got = await read({}, reader().figures);
    expect(got.payload).toContain('│p2');
    expect(got.payload).toContain('could not be checked for figures: PDFKit: could not open');
  });

  it('reaches picture-only pages, which have no line of their own', async () => {
    pdf(4, [2, 4]);
    figurePages = new Set([2, 4]);
    const { figures, asked } = reader();
    await read({ offset: 1, limit: 5 }, figures);
    expect(asked).toEqual([]);
    await read({ offset: 11 }, figures);
    expect(asked).toEqual([2, 4]);
  });

  it('never sends a fetched PDF to a hosted vision model', async () => {
    pdf(1);
    figurePages = new Set([1]);
    const fetched = join(spillDir(), 'fetch-test.pdf');
    await writeFile(fetched, '%PDF-1.4\nfetched');
    try {
      const { figures, asked } = reader();
      figures.local = false;
      expect((await read({}, figures, fetched)).payload).not.toContain('<image');
      expect(asked).toEqual([]);
      expect((await read({}, figures)).payload).toContain('chart on page 1');
      figures.local = true;
      expect((await read({}, figures, fetched)).payload).toContain('chart on page 1');
    } finally {
      await rm(fetched, { force: true });
    }
  });

  it('describes the scanned pages that have a caption', async () => {
    extract.mockResolvedValue({ ok: false, reason: 'no-text' });
    ocr.mockResolvedValue({
      ok: true,
      total: 3,
      from: 0,
      pages: ['words', 'Figure 2: Uptime', 'more words'],
      next: null,
    });
    const { figures, asked } = reader();
    const got = await read({}, figures);
    expect(asked).toEqual([2]);
    expect(scanned).not.toHaveBeenCalled();
    expect(got.payload).toContain('│--- page 3 ---');
    expect((await read({ offset: 7 }, figures)).payload).not.toContain('<image');
  });
});

describe('figures in an attached PDF', () => {
  it('puts the descriptions in the file block and names the pages left out', async () => {
    pdf(5);
    figurePages = new Set([1, 2, 3, 4]);
    const { figures } = reader();
    const pages: number[] = [];
    const got = await expandMentions('sum up @doc.pdf', cwd, {
      figures,
      onFigurePage: (_name, page) => pages.push(page),
    });
    expect(pages).toEqual([1, 2, 3]);
    expect(got.augmented).toMatch(/chart on page 3\n<\/image>[\s\S]*offset=31[\s\S]*<\/file>/);
    expect(got.notices).toEqual([expect.stringContaining('figures on page 4 not described')]);
    expect(got.receipts).toEqual(['doc.pdf: described pages 1–3.']);
    const chat = await expandMentions('sum up @doc.pdf', cwd, {
      figures: { ...reader().figures, budget: { used: 1, max: 1 } },
      canRead: false,
    });
    expect(chat.augmented).toContain('page 4 has a figure that is not described)');
    expect(chat.augmented).not.toContain('call read');
  });
});
