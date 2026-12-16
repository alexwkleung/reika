import { readFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { resolveUserPath } from './_paths.js';
import { createHash } from 'node:crypto';
import { gutterLine } from './_lineref.js';
import { onPath } from '../skills/skills.js';
import type { Tool, ToolResult } from '../types.js';

// Lines returned when the model gives no `limit`. Exported because the agent loop has to resolve
// the same window this tool does to tell a narrowing re-read from a repeat (agent/readtrace.ts):
// a default read followed by an explicit `limit` is only recognizable as narrowing if both sides
// agree on what the default was.
export const READ_DEFAULT_LIMIT = 300;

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
    const path = String(args.path);
    const offset = Math.max(1, Number(args.offset ?? 1));
    const limit = Math.max(1, Number(args.limit ?? READ_DEFAULT_LIMIT));
    const full = resolveUserPath(ctx.cwd, path);
    const bytes = await readFile(full);
    const kind = binaryKind(bytes);
    if (kind) return await binaryRefusal(kind, bytes.length, path, full);
    const text = bytes.toString('utf8');
    // Hash the whole file (not the returned slice) so a window-varying re-read of the same
    // region hashes identically; the loop's ReadTrace uses it to tell an unchanged re-read
    // from a refetch after the file changed. Cheap: the bytes are already in memory.
    const contentHash = createHash('sha1').update(text).digest('hex');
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
        : '';
    return {
      summary: `Read ${rel} lines ${offset}-${end} of ${total}`,
      payload: numbered + more,
      contentHash,
    };
  },
};

// Decoded as UTF-8, a binary file reads as lines of garbage with a valid hash, which a model
// cannot tell from a real read (#1201). The NUL test is the one `_treediff.ts` uses; a PDF is
// named by its magic too, since one with uncompressed streams can open with no NUL at all.
const BINARY_SNIFF_BYTES = 8000;

function binaryKind(bytes: Buffer): string | null {
  const head = bytes.subarray(0, BINARY_SNIFF_BYTES);
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return 'a PDF';
  if (!head.includes(0)) return null;
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'a PNG image';
  }
  if (head[0] === 0xff && head[1] === 0xd8) return 'a JPEG image';
  if (head.subarray(0, 2).toString('latin1') === 'PK') return 'a zip archive';
  if (head.subarray(0, 16).toString('latin1') === 'SQLite format 3\0') return 'a SQLite database';
  return 'binary data';
}

// textutil ships with macOS and reads these; a .docx is also a zip, so it is named by extension.
const TEXTUTIL_EXTS = /\.(docx?|rtf|odt)$/i;

async function binaryRefusal(
  kind: string,
  size: number,
  path: string,
  full: string,
): Promise<ToolResult> {
  const quoted = /^[\w./~+-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
  let next = `Inspect it with a shell tool instead, e.g. \`file ${quoted}\`.`;
  if (kind === 'a PDF') {
    if (await onPath('pdftotext')) {
      next = `Extract its text with \`pdftotext -layout ${quoted} -\`.`;
    } else if (process.platform === 'darwin') {
      next = `Extract its text with \`osascript -l JavaScript -e 'ObjC.import("PDFKit"); $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(${JSON.stringify(full).replace(/'/g, `'\\''`)})).string.js'\`.`;
    } else {
      next = 'No PDF text extractor is on PATH (`pdftotext` comes with poppler).';
    }
  } else if (process.platform === 'darwin' && TEXTUTIL_EXTS.test(path)) {
    next = `Extract its text with \`textutil -convert txt -stdout ${quoted}\`.`;
  }
  return {
    summary: `Read ${path}: not text (${kind}, ${size} bytes)`,
    payload: `(${path} is ${kind}, not a text file, so read cannot show it. ${next})`,
  };
}
