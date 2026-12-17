import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractPdfText } from './_pdftext.js';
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
