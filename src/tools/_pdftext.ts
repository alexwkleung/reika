import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import { onPath } from '../skills/skills.js';
import { sandboxPlan } from './_sandbox.js';

// Text out of a PDF `fetch_url` saved (#1201), with what the machine already has: poppler's
// `pdftotext` when it is on PATH, else PDFKit through `osascript` on stock macOS. A PDF library
// would be several MB in the bundle (mupdf is AGPL besides) for a download seen once in 946
// sessions. A scan has no text layer and comes back `no-text`.

export type PdfText =
  | { ok: true; text: string; via: 'pdftotext' | 'PDFKit' }
  | { ok: false; reason: 'no-extractor' | 'no-text' | 'failed'; detail?: string };

const EXTRACT_TIMEOUT_MS = 30_000;
const MAX_TEXT_BYTES = 16 * 1024 * 1024;

// Read from argv, never interpolated, so a path with a quote in it cannot become script.
const PDFKIT_SCRIPT = [
  'function run(argv) {',
  '  ObjC.import("PDFKit");',
  '  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));',
  '  if (doc.isNil()) throw new Error("could not open the PDF");',
  '  const text = doc.string;',
  '  return text.isNil() ? "" : text.js;',
  '}',
].join('\n');

async function chooseExtractor(
  path: string,
): Promise<{ via: 'pdftotext' | 'PDFKit'; cmd: string; args: string[] } | null> {
  if (await onPath('pdftotext')) {
    return { via: 'pdftotext', cmd: 'pdftotext', args: ['-layout', path, '-'] };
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
export async function extractPdfText(
  path: string,
  opts: { sandbox?: boolean } = {},
): Promise<PdfText> {
  const extractor = await chooseExtractor(path);
  if (!extractor) {
    return {
      ok: false,
      reason: 'no-extractor',
      detail: 'no PDF text extractor on PATH (`pdftotext` comes with poppler)',
    };
  }
  let { cmd, args } = extractor;
  if (opts.sandbox !== false) {
    const plan = sandboxPlan(dirname(path), { network: false });
    if ('args' in plan) {
      args = [...plan.args, cmd, ...args];
      cmd = '/usr/bin/sandbox-exec';
    }
  }
  return new Promise(resolve => {
    execFile(
      cmd,
      args,
      { timeout: EXTRACT_TIMEOUT_MS, maxBuffer: MAX_TEXT_BYTES, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          // The last line: PDFKit leads with CoreGraphics noise, osascript ends on the real error.
          const line =
            String(stderr ?? '')
              .trim()
              .split('\n')
              .at(-1) || err.message;
          resolve({ ok: false, reason: 'failed', detail: `${extractor.via}: ${line}` });
          return;
        }
        // pdftotext ends each page with a form feed, which reads as junk in a gutter.
        const text = String(stdout).replace(/\f/g, '\n');
        resolve(
          text.trim()
            ? { ok: true, text, via: extractor.via }
            : { ok: false, reason: 'no-text', detail: 'no text layer (a scan?)' },
        );
      },
    );
  });
}
