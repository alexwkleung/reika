import { access, open, readFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { resolveUserPath, whitespaceSibling } from './_paths.js';
import { createHash } from 'node:crypto';
import { missingArgsResult } from './_args.js';
import { binaryKind } from './_binary.js';
import { gutterLine } from './_lineref.js';
import { describePdfFigures } from './_pdfdescribe.js';
import { readPdfText } from './_pdfread.js';
import { imageBlock } from '../agent/attachments.js';
import { sniffKnownImageMime } from '../ocr/vision.js';
import type { Tool, ToolContext, ToolResult } from '../types.js';

// Lines returned when the model gives no `limit`. Exported because the agent loop has to resolve
// the same window this tool does to tell a narrowing re-read from a repeat (agent/readtrace.ts):
// a default read followed by an explicit `limit` is only recognizable as narrowing if both sides
// agree on what the default was.
export const READ_DEFAULT_LIMIT = 300;

// A path that exists as given is used untouched; only an absent one falls back to a sibling that
// differs in whitespace alone, and the resolved real name is what the summary reports so the
// model can copy it into its next call.
async function resolveReadable(cwd: string, path: string): Promise<string> {
  const full = resolveUserPath(cwd, path);
  try {
    await access(full);
    return full;
  } catch {
    return (await whitespaceSibling(full)) ?? full;
  }
}

// line-ranged by default
export const readTool: Tool = {
  name: 'read',
  description: `Read lines from a file. Returns up to ${READ_DEFAULT_LIMIT} lines by default. Use offset+limit for paging.`,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path, absolute or relative to cwd.' },
      offset: { type: 'integer', description: 'Starting line, 1-indexed. Default 1.' },
      limit: {
        type: 'integer',
        description: `Max lines to return. Default ${READ_DEFAULT_LIMIT}.`,
      },
    },
    required: ['path'],
  },
  async run(args, ctx) {
    const missing = missingArgsResult('Read', args, ['path']);
    if (missing) return missing;
    const path = String(args.path);
    const offset = Math.max(1, Number(args.offset ?? 1));
    const limit = Math.max(1, Number(args.limit ?? READ_DEFAULT_LIMIT));
    const full = await resolveReadable(ctx.cwd, path);
    const bytes = await readFile(full);
    const kind = binaryKind(bytes, full);
    // A PDF reads as its text, through the same line window as any file; the hash is still the
    // file's own, so paging it is told apart from a change to it.
    const pdfHash = kind === 'a PDF' ? createHash('sha1').update(bytes).digest('hex') : null;
    const pdf = pdfHash
      ? await readPdfText(full, pdfHash, {
          sandbox: ctx.sandbox,
          langs: ctx.ocrLangs,
          signal: ctx.signal,
          onProgress: ctx.onProgress,
          throughLine: offset - 1 + limit,
        })
      : null;
    if (pdf && !pdf.ok) {
      return {
        summary: `Read ${path}: not text (a PDF, ${bytes.length} bytes)`,
        payload: `(${path} is a PDF, not a text file, so read cannot show it. ${pdf.why})`,
      };
    }
    if (kind && !pdf) {
      const image = await readImageText(bytes, path, relative(ctx.cwd, full), ctx);
      if (image?.result) return image.result;
      return await binaryRefusal(kind, bytes.length, path, image?.why);
    }
    const text = pdf ? pdf.text : bytes.toString('utf8');
    // Hash the whole file (not the returned slice) so a window-varying re-read of the same
    // region hashes identically; the loop's ReadTrace uses it to tell an unchanged re-read
    // from a refetch after the file changed. Cheap: the bytes are already in memory.
    const contentHash = pdfHash ?? createHash('sha1').update(text).digest('hex');
    const lines = text.split('\n');
    // A file ending in '\n' yields a trailing '' element; don't count it as a real
    // line, or the continuation marker below claims "1 more line" pointing at nothing.
    const total =
      lines.length > 1 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
    // A path outside cwd relativizes to a long `../../..` chain, which a weak model then copies
    // into its next call; echo what it gave us instead. Common since spill locators live in tmp.
    const relToCwd = relative(ctx.cwd, full);
    const rel = relToCwd && !relToCwd.startsWith('..') ? relToCwd : path;

    // Reading past EOF returns an empty slice with a nonsensical range; say so plainly
    // instead, so a weak model gets a clear correction rather than a blank to retry against.
    if (offset > total && pdf?.pending) {
      const { done, total: pages, failed } = pdf.pending;
      const next = failed
        ? `OCR of the next pages failed: ${failed}`
        : `call read with offset=${total + 1} to recognize the next pages`;
      return {
        summary: `Read ${rel}: offset ${offset} past the ${total} lines recognized so far`,
        payload: `(${rel} is a scanned PDF. Pages 1–${done} of ${pages} are recognized so far, ${total} lines — ${next})`,
        contentHash,
      };
    }
    if (offset > total) {
      return {
        summary: `Read ${rel}: offset ${offset} past end of file (${total} lines)`,
        payload: `(offset ${offset} is past the end of ${rel}, which has ${total} lines — re-read with a smaller offset)`,
        contentHash,
      };
    }

    const sliceEnd = Math.min(offset - 1 + limit, total);
    const slice = lines.slice(offset - 1, sliceEnd);
    const end = offset - 1 + slice.length;
    // Gutter uses `│` (not spaces) so the line-number field can't be mistaken
    // for the line's own leading indentation — everything after `│` is verbatim
    // file content. This keeps weaker models from mis-counting whitespace when
    // they copy text into an edit's old_string.
    const numbered = slice.map((l, i) => gutterLine(offset + i, l)).join('\n');
    // The summary's "of N" is evicted with the payload when this result ages out, so
    // the "more below" signal must live in the payload itself, at the point of recency,
    // and spell out the exact next call — weak models won't infer the offset arithmetic.
    const remaining = total - end;
    const more =
      remaining > 0
        ? `\n…(${remaining} more line${remaining === 1 ? '' : 's'} below — call read with offset=${end + 1} to continue)`
        : pdf?.pending
          ? `\n…(pages ${pdf.pending.done + 1}–${pdf.pending.total} of this scan are not recognized yet — ` +
            (pdf.pending.failed
              ? `OCR failed: ${pdf.pending.failed})`
              : `call read with offset=${end + 1} to continue)`)
          : '';
    const figures =
      pdf && pdfHash && ctx.figures
        ? await describePdfFigures(
            { path: full, name: rel, hash: pdfHash, pages: pdf.pages, scan: pdf.scan },
            { first: offset, last: end },
            ctx.figures,
            { sandbox: ctx.sandbox, signal: ctx.signal, onProgress: ctx.onProgress },
          )
        : null;
    // After the numbered lines, so an offset means the same line with or without a vision model.
    const described = figures?.text ? `\n${figures.text}` : '';
    // The count of a scan's lines grows as its pages are recognized, so the summary says how far.
    const scanned = pdf?.pending
      ? ` (OCR pages 1-${pdf.pending.done} of ${pdf.pending.total})`
      : '';
    return {
      summary: `Read ${rel} lines ${offset}-${end} of ${total}${scanned}`,
      payload: (pdf ? `${pdf.note}\n` : '') + numbered + described + more,
      contentHash,
      ...(figures?.note ? { rowNote: figures.note } : {}),
      ...(figures?.notes.length ? { visionNotes: figures.notes } : {}),
      ...(figures?.fresh ? { newFigures: true } : {}),
    };
  },
};

