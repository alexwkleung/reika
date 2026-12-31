import { spawn } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { onPath } from '../skills/skills.js';
import { sandboxPlan } from './_sandbox.js';
import { systemOcr } from '../ocr/system.js';
import type { OcrProvider } from '../ocr/types.js';

// Text out of a PDF `fetch_url` saved (#1201), with what the machine already has: poppler's
// `pdftotext` when it is on PATH, else PDFKit through `osascript` on stock macOS. A PDF library
// would be several MB in the bundle (mupdf is AGPL besides) for a download seen once in 946
// sessions. A scan has no text layer and comes back `no-text`.

export type PdfText =
  // `cut` when the text ran past MAX_TEXT_BYTES and the rest was dropped. `pages` is the same text
  // split by page.
  | { ok: true; text: string; pages: string[]; via: 'pdftotext' | 'PDFKit'; cut: boolean }
  | { ok: false; reason: 'no-extractor' | 'no-text' | 'failed'; detail?: string };

const EXTRACT_TIMEOUT_MS = 30_000;
// Text is a few times smaller than its PDF, except in a PDF built to expand: one compressed stream
// can inflate to gigabytes. Past this the text so far is kept and the extractor stopped.
export const MAX_TEXT_BYTES = 64 * 1024 * 1024;

// Read from argv, never interpolated, so a path with a quote in it cannot become script.
const PDFKIT_SCRIPT = [
  'function run(argv) {',
  '  ObjC.import("PDFKit");',
  '  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));',
  '  if (doc.isNil()) throw new Error("could not open the PDF");',
  '  let text = "";',
  '  for (let i = 0; i < Number(doc.pageCount); i++) {',
  '    const page = doc.pageAtIndex(i).string;',
  '    text += (page.isNil() ? "" : page.js) + "\\n\\f";',
  '  }',
  '  return text;',
  '}',
].join('\n');

async function chooseExtractor(
  path: string,
): Promise<{ via: 'pdftotext' | 'PDFKit'; cmd: string; args: string[] } | null> {
  if (await onPath('pdftotext')) {
    // Not `-layout`: it prints a two-column page's columns side by side, so every line joins two
    // unrelated sentences, and pads it with 35-55% more characters of spaces.
    return { via: 'pdftotext', cmd: 'pdftotext', args: [path, '-'] };
  }
  if (process.platform === 'darwin') {
    return {
      via: 'PDFKit',
      cmd: 'osascript',
      args: ['-l', 'JavaScript', '-e', PDFKIT_SCRIPT, path],
    };
  }
  return null;
}

// The PDF is a stranger's file and the parser is native code, so it runs under the same Seatbelt
// profile as a model's bash command: no network, writes only in the spill dir it sits in. Off
// macOS, or with REIKA_SANDBOX=0, it runs as a model's `pdftotext` would there, unconfined.
// Set on a run that was killed rather than one the command itself failed: what it was asked to do is
// still worth retrying. Kept apart because a cancel says nothing about the PDF, where a timeout may
// come back every time.
export type PdfStop = 'cancelled' | 'timeout';
type RunResult = { stdout: string; cut: boolean } | { failure: string; stopped?: PdfStop };

export function runConfined(
  cmd: string,
  args: string[],
  opts: { dir: string; sandbox?: boolean; timeoutMs: number; signal?: AbortSignal },
): Promise<RunResult> {
  if (opts.signal?.aborted) return Promise.resolve({ failure: 'aborted', stopped: 'cancelled' });
  if (opts.sandbox !== false) {
    const plan = sandboxPlan(opts.dir, { network: false });
    if ('args' in plan) {
      args = [...plan.args, cmd, ...args];
      cmd = '/usr/bin/sandbox-exec';
    }
  }
  return new Promise(resolve => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let cut = false;
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);
    const abort = () => child.kill('SIGKILL');
    opts.signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      if (cut) return;
      const room = MAX_TEXT_BYTES - bytes;
      chunks.push(chunk.subarray(0, room));
      bytes += Math.min(chunk.byteLength, room);
      if (chunk.byteLength >= room) {
        cut = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', err => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      resolve({ failure: err.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      if (opts.signal?.aborted) {
        resolve({ failure: 'aborted', stopped: 'cancelled' });
        return;
      }
      if (!cut && (timedOut || code !== 0)) {
        // The last line: PDFKit leads with CoreGraphics noise, osascript ends on the real error.
        resolve({
          failure: timedOut
            ? `timed out after ${opts.timeoutMs / 1000}s`
            : stderr.trim().split('\n').at(-1) || `exit ${code}`,
          ...(timedOut ? { stopped: 'timeout' as const } : {}),
        });
        return;
      }
      resolve({ stdout: Buffer.concat(chunks).toString('utf8'), cut });
    });
  });
}

