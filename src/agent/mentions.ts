import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, resolve } from 'node:path';
import { imageBlock } from './attachments.js';
import { binaryKind } from '../tools/_binary.js';
import { readPdfText } from '../tools/_pdfread.js';
import { describePdfFigures } from '../tools/_pdfdescribe.js';
import type { OcrProvider } from '../ocr/types.js';
import type { FigureReader } from '../types.js';

const MENTION_RE = /(?:^|\s)@(\S+)/g;
const MAX_MENTION_BYTES = 50_000;

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff']);

// Bare (un-@'d) image paths, so dragging a file into the terminal just works — every terminal
// that supports drop inserts a backslash-escaped path, hence the `\ ` alternative. Requiring a
// path separator is what keeps prose out: "rename logo.png" is talking about a file, while
// "/Users/me/shot.png" or "./shot.png" is handing one over.
const IMAGE_PATH_RE =
  /(?:^|\s)((?:\\ |[^\s])*\/(?:\\ |[^\s])*\.(?:png|jpe?g|gif|webp|bmp|tiff?))(?=\s|$)/gi;

export type MentionExpansion = {
  augmented: string;
  display: string;
  found: string[];
  // User-facing lines for attachments that were recognized but couldn't be read (no OCR on this
  // platform, no text in the image). A silently dropped attachment is indistinguishable from the
  // model ignoring it, so these go to the scrollback rather than nowhere.
  notices: string[];
  // Lines for what was attached or took a while, so the spinner is not its only trace.
  receipts: string[];
};

export async function expandMentions(
  input: string,
  cwd: string,
  opts?: {
    ocr?: OcrProvider;
    // For a PDF's text (tools/_pdfread.ts). `onPdf` fires first: OCR of a scan takes seconds.
    sandbox?: boolean;
    ocrLangs?: string[];
    signal?: AbortSignal;
    onPdf?: (name: string) => void;
    // The vision model behind `ocr`; absent when it is text recognition alone.
    visionModel?: string;
    figures?: FigureReader;
    onFigurePage?: (name: string, page: number) => void;
    // Whether this turn has the `read` tool. Undefined means yes.
    canRead?: boolean;
  },
): Promise<MentionExpansion> {
  const mentions = collectMentions(input);
  const bareImages = collectBareImagePaths(input).filter(p => !mentions.includes(p));
  if (mentions.length === 0 && bareImages.length === 0) {
    return { augmented: input, display: input, found: [], notices: [], receipts: [] };
  }

  const blocks: string[] = [];
  const found: string[] = [];
  const notices: string[] = [];
  const receipts: string[] = [];
  for (const written of [...mentions, ...bareImages]) {
    const { mention, full } = await resolveMention(written, cwd);
    if (IMAGE_EXTS.has(extname(full).toLowerCase())) {
      const text = await readImageMention(full, opts?.ocr, notices, opts?.signal);
      if (text !== null) {
        const label = attachedImageLabel(Boolean(opts?.visionModel), opts?.canRead !== false);
        blocks.push(`${label}\n${imageBlock({ path: mention }, text)}`);
        const how = opts?.visionModel ? `described by ${opts.visionModel}` : 'read from the image';
        receipts.push(`Attached ${mention} — ${text.length} chars ${how}.`);
        found.push(mention);
      }
      continue;
    }
    try {
      const bytes = await readFile(full);
      const kind = binaryKind(bytes, full);
      let raw = '';
      let note = '';
      let figures = '';
      if (kind === 'a PDF') {
        const name = basename(full);
        opts?.onPdf?.(name);
        const hash = createHash('sha1').update(bytes).digest('hex');
        const pdf = await readPdfText(full, hash, {
          sandbox: opts?.sandbox,
          langs: opts?.ocrLangs,
          signal: opts?.signal,
        });
        if (!pdf.ok) {
          notices.push(`Can't attach ${name} — ${pdf.why}`);
          continue;
        }
        raw = pdf.text;
        note = `${pdf.note}\n`;
        if (pdf.pending) {
          const pages = `pages 1–${pdf.pending.done} of ${pdf.pending.total}`;
          note += `(Only ${pages} of this scan are here.)\n`;
          notices.push(`${name} is a scan — attached only ${pages}.`);
        }
        if (opts?.figures) {
          const described = await describePdfFigures(
            { path: full, name: mention, hash, pages: pdf.pages, scan: pdf.scan },
            { first: 1, last: raw.slice(0, MAX_MENTION_BYTES).trimEnd().split('\n').length },
            opts.figures,
            {
              sandbox: opts.sandbox,
              signal: opts.signal,
              attached: { canRead: opts.canRead !== false },
              onPage: page => opts.onFigurePage?.(name, page),
            },
          );
          if (described.text) figures = `\n${described.text}`;
          if (described.shown) receipts.push(`${name}: ${described.shown}.`);
          if (described.skipped.length > 0) {
            const plural = described.skipped.length > 1 ? 's' : '';
            notices.push(
              `${name}: figures on page${plural} ${described.skipped.join(', ')} not described.${opts.canRead === false ? '' : ` The model can read the page${plural} for more.`}`,
            );
          }
        }
      } else if (kind) {
        notices.push(`Can't attach ${basename(full)} — it is ${kind}, not a text file.`);
        continue;
      } else {
        raw = bytes.toString('utf8');
      }
      const truncated =
        raw.length > MAX_MENTION_BYTES
          ? raw.slice(0, MAX_MENTION_BYTES) +
            `\n…(truncated, ${raw.length - MAX_MENTION_BYTES} more bytes)`
          : raw;
      blocks.push(`<file path="${mention}">\n${note}${truncated}${figures}\n</file>`);
      found.push(mention);
    } catch {
      // unreadable mention — silently skip; user can correct or notice missing context
    }
  }

  if (blocks.length === 0)
    return { augmented: input, display: input, found: [], notices, receipts };
  const augmented = `${blocks.join('\n\n')}\n\n${input}`;
  return { augmented, display: input, found, notices, receipts };
}

