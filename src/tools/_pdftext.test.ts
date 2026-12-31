import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { extractPdfText, ocrPdfPages, renderPdfPages, runConfined } from './_pdftext.js';
import type { OcrProvider } from '../ocr/types.js';
import { runningSandboxed } from './_sandbox.js';

// A one-page PDF with a correct xref, so both extractors take it without repair. `text` empty is a
// page with no text layer, the shape of a scan.
function onePagePdf(text: string): Buffer {
  const stream = text ? `BT /F1 12 Tf 72 720 Td (${text}) Tj ET` : '';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'reika-pdftext-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// PDFKit is the extractor every Mac has; pdftotext is used instead when poppler is installed.
// Nested in another Seatbelt sandbox, sandbox-exec cannot apply a profile, so the plan falls back.
describe.skipIf(process.platform !== 'darwin' || runningSandboxed())('extractPdfText', () => {
  it.each([true, false])('extracts a text layer (sandbox %s)', async sandbox => {
    const path = join(dir, "it's a.pdf");
    await writeFile(path, onePagePdf('Pin 1 is 3V3 power'));
    const result = await extractPdfText(path, { sandbox });
    expect(result).toMatchObject({ ok: true, cut: false });
    if (result.ok) expect(result.text).toContain('Pin 1 is 3V3 power');
  });

  it('reports a page with no text layer as no-text', async () => {
    const path = join(dir, 'scan.pdf');
    await writeFile(path, onePagePdf(''));
    expect(await extractPdfText(path)).toMatchObject({ ok: false, reason: 'no-text' });
  });

  it('reports a file that is not a PDF as failed, with the extractor named', async () => {
    const path = join(dir, 'bad.pdf');
    await writeFile(path, '%PDF-1.4\nnot really\n');
    const result = await extractPdfText(path);
    expect(result).toMatchObject({ ok: false, reason: 'failed' });
    if (!result.ok) expect(result.detail).toMatch(/^(pdftotext|PDFKit): /);
  });
});

// An image-only PDF of `pages` copies of a rendered text page: the shape of a scan.
function scannedPdf(source: string, out: string, pages: number): void {
  const script = [
    'function run(argv) {',
    '  ObjC.import("PDFKit");',
    '  ObjC.import("AppKit");',
    '  const src = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));',
    '  const page = src.pageAtIndex(0);',
    '  const box = page.boundsForBox(0).size;',
    '  const image = page.thumbnailOfSizeForBox($.NSMakeSize(box.width * 2, box.height * 2), 0);',
    '  const doc = $.PDFDocument.alloc.init;',
    '  for (let i = 0; i < Number(argv[2]); i++) doc.insertPageAtIndex($.PDFPage.alloc.initWithImage(image), i);',
    '  doc.writeToFile(argv[1]);',
    '}',
  ].join('\n');
  execFileSync('osascript', ['-l', 'JavaScript', '-e', script, source, out, String(pages)]);
}

describe.skipIf(process.platform !== 'darwin' || runningSandboxed())(
  'ocrPdfPages',
  { timeout: 30_000 },
  () => {
    // Built once, and small: rendering is the slow part, and a CI runner renders a page several times
    // slower than a laptop. Three pages read two at a time cover a batch, the rest, and the end.
    let scanDir: string;
    let scan: string;
    beforeAll(async () => {
      scanDir = await mkdtemp(join(tmpdir(), 'reika-pdfscan-'));
      const source = join(scanDir, 'source.pdf');
      await writeFile(source, onePagePdf('Pin 1 is 3V3 power'));
      scan = join(scanDir, 'scan.pdf');
      scannedPdf(source, scan, 3);
    }, 30_000);
    afterAll(async () => {
      await rm(scanDir, { recursive: true, force: true });
    });

    it('has no text layer, so text extraction reports no-text', async () => {
      expect(await extractPdfText(scan)).toMatchObject({ ok: false, reason: 'no-text' });
    });

    it('renders a batch, then the rest, and leaves no page images behind', async () => {
      const seen: number[] = [];
      const ocr: OcrProvider = async image => {
        seen.push(image.byteLength);
        return { ok: true, text: `page ${seen.length}` };
      };
      const first = await ocrPdfPages(scan, 0, { ocr, batch: 2 });
      expect(first).toMatchObject({ ok: true, total: 3, from: 0, next: 2 });
      if (first.ok) expect(first.pages).toHaveLength(2);
      const events: string[] = [];
      const rest = await ocrPdfPages(scan, 2, {
        ocr,
        batch: 2,
        onRendered: (a, b, total) => events.push(`rendered ${a}-${b}/${total}`),
        onPage: page => events.push(`page ${page}`),
      });
      expect(events).toEqual(['rendered 3-3/3', 'page 3']);
      expect(rest).toMatchObject({ ok: true, total: 3, from: 2, next: null, pages: ['page 3'] });
      expect(seen.every(n => n > 1000)).toBe(true);
      expect((await readdir(scanDir)).filter(f => f.endsWith('.png'))).toEqual([]);
    });

    it('marks a page OCR finds nothing on, and stops when OCR is unavailable', async () => {
      const none: OcrProvider = async () => ({ ok: false, reason: 'no-text' });
      const marked = await ocrPdfPages(scan, 2, { ocr: none });
      expect(marked).toMatchObject({ ok: true, pages: ['(no text recognized on this page)'] });
      const gone: OcrProvider = async () => ({ ok: false, reason: 'unavailable' });
      expect(await ocrPdfPages(scan, 2, { ocr: gone })).toMatchObject({ reason: 'unavailable' });
    });

    // The caller caches what comes back, so a cancelled page must not be kept as a failed one.
    it('keeps no page when the turn is aborted during its OCR', async () => {
      const controller = new AbortController();
      const ocr: OcrProvider = async (_image, signal) => {
        controller.abort();
        return { ok: false, reason: 'failed', detail: String(signal?.aborted) };
      };
      expect(await ocrPdfPages(scan, 2, { ocr, signal: controller.signal })).toEqual({
        ok: false,
        reason: 'failed',
        detail: 'aborted',
        stopped: 'cancelled',
      });
    });

    it('stops on an aborted turn without rendering', async () => {
      const controller = new AbortController();
      controller.abort();
      expect(await ocrPdfPages(scan, 0, { signal: controller.signal })).toEqual({
        ok: false,
        reason: 'failed',
        detail: 'PDFKit: aborted',
        stopped: 'cancelled',
      });
    });

    it('tells a timed-out run from a cancelled one', async () => {
      const run = await runConfined('/bin/sleep', ['5'], {
        dir: scanDir,
        sandbox: false,
        timeoutMs: 200,
      });
      expect(run).toEqual({ failure: 'timed out after 0.2s', stopped: 'timeout' });
    });

    // The render script prints its file list only at the end, so a run that fails partway leaves
    // images no caller has a name for (#1515). A directory at the second page's path makes the
    // script fail after the pages before it are written.
    const pageImages = async () =>
      (await readdir(scanDir, { withFileTypes: true }))
        .filter(e => e.isFile() && e.name.endsWith('.png'))
        .map(e => e.name);

    it.each([
      { from: 0, batch: 3, what: 'a first batch with two pages written' },
      { from: 1, batch: 2, what: 'a later batch' },
    ])('deletes the page images a failed render left behind: $what', async ({ from, batch }) => {
      const blocker = join(scanDir, 'scan-p3.png');
      await mkdir(blocker);
      try {
        const result = await ocrPdfPages(scan, from, {
          ocr: async () => ({ ok: true, text: 'x' }),
          batch,
        });
        expect(result).toMatchObject({ ok: false, reason: 'failed' });
        expect(await pageImages()).toEqual([]);
      } finally {
        await rm(blocker, { recursive: true, force: true });
      }
    });

    it("deletes a later batch's page images when the page list cannot be read", async () => {
      const bin = await mkdtemp(join(tmpdir(), 'reika-fakebin-'));
      const fake = join(bin, 'osascript');
      const image = join(scanDir, 'scan-p21.png');
      await writeFile(fake, `#!/bin/sh\necho x > "${image}"\necho not json\n`);
      await chmod(fake, 0o755);
      const path = process.env.PATH;
      process.env.PATH = `${bin}:${path}`;
      try {
        const result = await renderPdfPages(scan, 20, 1, {
          dir: scanDir,
          name: 'scan',
          sandbox: false,
        });
        expect(result).toEqual({ failure: 'PDFKit: unreadable page list' });
        expect(await pageImages()).toEqual([]);
      } finally {
        process.env.PATH = path;
        await rm(bin, { recursive: true, force: true });
      }
    });

    it('reads a rendered page with system OCR', async ctx => {
      const result = await ocrPdfPages(scan, 2);
      if (!result.ok && result.reason === 'unavailable') return ctx.skip();
      expect(result).toMatchObject({ ok: true, next: null });
      if (result.ok) expect(result.pages[0]).toContain('Pin 1 is 3V3 power');
    });

    // macOS's per-user temp folder, where an atomic write stages, does not follow TMPDIR, but the
    // sandbox profile allows Node's os.tmpdir(), which does: with both set the write was refused and
    // no page rendered (#1521).
    it('renders a page with the sandbox on when TMPDIR is a custom folder', async () => {
      const custom = await mkdtemp(join(tmpdir(), 'reika-custom-tmpdir-'));
      const saved = process.env.TMPDIR;
      process.env.TMPDIR = custom;
      try {
        const rendered = await renderPdfPages(scan, 2, 1, {
          dir: scanDir,
          name: 'scan',
          sandbox: true,
        });
        expect(rendered).toMatchObject({ total: 3 });
        if ('files' in rendered) {
          expect(rendered.files).toHaveLength(1);
          await rm(rendered.files[0], { force: true });
        }
      } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
        await rm(custom, { recursive: true, force: true });
      }
    });
  },
);