export async function extractPdfText(
  path: string,
  // `workDir` is the dir the confined parser may write to; the PDF's own unless given.
  opts: { sandbox?: boolean; signal?: AbortSignal; workDir?: string } = {},
): Promise<PdfText> {
  const extractor = await chooseExtractor(path);
  if (!extractor) {
    return {
      ok: false,
      reason: 'no-extractor',
      detail: 'no PDF text extractor on PATH (`pdftotext` comes with poppler)',
    };
  }
  const run = await runConfined(extractor.cmd, extractor.args, {
    dir: opts.workDir ?? dirname(path),
    sandbox: opts.sandbox,
    timeoutMs: EXTRACT_TIMEOUT_MS,
    signal: opts.signal,
  });
  if ('failure' in run) {
    return { ok: false, reason: 'failed', detail: `${extractor.via}: ${run.failure}` };
  }
  if (!run.stdout.trim()) {
    return { ok: false, reason: 'no-text', detail: 'no text layer (a scan?)' };
  }
  const pages = splitPdfPages(run.stdout);
  return { ok: true, text: pages.join(''), pages, via: extractor.via, cut: run.cut };
}

// Both extractors end every page with a form feed. What follows the last one is only the newline
// osascript prints, or a page cut short at MAX_TEXT_BYTES.
export function splitPdfPages(stdout: string): string[] {
  const pages = stdout.split('\f');
  if (!pages[pages.length - 1].trim()) pages.pop();
  return pages;
}

// ---------------------------------------------------------------------------------------------
// OCR for a PDF with no text layer (#1201): PDFKit renders a batch of pages to PNGs beside the
// PDF, and system OCR reads each one. Local only: the PDF came from a URL the model chose, so its
// pages never go to the vision-model fallback, which would upload them. A batch at a time, since
// OCR is about half a second a page; `fetch_url` runs the next batch when the URL is fetched again.

export const OCR_PAGE_BATCH = 20;
export const RENDER_TIMEOUT_MS = 60_000;
// Long side of a rendered page. 2x a letter page is 1584px; a poster or drawing would otherwise
// render to hundreds of megapixels.
const MAX_RENDER_PX = 3000;

const RENDER_SCRIPT = [
  'function run(argv) {',
  '  ObjC.import("PDFKit");',
  '  ObjC.import("AppKit");',
  '  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));',
  '  if (doc.isNil()) throw new Error("could not open the PDF");',
  '  const from = Number(argv[1]), to = Math.min(doc.pageCount, from + Number(argv[2]));',
  '  const files = [];',
  '  for (let i = from; i < to; i++) {',
  '    const page = doc.pageAtIndex(i);',
  '    const box = page.boundsForBox(0).size;',
  `    const scale = Math.min(2, ${MAX_RENDER_PX} / Math.max(box.width, box.height, 1));`,
  '    const image = page.thumbnailOfSizeForBox(',
  '      $.NSMakeSize(box.width * scale, box.height * scale), 0);',
  '    const rep = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation);',
  '    const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());',
  '    const file = argv[3] + "-p" + (i + 1) + ".png";',
  // Not atomically: an atomic write stages in macOS's per-user temp folder, which does not follow
  // TMPDIR while the sandbox profile allows Node's os.tmpdir(), which does, so a custom TMPDIR gets
  // the write refused (#1521). These images are one run's own, read only after the script exits.
  '    if (!png.writeToFileAtomically(file, false)) throw new Error("could not write " + file);',
  '    files.push(file);',
  '  }',
  '  return JSON.stringify({ total: Number(doc.pageCount), files: files });',
  '}',
].join('\n');