// Without it, "read shot.png" under a bare block left the model weighing whether to read the file
// again, which costs another vision call.
export function attachedImageLabel(described: boolean, canRead: boolean): string {
  const what = described
    ? "a vision model's description of it, not the image itself"
    : 'the text system OCR recognized in it, not the image itself';
  const again = canRead ? ' Reading it again gives nothing new unless the file changes.' : '';
  return `(reika already read this image for this message. Below is ${what}.${again})`;
}

// An image mention can't be inlined as text, so it goes through OCR. Failures are reported
// rather than swallowed: an image the user deliberately attached is not something to drop
// quietly the way an unreadable @mention is.
async function readImageMention(
  full: string,
  ocr: OcrProvider | undefined,
  notices: string[],
  signal?: AbortSignal,
): Promise<string | null> {
  const label = basename(full);
  // Read before checking for a provider, so nothing that merely *looks* like an image path
  // gets a notice. The bare-path pattern happily matches `https://example.com/logo.png`;
  // that resolves to no file, and a user who pasted a URL never asked to attach anything.
  let bytes: Buffer;
  try {
    bytes = await readFile(full);
  } catch {
    return null; // missing file — same silent skip as any other unresolvable mention
  }
  if (!ocr) {
    notices.push(`Can't attach ${label} — image OCR is unavailable on this platform.`);
    return null;
  }
  const result = await ocr(bytes, signal);
  if (!result.ok) {
    notices.push(
      result.reason === 'unavailable'
        ? result.detail
          ? `Can't attach ${label} — image OCR is unavailable (${result.detail}).`
          : `Can't attach ${label} — image OCR is unavailable on this platform.`
        : result.reason === 'no-text'
          ? `No text found in ${label}.`
          : `Couldn't read ${label}: ${result.detail ?? 'OCR failed'}`,
    );
    return null;
  }
  return result.text;
}

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return resolve(homedir(), p.slice(2));
  return p;
}

// Terminals escape spaces when a file is dropped onto them.
function unescapeDropped(p: string): string {
  return p.replace(/\\ /g, ' ');
}

function mentionFullPath(mention: string, cwd: string): string {
  const expanded = expandHome(unescapeDropped(mention));
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

// A mention that ends a sentence or a clause carries the punctuation (`@chart.png.`), and the
// pattern's `\S+` takes it, so the path named no file and the mention was skipped without a word.
// The punctuation is dropped only when the path as written does not exist, so a file whose name
// really ends in one still resolves.
const TRAILING_PUNCTUATION_RE = /[.,;:!?)\]}'"]+$/;

async function resolveMention(
  mention: string,
  cwd: string,
): Promise<{ mention: string; full: string }> {
  const full = mentionFullPath(mention, cwd);
  const trimmed = mention.replace(TRAILING_PUNCTUATION_RE, '');
  if (!trimmed || trimmed === mention || (await exists(full))) return { mention, full };
  const trimmedFull = mentionFullPath(trimmed, cwd);
  return (await exists(trimmedFull)) ? { mention: trimmed, full: trimmedFull } : { mention, full };
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

function collectMentions(input: string): string[] {
  const out: string[] = [];
  MENTION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MENTION_RE.exec(input)) !== null) {
    out.push(m[1]);
  }
  return out;
}

// Whether the text carries an image path expandMentions would pick up on its own — the
// dragged-in-file form, with no '@' in front of it. Exposed so a caller can tell that this
// text expands into an attachment without paying for the expansion.
export function hasBareImagePath(input: string): boolean {
  return collectBareImagePaths(input).length > 0;
}

function collectBareImagePaths(input: string): string[] {
  const out: string[] = [];
  IMAGE_PATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IMAGE_PATH_RE.exec(input)) !== null) {
    // An @mention matches this pattern too (the @ is just another non-space char); the
    // mention pass already owns those.
    if (!m[1].startsWith('@')) out.push(m[1]);
  }
  return out;
}
