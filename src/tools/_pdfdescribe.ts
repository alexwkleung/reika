import { randomBytes } from 'node:crypto';
import { realpath, readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { imageBlock } from '../agent/attachments.js';
import { NO_FIGURE } from '../ocr/vision.js';
import type { FigureReader, VisionNote } from '../types.js';
import { hasFigureCaption, pageHasFigure, scanPdfPages } from './_pdffigures.js';
import type { PdfPage } from './_pdfread.js';
import { renderPdfPages } from './_pdftext.js';
import { spillDir } from './_spill.js';

// What a PDF's text leaves out (#1237): the vision model describes the pages in a read's line window
// that have a figure on them. The window picks the pages, so the model asks for nothing and there is
// no argument to learn. One page at a time and only pages the read covers: on a local engine a page
// takes about a minute, and the vision model often shares the main model's server.

// Pages newly described by one read; the rest are named with the offset that gets them.
export const MAX_FIGURE_PAGES_PER_READ = 3;
// Pages looked at for a figure in one read, about a tenth of a second each.
const MAX_SCANNED_PAGES = 60;
const SCAN_BATCH = 10;

type KnownPages = {
  // Whether the page has a figure.
  figure: Map<number, boolean>;
  // The description, or null when the vision model saw no figure.
  described: Map<number, string | null>;
};

// By content hash. Descriptions are small and slow to get, so more documents than the text cache.
const MAX_KNOWN_DOCS = 32;
const known = new Map<string, KnownPages>();

export function resetPdfFigures(): void {
  known.clear();
  chosen.clear();
}

// A fetched PDF the user did choose: the harness fetched a link their prompt asked for (or the one
// they picked in the paste dialog), so a hosted vision model may see its pages, here and on a later
// `read`. Only the harness sets this; a PDF the model fetched itself is never in here.
const chosen = new Set<string>();
const MAX_CHOSEN_PDFS = 32;

export async function markChosenPdf(path: string): Promise<void> {
  const real = await realpath(path).catch(() => path);
  chosen.delete(real);
  chosen.add(real);
  if (chosen.size > MAX_CHOSEN_PDFS) chosen.delete(chosen.keys().next().value!);
}

async function isChosenPdf(path: string): Promise<boolean> {
  const real = await realpath(path).catch(() => path);
  return chosen.has(real);
}

// Said once where the model would otherwise wonder why a PDF's charts are missing.
export const HOSTED_FETCH_SKIP_NOTE =
  '…(Charts and figures in this PDF were not described: the vision model is hosted, and only a link you chose sends pages to it.)';

function knownPages(hash: string): KnownPages {
  const pages = known.get(hash) ?? { figure: new Map(), described: new Map() };
  known.delete(hash);
  known.set(hash, pages);
  if (known.size > MAX_KNOWN_DOCS) known.delete(known.keys().next().value!);
  return pages;
}

export type PdfFigures = {
  // Labelled descriptions and what is missing, or '' when there is nothing to say.
  text: string;
  // Pages with a figure that were not described.
  skipped: number[];
  // The same for the user, short: 'described pages 1–3 · page 4 not described'.
  note: string;
  // Only the part of `note` that went well.
  shown: string;
  // What the vision model said, one entry a page, for the user (#1363). Includes pages described
  // earlier in the session, which this read returns again: `note` already names them that way.
  notes: VisionNote[];
  // Whether a page was sent to the vision model and answered, so the read returned something new.
  fresh: boolean;
};

export async function describePdfFigures(
  pdf: { path: string; name: string; hash: string; pages: PdfPage[]; scan: boolean },
  window: { first: number; last: number },
  reader: FigureReader,
  opts: {
    sandbox?: boolean;
    signal?: AbortSignal;
    onProgress?: (chunk: string) => void;
    onPage?: (page: number) => void;
    // For an attachment, which is made before the turn: whether the model can read the rest itself.
    attached?: { canRead: boolean };
    // The path the next read must name, when the text shown is not the PDF's own (a fetched PDF's
    // `.txt`, where paging would show lines but describe nothing).
    readPath?: string;
  } = {},
): Promise<PdfFigures> {
  const nothing: PdfFigures = {
    text: '',
    skipped: [],
    note: '',
    shown: '',
    notes: [],
    fresh: false,
  };
  if (reader.budget.max <= 0) return nothing;
  // A PDF the model found on the web is not one the user chose to send to a hosted model.
  if (!reader.local && (await isFetchedPdf(pdf.path)) && !(await isChosenPdf(pdf.path))) {
    return { ...nothing, text: HOSTED_FETCH_SKIP_NOTE };
  }

  const pages = pagesInWindow(pdf.pages, window);
  const cache = knownPages(pdf.hash);
  const missed = await findFigures(pdf, pages, cache, opts);

  const blocks: string[] = [];
  const notes: VisionNote[] = [];
  const seen: number[] = [];
  const empty: number[] = [];
  const skipped: PdfPage[] = [];
  let described = 0;
  let fresh = false;
  let failure = '';
  for (const page of pages) {
    if (!cache.figure.get(page.number)) continue;
    let text = cache.described.get(page.number);
    if (text === undefined) {
      if (
        failure ||
        opts.signal?.aborted ||
        described >= MAX_FIGURE_PAGES_PER_READ ||
        reader.budget.used >= reader.budget.max
      ) {
        skipped.push(page);
        continue;
      }
      described++;
      reader.budget.used++;
      opts.onPage?.(page.number);
      opts.onProgress?.(`Describing the figures on page ${page.number} with the vision model…\n`);
      const outcome = await describePage(pdf.path, page.number, reader, opts);
      if ('failure' in outcome) {
        failure = outcome.failure;
        skipped.push(page);
        continue;
      }
      text = outcome.text;
      cache.described.set(page.number, text);
      fresh = true;
      if (!text) empty.push(page.number);
    }
    if (!text) continue;
    seen.push(page.number);
    blocks.push(imageBlock({ path: pdf.name, page: String(page.number) }, text));
    notes.push({ label: `Page ${page.number}`, text });
  }

  const lines: string[] = [];
  if (blocks.length > 0) {
    lines.push(
      "(A vision model's descriptions of the figures on these pages, not the figures themselves.)",
      ...blocks,
    );
  }
  if (skipped.length > 0) {
    const [subject, verb] =
      skipped.length === 1
        ? [`page ${skipped[0].number} has a figure that is`, 'it']
        : [`pages ${skipped.map(p => p.number).join(', ')} have figures that are`, 'them'];
    const spent = !opts.attached && reader.budget.used >= reader.budget.max;
    const on = opts.readPath ? ` on ${opts.readPath}` : '';
    let next = ` — call read${on} with ${nextWindow(pdf.pages, skipped)} to have ${verb} described`;
    if (failure) next = ` — the vision model failed: ${failure}`;
    else if (spent) next = ` — this turn's limit of ${reader.budget.max} pages is used up`;
    else if (opts.attached?.canRead === false) next = '';
    lines.push(`…(${subject} not described${next})`);
  }
  if (missed) lines.push(`…(${missed})`);
  const left = skipped.map(p => p.number);
  const shown = [
    seen.length > 0 && `described ${pageList(seen)}`,
    empty.length > 0 && `no figure on ${pageList(empty)}`,
  ]
    .filter(Boolean)
    .join(' · ');
  const note = [
    shown,
    left.length > 0 &&
      `${pageList(left)} not described${failure ? ' (the vision model failed)' : ''}`,
    missed && 'some pages not checked for figures',
  ]
    .filter(Boolean)
    .join(' · ');
  return { text: lines.join('\n'), skipped: left, note, shown, notes, fresh };
}

// Just the pages the next read can describe. With the default limit each step sent the same few
// hundred lines again, which costs context and reads as a loop (agent/readtrace.ts).
function nextWindow(pages: PdfPage[], skipped: PdfPage[]): string {
  const from = skipped[0];
  const last = skipped.slice(0, MAX_FIGURE_PAGES_PER_READ).at(-1)!;
  const after = pages.find(p => p.number > last.number && p.line > last.line);
  return `offset=${from.line}${after ? ` limit=${after.line - from.line}` : ''}`;
}

// 'page 2', 'pages 1–3, 5'.
function pageList(pages: number[]): string {
  const runs: [number, number][] = [];
  for (const p of pages) {
    const last = runs.at(-1);
    if (last && p === last[1] + 1) last[1] = p;
    else runs.push([p, p]);
  }
  const text = runs.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join(', ');
  return `page${pages.length === 1 ? '' : 's'} ${text}`;
}

// A page with no text shares its line with the page after it, so one line can cover several.
function pagesInWindow(pages: PdfPage[], window: { first: number; last: number }): PdfPage[] {
  return pages.filter((page, i) => {
    const end = i + 1 < pages.length ? Math.max(page.line, pages[i + 1].line - 1) : Infinity;
    return page.line <= window.last && end >= window.first;
  });
}

// Fills in `cache.figure`. Returns why some pages were not looked at, or ''.
async function findFigures(
  pdf: { path: string; scan: boolean },
  pages: PdfPage[],
  cache: KnownPages,
  opts: {
    sandbox?: boolean;
    signal?: AbortSignal;
    attached?: { canRead: boolean };
    readPath?: string;
  },
): Promise<string> {
  let unknown = pages.filter(p => !cache.figure.has(p.number));
  // A scan is one picture per page with no character boxes to mask, so only a caption tells.
  if (pdf.scan) {
    for (const p of unknown) cache.figure.set(p.number, hasFigureCaption(p.text));
    return '';
  }
  const past = unknown[MAX_SCANNED_PAGES];
  unknown = unknown.slice(0, MAX_SCANNED_PAGES);
  for (let i = 0; i < unknown.length; i += SCAN_BATCH) {
    const batch = unknown.slice(i, i + SCAN_BATCH);
    const scans = await scanPdfPages(
      pdf.path,
      batch.map(p => p.number),
      { dir: spillDir(), sandbox: opts.sandbox, signal: opts.signal },
    );
    if ('failure' in scans) return `pages could not be checked for figures: ${scans.failure}`;
    scans.forEach((scan, j) => cache.figure.set(scan.page, pageHasFigure(scan, batch[j].text)));
  }
  if (!past) return '';
  const unchecked = `pages from ${past.number} on were not checked for figures`;
  if (opts.attached?.canRead === false) return unchecked;
  const on = opts.readPath ? ` on ${opts.readPath}` : '';
  return `${unchecked} — call read${on} with offset=${past.line} to check them`;
}

async function describePage(
  path: string,
  page: number,
  reader: FigureReader,
  opts: { sandbox?: boolean; signal?: AbortSignal },
): Promise<{ text: string | null } | { failure: string }> {
  const rendered = await renderPdfPages(path, page - 1, 1, {
    dir: spillDir(),
    // Two subagents can read the same page at once.
    name: `figure-${randomBytes(4).toString('hex')}`,
    sandbox: opts.sandbox,
    signal: opts.signal,
  });
  if ('failure' in rendered) return rendered;
  const [file] = rendered.files;
  if (!file) return { failure: 'the page could not be drawn' };
  try {
    const outcome = await reader.describe(await readFile(file), opts.signal);
    if (!outcome.ok) {
      return {
        failure:
          outcome.reason === 'no-text' ? 'it returned nothing' : (outcome.detail ?? 'it failed'),
      };
    }
    // Models dress the marker up (`**NO FIGURE**`, `NO FIGURE.`).
    const bare = outcome.text.replace(/[^a-z ]/gi, '').trim();
    return { text: bare.toUpperCase() === NO_FIGURE ? null : outcome.text };
  } catch (e) {
    return { failure: e instanceof Error ? e.message : String(e) };
  } finally {
    await rm(file, { force: true });
  }
}

// `fetch_url` saves its PDFs in the spill directory.
async function isFetchedPdf(path: string): Promise<boolean> {
  try {
    return dirname(await realpath(path)) === (await realpath(spillDir()));
  } catch {
    return true;
  }
}
