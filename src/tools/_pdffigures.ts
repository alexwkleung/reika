import { runConfined, RENDER_TIMEOUT_MS } from './_pdftext.js';

// Which pages of a PDF have a chart, diagram or picture on them (#1237). The text layer does not
// say, and neither do the embedded images: most charts are vector drawings. So each page is drawn
// small, its characters are masked out, and what ink is left is measured. PDFKit gives both the
// drawing and the character boxes, so this is macOS only, like the rendering for OCR.

export type PageScan = {
  page: number;
  width: number;
  height: number;
  // The drawn page as a BMP, base64.
  bmp: string;
  // x, y, width, height of each character, flat, in tenths of a pixel from the bottom left.
  boxes: number[];
};

// The pixel sizes below were measured at a third of a point, which makes a letter page 264px tall.
// The bounds keep small slides readable and a poster from being drawn huge.
const SCAN_SCALE = 1 / 3;
const SCAN_MIN_PX = 264;
const SCAN_MAX_PX = 400;

// Per character rather than per line: a line's box also covers a figure between two labels.
const SCAN_SCRIPT = [
  'function run(argv) {',
  '  ObjC.import("PDFKit");',
  '  ObjC.import("AppKit");',
  '  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));',
  '  if (doc.isNil()) throw new Error("could not open the PDF");',
  '  return JSON.stringify(argv.slice(1).map(Number).map(n => {',
  '    const page = doc.pageAtIndex(n - 1);',
  // Character boxes are in the unrotated page's space.
  '    page.rotation = 0;',
  '    const box = page.boundsForBox(1);',
  '    const side = Math.max(box.size.width, box.size.height, 1);',
  `    const scale = Math.min(${SCAN_MAX_PX}, Math.max(${SCAN_MIN_PX}, side * ${SCAN_SCALE})) / side;`,
  '    const w = Math.max(1, Math.round(box.size.width * scale));',
  '    const h = Math.max(1, Math.round(box.size.height * scale));',
  '    const image = page.thumbnailOfSizeForBox($.NSMakeSize(w, h), 1);',
  '    const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, w, h, 8, 4, true, false, $.NSDeviceRGBColorSpace, w * 4, 32);',
  '    $.NSGraphicsContext.saveGraphicsState;',
  '    $.NSGraphicsContext.setCurrentContext(',
  '      $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));',
  '    $.NSColor.whiteColor.set;',
  '    $.NSRectFill($.NSMakeRect(0, 0, w, h));',
  '    image.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, w, h), $.NSZeroRect, 2, 1);',
  '    $.NSGraphicsContext.restoreGraphicsState;',
  '    const boxes = [];',
  '    const chars = Number(page.numberOfCharacters);',
  '    for (let i = 0; i < chars; i++) {',
  '      const r = page.characterBoundsAtIndex(i);',
  '      if (r.size.width <= 0) continue;',
  '      for (const v of [r.origin.x - box.origin.x, r.origin.y - box.origin.y,',
  '                       r.size.width, r.size.height]) boxes.push(Math.round(v * scale * 10));',
  '    }',
  '    const bmp = rep.representationUsingTypeProperties($.NSBitmapImageFileTypeBMP, $());',
  '    return { page: n, width: w, height: h, boxes: boxes,',
  '             bmp: ObjC.unwrap(bmp.base64EncodedStringWithOptions(0)) };',
  '  }));',
  '}',
].join('\n');

// `pages` are 1-based and must exist.
export async function scanPdfPages(
  path: string,
  pages: number[],
  opts: { dir: string; sandbox?: boolean; signal?: AbortSignal },
): Promise<PageScan[] | { failure: string }> {
  if (process.platform !== 'darwin') return { failure: 'finding figures needs macOS' };
  const run = await runConfined(
    'osascript',
    ['-l', 'JavaScript', '-e', SCAN_SCRIPT, path, ...pages.map(String)],
    { ...opts, timeoutMs: RENDER_TIMEOUT_MS },
  );
  if ('failure' in run) return { failure: `PDFKit: ${run.failure}` };
  try {
    return JSON.parse(run.stdout) as PageScan[];
  } catch {
    return { failure: 'PDFKit: unreadable page scan' };
  }
}

