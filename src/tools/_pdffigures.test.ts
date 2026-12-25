import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runningSandboxed } from './_sandbox.js';
import { hasFigureCaption, pageHasFigure, scanPdfPages, type PageScan } from './_pdffigures.js';
import { splitPdfPages } from './_pdftext.js';

const W = 200;
const H = 260;
type Color = [number, number, number];
type Rect = { x: number; y: number; w: number; h: number; color?: Color };

// A page drawn from rectangles, in bottom-left coordinates. `text` rectangles are also masked.
function page(opts: {
  ink?: Rect[];
  text?: Rect[];
  paper?: Color;
  paint?: (x: number, y: number) => Color | null;
  topDown?: boolean;
}): PageScan {
  const bmp = Buffer.alloc(54 + W * H * 4);
  bmp.write('BM');
  bmp.writeUInt32LE(54, 10);
  bmp.writeInt32LE(W, 18);
  bmp.writeInt32LE(opts.topDown === false ? H : -H, 22);
  bmp.writeUInt16LE(32, 28);
  const set = (x: number, y: number, c: Color) => {
    const row = opts.topDown === false ? y : H - 1 - y;
    c.forEach((v, i) => (bmp[54 + (row * W + x) * 4 + i] = v));
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) set(x, y, opts.paint?.(x, y) ?? opts.paper ?? [255, 255, 255]);
  }
  for (const r of [...(opts.ink ?? []), ...(opts.text ?? [])]) {
    for (let y = r.y; y < r.y + r.h; y++) {
      for (let x = r.x; x < r.x + r.w; x++) set(x, y, r.color ?? [0, 0, 0]);
    }
  }
  const boxes = (opts.text ?? []).flatMap(r => [r.x, r.y, r.w, r.h].map(v => v * 10));
  return { page: 1, width: W, height: H, bmp: bmp.toString('base64'), boxes };
}

const lines = (x: number, w: number, from: number, to: number): Rect[] =>
  Array.from({ length: Math.floor((to - from) / 6) }, (_, i) => ({ x, y: from + i * 6, w, h: 3 }));

// A filled disc: ink with no straight thin runs.
const disc = (x: number, y: number): Color | null =>
  (x - 100) ** 2 + (y - 60) ** 2 < 20 ** 2 ? [180, 40, 40] : null;

describe('pageHasFigure', () => {
  it('is false for text alone, on white, dark and tinted pages', () => {
    expect(pageHasFigure(page({ text: lines(30, 140, 30, 220) }), '')).toBe(false);
    const light = lines(30, 140, 30, 220).map(r => ({ ...r, color: [230, 230, 230] as Color }));
    expect(pageHasFigure(page({ text: light, paper: [30, 30, 60] }), '')).toBe(false);
  });

  it('is true for a drawing, whichever way up the bitmap is stored', () => {
    expect(pageHasFigure(page({ paint: disc, text: lines(30, 140, 120, 220) }), '')).toBe(true);
    // Text only near the bottom: read upside down, the mask would miss it.
    const text = lines(30, 140, 30, 90);
    expect(pageHasFigure(page({ text, topDown: false }), '')).toBe(false);
    expect(pageHasFigure(page({ text, topDown: true }), '')).toBe(false);
  });

  it('ignores table lines, frames, margins and footer bands', () => {
    const grid: Rect[] = [];
    for (let i = 0; i <= 5; i++) {
      grid.push({ x: 30, y: 60 + i * 20, w: 140, h: 1 }, { x: 30 + i * 28, y: 60, w: 1, h: 100 });
    }
    expect(pageHasFigure(page({ ink: grid }), '')).toBe(false);
    const stamp = { x: 2, y: 80, w: 6, h: 100 };
    const footer = { x: 0, y: 18, w: W, h: 14, color: [140, 20, 20] as Color };
    expect(pageHasFigure(page({ ink: [stamp, footer] }), '')).toBe(false);
  });

  it('ignores a tinted box of text but not a wide picture with a few labels', () => {
    const tint: Color = [170, 215, 240];
    const box = { x: 30, y: 60, w: 140, h: 100, color: tint };
    expect(pageHasFigure(page({ ink: [box], text: lines(36, 120, 64, 156) }), '')).toBe(false);
    const label = [{ x: 60, y: 100, w: 20, h: 4 }];
    expect(pageHasFigure(page({ ink: [box], text: label }), '')).toBe(true);
  });

  it('needs less ink on a page with a figure caption', () => {
    const small = page({ ink: [{ x: 90, y: 100, w: 5, h: 5 }] });
    expect(pageHasFigure(small, 'plain text')).toBe(false);
    expect(pageHasFigure(small, 'plain text\nFigure 3: Loss over time')).toBe(true);
  });
});

describe('hasFigureCaption', () => {
  it.each(['Figure 1: Loss', '  Fig. 2.4 The pipeline', 'Figure A.1. Setup', 'Chart 3 | Sales'])(
    'takes %s',
    text => expect(hasFigureCaption(`before\n${text}\nafter`)).toBe(true),
  );
  it.each(['Figure 1 shows the loss', 'as in Figure 2: a', 'Table 1: Results', 'Figures 1 and 2'])(
    'leaves %s',
    text => expect(hasFigureCaption(`before\n${text}\nafter`)).toBe(false),
  );
});

describe('splitPdfPages', () => {
  it('keeps blank pages and a last page cut short, and drops the trailing newline', () => {
    expect(splitPdfPages('one\n\f\ftwo\n\f')).toEqual(['one\n', '', 'two\n']);
    expect(splitPdfPages('one\n\f\n')).toEqual(['one\n']);
    expect(splitPdfPages('one\n\ftw')).toEqual(['one\n', 'tw']);
  });
});

const swift = process.platform === 'darwin' && !runningSandboxed();
describe.skipIf(!swift)('scanPdfPages through PDFKit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reika-figures-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('tells a text page from a drawn one', async () => {
    const path = join(dir, 'two.pdf');
    writeFileSync(
      path,
      tinyPdf([
        'BT /F1 14 Tf 72 700 Td (Only words on this page, nothing drawn.) Tj ET',
        'BT /F1 14 Tf 72 700 Td (A picture below.) Tj ET 0.8 0.2 0.2 rg 200 300 m 400 300 l 300 480 l f',
      ]),
    );
    const scans = await scanPdfPages(path, [1, 2], { dir });
    if ('failure' in scans) throw new Error(scans.failure);
    expect(scans.map(s => [s.page, pageHasFigure(s, '')])).toEqual([
      [1, false],
      [2, true],
    ]);
    expect(scans[0].boxes.length).toBeGreaterThan(40);
    expect(execFileSync('ls', [dir], { encoding: 'utf8' }).trim()).toBe('two.pdf');
  }, 30_000);
});

function tinyPdf(contents: string[]): string {
  const kids = contents.map((_, i) => `${4 + i * 2} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${contents.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...contents.flatMap((content, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ]),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) pdf += `${String(at).padStart(10, '0')} 00000 n \n`;
  return `${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}