// `read` when REIKA_VISION_MODEL is set (index.ts `readToolFor`): an image file comes back as the
// vision model's description instead of the binary refusal. Without it the model had no way to see
// a screenshot it found mid-turn, and went to tesseract or PIL pixel loops instead. Only the
// description says so; with no vision model the tool list is byte-identical. Pixels never enter the
// main model's context, so the string-only pipeline is untouched, as for a pasted image.
export const READ_IMAGES_DESCRIPTION =
  'Image files (.png, .jpg, .gif, .webp) come back as a text description of what they show.';

export const imageReadTool: Tool = {
  ...readTool,
  description: `${readTool.description} ${READ_IMAGES_DESCRIPTION}`,
  async run(args, ctx) {
    const missing = missingArgsResult('Read', args, ['path']);
    if (missing) return missing;
    const path = String(args.path);
    const full = await resolveReadable(ctx.cwd, path);
    const mime = ctx.describeImage ? sniffKnownImageMime(await readHead(full)) : null;
    if (!mime || !ctx.describeImage) return readTool.run(args, ctx);
    const bytes = await readFile(full);
    const contentHash = createHash('sha1').update(bytes).digest('hex');
    const relToCwd = relative(ctx.cwd, full);
    const rel = relToCwd && !relToCwd.startsWith('..') ? relToCwd : path;
    const outcome = await ctx.describeImage(bytes, ctx.signal);
    if (!outcome.ok) {
      const why =
        outcome.reason === 'no-text' ? 'it returned nothing' : (outcome.detail ?? 'it failed');
      return {
        summary: `Read ${rel}: image not described (${why})`,
        payload: `(${rel} is an image (${mime}). The vision model could not describe it: ${why}.)`,
        contentHash,
      };
    }
    // Labelled as a description so the model does not treat it as having seen the pixels: a detail
    // the reader left out is unknown, not absent.
    return {
      summary: `Read ${rel}: image (${mime}, ${bytes.length} bytes), described by the vision model`,
      payload: `(A vision model's description of ${rel}, not the image itself.)\n${imageBlock({ path: rel }, outcome.text)}`,
      contentHash,
      // The same words for the user, under the row (#1363): the main model takes the description
      // as fact, so a misreading has to be visible on screen. One image, so no label — the row
      // names the file.
      visionNotes: [{ text: outcome.text }],
    };
  },
};