// Leftover ink, as a share of the page, past which it has a figure. Over 284 hand-labelled pages
// (papers, books, slides, a form, a manual), this found all 122 with a figure and flagged 9 of the
// 162 without. At 0.15% two sparse slides are missed.
const MIN_FIGURE_INK = 0.0012;
// A small line drawing leaves less than that, so on a page with a figure caption this is enough.
const MIN_CAPTIONED_INK = 0.00015;

export function pageHasFigure(scan: PageScan, text: string): boolean {
  const { all, figure } = leftoverInk(scan);
  return figure >= MIN_FIGURE_INK || (all >= MIN_CAPTIONED_INK && hasFigureCaption(text));
}

const CAPTION_RE =
  /^\s*(?:Figure|Fig\.?|Chart|Diagram)\s+(?:[A-Z]\.?)?\d[\d.\-–]*\s*(?:[:.|—–]|[A-Z]|$)/m;

export function hasFigureCaption(text: string): boolean {
  return CAPTION_RE.test(text);
}

const PAPER = 0;
const INK = 1;
const TEXT = 2;
// How far a color channel must be from the background's to count as ink.
const INK_CONTRAST = 30;
const MARGIN = 0.06;
// A rule: a straight run at least this long and at most this thick, in pixels.
const RULE_LENGTH = 20;
const RULE_THICKNESS = 2;

type Pixels = { width: number; height: number; color: (i: number) => [number, number, number] };

// Pixel 0 is the bottom left, as in the character boxes.
function decodePixels(scan: PageScan): Pixels {
  const { width, height } = scan;
  const bmp = Buffer.from(scan.bmp, 'base64');
  const start = bmp.readUInt32LE(10);
  const topDown = bmp.readInt32LE(22) < 0;
  const bytes = bmp.readUInt16LE(28) / 8;
  const stride = Math.ceil((width * bytes) / 4) * 4;
  return {
    width,
    height,
    color: i => {
      const row = Math.floor(i / width);
      const k = start + (topDown ? height - 1 - row : row) * stride + (i % width) * bytes;
      return [bmp[k], bmp[k + 1], bmp[k + 2]];
    },
  };
}

// `all` is everything that is not text. `figure` also leaves out table lines, frames and tinted
// boxes around text.
export function leftoverInk(scan: PageScan): { all: number; figure: number } {
  const pixels = decodePixels(scan);
  const map = inkMap(pixels);
  dropMarginsAndBands(map, pixels);
  maskText(map, scan);
  const share = () => map.reduce((n, v) => n + (v === INK ? 1 : 0), 0) / map.length;
  const all = share();
  dropTextBoxes(map, pixels);
  dropRules(map, pixels);
  return { all, figure: share() };
}

function maskText(map: Uint8Array, { width, height, boxes }: PageScan): void {
  for (let i = 0; i < boxes.length; i += 4) {
    const [x, y, w, h] = boxes.slice(i, i + 4).map(v => v / 10);
    const right = Math.min(width, Math.ceil(x + w + 1));
    const top = Math.min(height, Math.ceil(y + h + 1));
    for (let row = Math.max(0, Math.floor(y - 1)); row < top; row++) {
      for (let col = Math.max(0, Math.floor(x - 1)); col < right; col++) {
        map[row * width + col] = TEXT;
      }
    }
  }
}

function inkMap({ width, height, color }: Pixels): Uint8Array {
  // The page's commonest color is its background, so a dark or tinted slide is not all ink.
  const counts = new Map<number, number>();
  let background = 0;
  for (let i = 0; i < width * height; i++) {
    const [a, b, c] = color(i);
    const key = ((a >> 3) << 10) | ((b >> 3) << 5) | (c >> 3);
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if (n > (counts.get(background) ?? 0)) background = key;
  }
  const paper = [background >> 10, (background >> 5) & 31, background & 31].map(v => v * 8 + 4);
  const map = new Uint8Array(width * height);
  for (let i = 0; i < map.length; i++) {
    if (color(i).some((v, channel) => Math.abs(v - paper[channel]) > INK_CONTRAST)) map[i] = INK;
  }
  return map;
}

