import stringWidth from 'string-width';
import { labelText } from '../display/diagrams.js';
import { glyphs as terminalGlyphs, type Glyphs } from './glyphs.js';
import { wrapStyledRows } from './layout.js';
import { drawnWidth, sanitizeTerminalText } from './termtext.js';
import { theme, themeChalk } from './theme.js';

// A grid of cells the text diagrams are drawn on (diagramtext.ts). Lines are kept as the sides each
// cell connects to, so where two meet the right junction falls out (`├`, `┴`, `┼`) and no caller
// picks one. Text always wins over a line, whichever was drawn first. Columns may be negative: a
// drawing is shifted to start at 0 when it is read out.

const NORTH = 1;
const EAST = 2;
const SOUTH = 4;
const WEST = 8;

const LINES: Record<number, string> = {
  [NORTH]: '│',
  [SOUTH]: '│',
  [NORTH | SOUTH]: '│',
  [EAST]: '─',
  [WEST]: '─',
  [EAST | WEST]: '─',
  [SOUTH | EAST]: '┌',
  [SOUTH | WEST]: '┐',
  [NORTH | EAST]: '└',
  [NORTH | WEST]: '┘',
  [NORTH | SOUTH | EAST]: '├',
  [NORTH | SOUTH | WEST]: '┤',
  [EAST | WEST | SOUTH]: '┬',
  [EAST | WEST | NORTH]: '┴',
  [NORTH | EAST | SOUTH | WEST]: '┼',
};
const ROUND: Record<string, string> = { '┌': '╭', '┐': '╮', '└': '╰', '┘': '╯' };

// `line` is a border or a connector, `note` the text on one, `text` what a box says.
type Paint = 'line' | 'note' | 'text';
type Cell = { sides: number; dashed: boolean; round: boolean; text?: string; paint: Paint };
export type BoxStyle = { round?: boolean; pointed?: boolean };

const segmenter = new Intl.Segmenter();

export class TextCanvas {
  private rows: Map<number, Cell>[] = [];

  constructor(private readonly glyphs: Glyphs = terminalGlyphs) {}

  private cell(x: number, y: number): Cell {
    const row = (this.rows[y] ??= new Map());
    let cell = row.get(x);
    if (!cell) row.set(x, (cell = { sides: 0, dashed: false, round: false, paint: 'line' }));
    return cell;
  }

  private connect(x: number, y: number, sides: number, dashed: boolean): void {
    const cell = this.cell(x, y);
    // A dash crossing or joining a solid line is drawn as the junction, which has no dashed form.
    cell.dashed = dashed && (cell.sides === 0 || cell.dashed);
    cell.sides |= sides;
  }

  across(y: number, from: number, to: number, dashed = false): void {
    const [left, right] = from < to ? [from, to] : [to, from];
    for (let x = left; x <= right; x++) {
      this.connect(x, y, (x < right ? EAST : 0) | (x > left ? WEST : 0), dashed);
    }
  }

  down(x: number, from: number, to: number, dashed = false): void {
    for (let y = from; y <= to; y++) {
      this.connect(x, y, (y > from ? NORTH : 0) | (y < to ? SOUTH : 0), dashed);
    }
  }

  // What is in a cell, for a connector looking for a way past: a plain line can be crossed.
  at(x: number, y: number): 'free' | 'across' | 'down' | 'taken' {
    const cell = this.rows[y]?.get(x);
    if (!cell) return 'free';
    if (cell.text !== undefined) return 'taken';
    if (cell.sides === (EAST | WEST)) return 'across';
    return cell.sides === (NORTH | SOUTH) ? 'down' : 'taken';
  }

  // Whether a connector already meets this border cell.
  isJoined(x: number, y: number): boolean {
    const sides = this.rows[y]?.get(x)?.sides ?? 0;
    return sides !== (EAST | WEST) && sides !== (NORTH | SOUTH);
  }

  // A line through neighbouring cells.
  trace(path: { x: number; y: number }[], dashed = false): void {
    for (let i = 1; i < path.length; i++) {
      const [a, b] = [path[i - 1]!, path[i]!];
      if (a.y === b.y) this.across(a.y, a.x, b.x, dashed);
      else this.down(a.x, Math.min(a.y, b.y), Math.max(a.y, b.y), dashed);
    }
  }