// Pages `from` (0-based) on as PNGs in `dir`, which the caller deletes.
export async function renderPdfPages(
  path: string,
  from: number,
  count: number,
  opts: { dir: string; name: string; sandbox?: boolean; signal?: AbortSignal },
): Promise<{ total: number; files: string[] } | { failure: string; stopped?: PdfStop }> {
  if (process.platform !== 'darwin') return { failure: 'page rendering needs macOS' };
  const prefix = join(opts.dir, opts.name);
  // The script names page N's image `<prefix>-pN.png` and only prints the list at the end, so a run
  // that fails or is killed partway leaves images the caller has no list of — pages `from` on are
  // the ones it could have written, so those are what gets swept.
  const partial = Array.from(
    { length: Math.max(0, count) },
    (_, i) => `${prefix}-p${from + i + 1}.png`,
  );
  const sweep = () => Promise.all(partial.map(f => rm(f, { force: true }).catch(() => {})));
  const run = await runConfined(
    'osascript',
    ['-l', 'JavaScript', '-e', RENDER_SCRIPT, path, String(from), String(count), prefix],
    {
      dir: opts.dir,
      sandbox: opts.sandbox,
      timeoutMs: RENDER_TIMEOUT_MS,
      signal: opts.signal,
    },
  );
  if ('failure' in run) {
    await sweep();
    return { failure: `PDFKit: ${run.failure}`, ...(run.stopped ? { stopped: run.stopped } : {}) };
  }
  try {
    const rendered: { total: number; files: string[] } = JSON.parse(run.stdout);
    return { total: Number(rendered.total), files: rendered.files };
  } catch {
    await sweep();
    return { failure: 'PDFKit: unreadable page list' };
  }
}

export type PdfOcr =
  // `next` is the first page (0-based) not yet recognized, or null when this batch reached the end.
  | { ok: true; total: number; from: number; pages: string[]; next: number | null }
  // With `stopped` the batch's pages are still unread, and the caller may retry them.
  | { ok: false; reason: 'unavailable' | 'failed'; detail: string; stopped?: PdfStop };

export async function ocrPdfPages(
  path: string,
  from: number,
  opts: {
    sandbox?: boolean;
    ocr?: OcrProvider;
    langs?: string[];
    signal?: AbortSignal;
    batch?: number;
    // Where the page images go while OCR reads them. Beside the PDF unless given, which is right
    // only for a PDF in reika's own temp dir.
    workDir?: string;
    // Progress for the live area: the pages rendered, then each page as OCR finishes it.
    onRendered?: (first: number, last: number, total: number) => void;
    onPage?: (page: number) => void;
  } = {},
): Promise<PdfOcr> {
  if (process.platform !== 'darwin') {
    return { ok: false, reason: 'unavailable', detail: 'page rendering needs macOS' };
  }
  const rendered = await renderPdfPages(path, from, opts.batch ?? OCR_PAGE_BATCH, {
    dir: opts.workDir ?? dirname(path),
    name: basename(path).replace(/\.pdf$/i, ''),
    sandbox: opts.sandbox,
    signal: opts.signal,
  });
  if ('failure' in rendered) {
    return {
      ok: false,
      reason: 'failed',
      detail: rendered.failure,
      ...(rendered.stopped ? { stopped: rendered.stopped } : {}),
    };
  }
  opts.onRendered?.(from + 1, from + rendered.files.length, rendered.total);
  const ocr = opts.ocr ?? systemOcr(opts.langs);
  const pages: string[] = [];
  try {
    for (const file of rendered.files) {
      if (opts.signal?.aborted)
        return { ok: false, reason: 'failed', detail: 'aborted', stopped: 'cancelled' };
      const outcome = await ocr(await readFile(file), opts.signal);
      // Before the page is kept: the caller caches it, and a cancelled page would stay failed.
      if (opts.signal?.aborted)
        return { ok: false, reason: 'failed', detail: 'aborted', stopped: 'cancelled' };
      if (!outcome.ok && outcome.reason === 'unavailable') {
        return { ok: false, reason: 'unavailable', detail: 'system OCR is not available' };
      }
      opts.onPage?.(from + pages.length + 1);
      pages.push(
        outcome.ok
          ? outcome.text
          : outcome.reason === 'no-text'
            ? '(no text recognized on this page)'
            : `(OCR failed on this page${outcome.detail ? `: ${outcome.detail}` : ''})`,
      );
    }
  } finally {
    await Promise.all(rendered.files.map(f => rm(f, { force: true })));
  }
  const end = from + rendered.files.length;
  const { total } = rendered;
  return { ok: true, total, from, pages, next: end < total ? end : null };
}

// `--- page N ---` before each page's text, the one shape `fetch_url` and `read` show a scan in.
export function formatOcrPages(from: number, pages: string[]): string {
  return pages.map((text, i) => `--- page ${from + i + 1} ---\n${text.trim()}`).join('\n\n') + '\n';
}