// The page's edge holds stamps and page numbers, and a slide's top or bottom a full-width band.
function dropMarginsAndBands(map: Uint8Array, { width, height }: Pixels): void {
  const side = Math.round(width * MARGIN);
  const end = Math.round(height * MARGIN);
  for (let row = 0; row < height; row++) {
    const line = map.subarray(row * width, (row + 1) * width);
    const outer = row < height * 0.15 || row >= height * 0.85;
    const band = outer && line.reduce((n, v) => n + v, 0) >= width * 0.8;
    if (band || row < end || row >= height - end) line.fill(PAPER);
    line.fill(PAPER, 0, side);
    line.fill(PAPER, width - side);
  }
}

// A tinted sidebar, table or heading band: one connected region that is wide, holds text, and is
// flat color (or only a line tall). A figure is never all three in the pages measured.
const BOX_MIN_WIDTH = 0.5;
const BOX_MIN_TEXT = 0.15;
const BOX_MIN_FLAT = 0.2;
const BOX_LINE_HEIGHT = 0.05;

function dropTextBoxes(map: Uint8Array, pixels: Pixels): void {
  const { width, height } = pixels;
  const seen = new Uint8Array(map.length);
  const neighbors = (i: number) => {
    const col = i % width;
    const near = [i - width, i + width];
    if (col > 0) near.push(i - 1);
    if (col < width - 1) near.push(i + 1);
    return near.filter(n => n >= 0 && n < map.length);
  };
  for (let first = 0; first < map.length; first++) {
    if (seen[first] || map[first] !== INK) continue;
    const region = [first];
    seen[first] = 1;
    for (let i = 0; i < region.length; i++) {
      for (const n of neighbors(region[i])) {
        if (seen[n] || map[n] === PAPER) continue;
        seen[n] = 1;
        region.push(n);
      }
    }
    let [left, right, bottom, top] = [width, 0, height, 0];
    for (const i of region) {
      const col = i % width;
      const row = Math.floor(i / width);
      left = Math.min(left, col);
      right = Math.max(right, col);
      bottom = Math.min(bottom, row);
      top = Math.max(top, row);
    }
    if (right - left + 1 < width * BOX_MIN_WIDTH) continue;
    const ink = region.filter(i => map[i] === INK);
    if (region.length - ink.length < region.length * BOX_MIN_TEXT) continue;
    const isFlat = (i: number) =>
      neighbors(i).every(
        n => map[n] === TEXT || (map[n] === INK && sameColor(pixels.color(i), pixels.color(n))),
      );
    if (
      top - bottom + 1 <= height * BOX_LINE_HEIGHT ||
      ink.filter(isFlat).length >= ink.length * BOX_MIN_FLAT
    ) {
      for (const i of ink) map[i] = PAPER;
    }
  }
}

function sameColor(a: number[], b: number[]): boolean {
  return a.reduce((sum, v, channel) => sum + Math.abs(v - b[channel]), 0) <= 12;
}

// A run goes on through masked text, or the words in a table would cut its lines short.
function dropRules(map: Uint8Array, { width, height }: Pixels): void {
  const rules: number[] = [];
  const drop = (length: number, lines: number, index: (along: number, line: number) => number) => {
    const at = (along: number, line: number) =>
      line >= 0 && line < lines ? map[index(along, line)] : PAPER;
    const thickness = (along: number, line: number) => {
      let n = 1;
      for (let d = 1; d <= RULE_THICKNESS && at(along, line + d) === INK; d++) n++;
      for (let d = 1; d <= RULE_THICKNESS && at(along, line - d) === INK; d++) n++;
      return n;
    };
    for (let line = 0; line < lines; line++) {
      for (let start = 0; start < length; start++) {
        let stop = start;
        while (stop < length && at(stop, line) !== PAPER) stop++;
        if (stop - start >= RULE_LENGTH) {
          for (let i = start; i < stop; i++) {
            if (at(i, line) === INK && thickness(i, line) <= RULE_THICKNESS) {
              rules.push(index(i, line));
            }
          }
        }
        start = stop;
      }
    }
  };
  drop(width, height, (col, row) => row * width + col);
  drop(height, width, (row, col) => row * width + col);
  // After both passes: a frame's corner belongs to two rules.
  for (const i of rules) map[i] = PAPER;
}
