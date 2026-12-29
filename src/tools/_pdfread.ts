import { extractPdfText, formatOcrPages, MAX_TEXT_BYTES, ocrPdfPages } from './_pdftext.js';
import { spillDir } from './_spill.js';

// The text of a PDF on disk, for `read` and an `@`-mention: its text layer, or OCR of a scan's
// pages (macOS). Figures are described apart from it (_pdfdescribe.ts). A scan is recognized a batch
// of pages at a time as a read reaches past what is known, since OCR is about half a second a page.

// `line` is where the page starts in the whole text, 1-based.
export type PdfPage = { number: number; line: number; text: string };

type PdfDoc = {
  text: string;
  pages: PdfPage[];
  how: string;
  // A scan's progress: pages recognized so far, out of `total`.
  scan?: { done: number; total: number };
};

export type PdfRead =
  | {
      ok: true;
      text: string;
      pages: PdfPage[];
      // Its text came from OCR.
      scan: boolean;
      // One line for the model: where the text came from and what is not in it.
      note: string;
      // Set while a scan has pages nobody recognized yet; `failed` when the last try stopped early.
      pending?: { done: number; total: number; failed?: string };
    }
  | { ok: false; why: string };

export type PdfReadOptions = {
  sandbox?: boolean;
  langs?: string[];
  signal?: AbortSignal;
  onProgress?: (chunk: string) => void;
  // The last line wanted. A scan with fewer recognizes its next batch.
  throughLine?: number;
};

// Keyed by content hash, so paging through a PDF neither extracts nor recognizes it again, and an
// edited file is read fresh. A few documents only, since a text can run to megabytes.
const MAX_CACHED_DOCS = 4;
const docs = new Map<string, PdfDoc>();

export function resetPdfDocs(): void {
  docs.clear();
}

export async function readPdfText(
  path: string,
  hash: string,
  opts: PdfReadOptions = {},
): Promise<PdfRead> {
  let doc = docs.get(hash);
  let failed: string | undefined;
  if (!doc) {
    // Reika's own temp dir, not the PDF's: that one is the user's project.
    const workDir = spillDir();
    const extracted = await extractPdfText(path, {
      sandbox: opts.sandbox,
      signal: opts.signal,
      workDir,
    });
    if (extracted.ok) {
      const cut = extracted.cut ? ` It was cut at ${MAX_TEXT_BYTES / 1024 / 1024}MB.` : '';
      doc = {
        text: extracted.text.trimEnd() + '\n',
        pages: pageLines(extracted.pages),
        how: `text extracted with ${extracted.via}.${cut}`,
      };
    } else if (extracted.reason === 'no-text') {
      doc = {
        text: '',
        pages: [],
        how: 'a scan, recognized with OCR, which can misread characters.',
      };
      const why = await recognizeNextPages(path, doc, opts);
      if (why)
        return { ok: false, why: `It has no text layer, and OCR could not read it: ${why}.` };
    } else {
      return { ok: false, why: `No text could be extracted: ${extracted.detail ?? 'failed'}.` };
    }
  } else if (
    doc.scan &&
    doc.scan.done < doc.scan.total &&
    lineCount(doc.text) < (opts.throughLine ?? 0)
  ) {
    failed = await recognizeNextPages(path, doc, opts);
  }
  docs.delete(hash);
  docs.set(hash, doc);
  if (docs.size > MAX_CACHED_DOCS) docs.delete(docs.keys().next().value!);

  const { scan } = doc;
  return {
    ok: true,
    text: doc.text,
    pages: doc.pages,
    scan: scan != null,
    note: `(This is a PDF: ${doc.how} Layout, figures and drawings are not in it, and the file cannot be edited through this text.)`,
    ...(scan && scan.done < scan.total ? { pending: { ...scan, failed } } : {}),
  };
}

// Trailing blank pages start past the trimmed text, so they are put on its last line.
export function pageLines(pages: string[]): PdfPage[] {
  const last = Math.max(1, lineCount(pages.join('').trimEnd()) + 1);
  let line = 1;
  return pages.map((text, i) => {
    const page = { number: i + 1, line: Math.min(line, last), text };
    line += lineCount(text);
    return page;
  });
}

function lineCount(text: string): number {
  return text.split('\n').length - 1;
}

// Appends the next batch to `doc`. Returns why it could not, or undefined.
async function recognizeNextPages(
  path: string,
  doc: PdfDoc,
  opts: PdfReadOptions,
): Promise<string | undefined> {
  opts.onProgress?.('Scanned PDF with no text layer; rendering pages for OCR…\n');
  const ocr = await ocrPdfPages(path, doc.scan?.done ?? 0, {
    sandbox: opts.sandbox,
    langs: opts.langs,
    signal: opts.signal,
    workDir: spillDir(),
    onRendered: (first, last, total) =>
      opts.onProgress?.(`Reading pages ${first}–${last} of ${total} with OCR:`),
    onPage: page => opts.onProgress?.(` ${page}`),
  });
  opts.onProgress?.('\n');
  if (!ocr.ok) return ocr.detail;
  if (doc.text) doc.text += '\n';
  for (const [i, page] of ocr.pages.entries()) {
    if (i > 0) doc.text += '\n';
    doc.pages.push({ number: ocr.from + i + 1, line: lineCount(doc.text) + 1, text: page });
    doc.text += formatOcrPages(ocr.from + i, [page]);
  }
  doc.scan = { done: ocr.next ?? ocr.total, total: ocr.total };
  return undefined;
}