// `imageReadTool` where the vision model also describes a PDF's figures (index.ts `readToolFor`). Told
// nothing, a model asked about a chart in a PDF never tried `read`: it ran `pdftotext`, found no
// chart, and drew the page itself.
export const READ_PDFS_DESCRIPTION =
  'A PDF comes back as its text plus a description of each chart and picture.';

export const pdfFigureReadTool: Tool = {
  ...imageReadTool,
  description: `${imageReadTool.description} ${READ_PDFS_DESCRIPTION}`,
};

// Enough for every magic sniffKnownImageMime checks; a text file is not read twice in full to learn
// that it is not an image.
async function readHead(full: string): Promise<Uint8Array> {
  const handle = await open(full, 'r');
  try {
    const head = new Uint8Array(16);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

// Larger than any screenshot; a bigger file the model picked is not worth the decode.
export const MAX_OCR_IMAGE_BYTES = 32 * 1024 * 1024;

// With no vision model, an image's text comes from local system OCR in place of the refusal (#1204).
// The tool description does not mention it: the round-0 prefix stays byte-identical, and a model
// that never opens an image pays nothing. Null when the bytes are no image or there is no reader.
async function readImageText(
  bytes: Buffer,
  path: string,
  relToCwd: string,
  ctx: ToolContext,
): Promise<{ result?: ToolResult; why?: string } | null> {
  const mime = ctx.ocrImage ? sniffKnownImageMime(bytes) : null;
  if (!mime || !ctx.ocrImage) return null;
  if (bytes.length > MAX_OCR_IMAGE_BYTES) return { why: 'It is too large for system OCR.' };
  const outcome = await ctx.ocrImage(bytes, ctx.signal);
  if (!outcome.ok) {
    if (outcome.reason === 'no-text') return { why: 'System OCR found no text in it.' };
    const detail = outcome.detail ? `: ${outcome.detail}` : '';
    return {
      why:
        outcome.reason === 'unavailable'
          ? `System OCR is unavailable${detail}.`
          : `System OCR failed${detail}.`,
    };
  }
  const rel = relToCwd && !relToCwd.startsWith('..') ? relToCwd : path;
  return {
    result: {
      summary: `Read ${rel}: image (${mime}, ${bytes.length} bytes), text recognized by system OCR`,
      // Text-only by nature, so a model must not take a silent icon or colour for an absent one.
      payload: `(Text system OCR recognized in ${rel}, not the image itself. Characters can be misread, and anything that is not text is missing.)\n${imageBlock({ path: rel }, outcome.text)}`,
      contentHash: createHash('sha1').update(bytes).digest('hex'),
    },
  };
}

// textutil ships with macOS and reads these; a .docx is also a zip, so it is named by extension.
const TEXTUTIL_EXTS = /\.(docx?|rtf|odt)$/i;

async function binaryRefusal(
  kind: string,
  size: number,
  path: string,
  why?: string,
): Promise<ToolResult> {
  const quoted = /^[\w./~+-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
  let next = `Inspect it with a shell tool instead, e.g. \`file ${quoted}\`.`;
  if (process.platform === 'darwin' && TEXTUTIL_EXTS.test(path)) {
    next = `Extract its text with \`textutil -convert txt -stdout ${quoted}\`.`;
  }
  return {
    summary: `Read ${path}: not text (${kind}, ${size} bytes)`,
    payload: `(${path} is ${kind}, not a text file, so read cannot show it. ${why ? `${why} ` : ''}${next})`,
  };
}