  extent(): { left: number; right: number; top: number; bottom: number } {
    const extent = {
      left: Infinity,
      right: -Infinity,
      top: Infinity,
      bottom: this.rows.length - 1,
    };
    this.rows.forEach((row, y) => {
      extent.top = Math.min(extent.top, y);
      for (const x of row.keys()) {
        extent.left = Math.min(extent.left, x);
        extent.right = Math.max(extent.right, x);
      }
    });
    return extent;
  }

  write(x: number, y: number, text: string, paint: Paint): void {
    let at = x;
    for (const { segment } of segmenter.segment(text)) {
      const width = drawnWidth(segment);
      if (width === 0) continue;
      Object.assign(this.cell(at, y), { text: segment, paint });
      for (let i = 1; i < width; i++) Object.assign(this.cell(at + i, y), { text: '', paint });
      at += width;
    }
  }

  frame(x: number, y: number, width: number, height: number): void {
    this.across(y, x, x + width - 1);
    this.across(y + height - 1, x, x + width - 1);
    this.down(x, y, y + height - 1);
    this.down(x + width - 1, y, y + height - 1);
  }

  // A box around centred lines. Connectors may join its border; nothing shows through its inside.
  box(x: number, y: number, width: number, height: number, lines: string[], style: BoxStyle = {}) {
    this.frame(x, y, width, height);
    if (style.round) {
      for (const cx of [x, x + width - 1]) {
        for (const cy of [y, y + height - 1]) this.cell(cx, cy).round = true;
      }
    }
    const first = y + 1 + Math.floor((height - 2 - lines.length) / 2);
    for (let row = y + 1; row < y + height - 1; row++) {
      this.write(x + 1, row, ' '.repeat(width - 2), 'text');
      const line = lines[row - first];
      if (line) {
        this.write(x + 1 + Math.floor((width - 2 - drawnWidth(line)) / 2), row, line, 'text');
      }
    }
    if (style.pointed) {
      const middle = y + Math.floor(height / 2);
      this.write(x, middle, '<', 'line');
      this.write(x + width - 1, middle, '>', 'line');
    }
  }

  // Makes every line drawn so far in these cells final, so one drawn later passes behind.
  seal(x: number, y: number, width: number, height: number): void {
    for (let cy = y; cy < y + height; cy++) {
      for (let cx = x; cx < x + width; cx++) {
        const cell = this.cell(cx, cy);
        cell.text ??= this.lineGlyph(cell);
      }
    }
  }

  private lineGlyph(cell: Cell): string {
    const line = LINES[cell.sides] ?? ' ';
    if (cell.dashed && line === '─') return this.glyphs.dash;
    if (cell.dashed && line === '│') return this.glyphs.dashDown;
    return cell.round && this.glyphs.border === 'round' ? (ROUND[line] ?? line) : line;
  }

  // The drawing as styled rows, or null when one is wider than `width`. Measured as Ink does, since
  // Ink is what would wrap a row that is over, while the cells above are the terminal's.
  toRows(width: number): string[] | null {
    const { left, top } = this.extent();
    const out: string[] = [];
    for (let y = top; y < this.rows.length; y++) {
      const row = this.rows[y] ?? new Map<number, Cell>();
      const end = Math.max(left - 1, ...row.keys());
      const runs: { text: string; paint: Paint }[] = [];
      for (let x = left; x <= end; x++) {
        const cell = row.get(x);
        const text = cell ? (cell.text ?? this.lineGlyph(cell)) : ' ';
        const last = runs.at(-1);
        // A blank takes the style beside it, so it does not split a run in two.
        if (last && (!cell || last.paint === cell.paint)) last.text += text;
        else runs.push({ text, paint: cell?.paint ?? 'line' });
      }
      const plain = runs.map(run => run.text).join('');
      if (stringWidth(plain.trimEnd()) > width) return null;
      const final = runs.at(-1);
      if (final) final.text = final.text.trimEnd();
      out.push(runs.map(run => PAINT[run.paint](run.text)).join(''));
    }
    return out;
  }
}

const PAINT: Record<Paint, (text: string) => string> = {
  line: text => (text.trim() ? themeChalk(theme.muted)(text) : text),
  note: text => (text.trim() ? themeChalk(theme.secondary)(text) : text),
  text: text => text,
};

// Sanitized after its entities are read: `#27;` spells an escape character.
export function labelLines(text: string, labelWidth: number, isMarkdown = false): string[] {
  return sanitizeTerminalText(labelText(text, isMarkdown))
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .flatMap(line => wrapStyledRows(line, labelWidth, true));
}

export function linesWidth(lines: string[]): number {
  return Math.max(0, ...lines.map(drawnWidth));
}
