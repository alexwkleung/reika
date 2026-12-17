import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { onPath } from '../skills/skills.js';
import { sandboxPlan } from './_sandbox.js';

// Text out of a PDF `fetch_url` saved (#1201), with what the machine already has: poppler's
// `pdftotext` when it is on PATH, else PDFKit through `osascript` on stock macOS. A PDF library
// would be several MB in the bundle (mupdf is AGPL besides) for a download seen once in 946
// sessions. A scan has no text layer and comes back `no-text`.

export type PdfText =
  // `cut` when the text ran past MAX_TEXT_BYTES and the rest was dropped.
  | { ok: true; text: string; via: 'pdftotext' | 'PDFKit'; cut: boolean }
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
  '  const text = doc.string;',
  '  return text.isNil() ? "" : text.js;',
  '}',
].join('\n');

async function chooseExtractor(
  path: string,
): Promise<{ via: 'pdftotext' | 'PDFKit'; cmd: string; args: string[] } | null> {
  if (await onPath('pdftotext')) {
    return { via: 'pdftotext', cmd: 'pdftotext', args: ['-layout', '-nopgbrk', path, '-'] };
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
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let cut = false;
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, EXTRACT_TIMEOUT_MS);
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
      resolve({ ok: false, reason: 'failed', detail: `${extractor.via}: ${err.message}` });
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (!cut && (timedOut || code !== 0)) {
        // The last line: PDFKit leads with CoreGraphics noise, osascript ends on the real error.
        const line = timedOut
          ? `timed out after ${EXTRACT_TIMEOUT_MS / 1000}s`
          : stderr.trim().split('\n').at(-1) || `exit ${code}`;
        resolve({ ok: false, reason: 'failed', detail: `${extractor.via}: ${line}` });
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      resolve(
        text.trim()
          ? { ok: true, text, via: extractor.via, cut }
          : { ok: false, reason: 'no-text', detail: 'no text layer (a scan?)' },
      );
    });
  });
}
