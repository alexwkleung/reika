import type { DiagramModel } from '../display/diagrams.js';
import { labelLines, linesWidth, TextCanvas } from './textcanvas.js';

// A sequence diagram as text: a column for each participant, a row or more for each message.
// Activation bars and background colours are left out; everything that carries words is drawn.

type Sequence = Extract<DiagramModel, { type: 'sequence' }>;
type Head = '►' | '>' | 'x' | null;
type Message = {
  kind: 'message';
  from: number;
  to: number;
  label: string[];
  dashed: boolean;
  head: Head;
  bothEnds: boolean;
};
type Note = { kind: 'note'; place: 'left' | 'right' | 'over'; from: number; to: number } & {
  lines: string[];
};
type Section = { title: string[]; items: Item[] };
type Block = { kind: 'block'; sections: Section[] };
type Item = Message | Note | Block;
type Extent = { left: number; right: number };

// Pele's numbers for its message types (`LINETYPE`, a const enum it does not export). Half arrows
// and central connections are not here, so a diagram with one is shown as source.
const ARROWS: Record<number, Pick<Message, 'dashed' | 'head' | 'bothEnds'>> = {
  0: { dashed: false, head: '►', bothEnds: false },
  1: { dashed: true, head: '►', bothEnds: false },
  3: { dashed: false, head: 'x', bothEnds: false },
  4: { dashed: true, head: 'x', bothEnds: false },
  5: { dashed: false, head: null, bothEnds: false },
  6: { dashed: true, head: null, bothEnds: false },
  24: { dashed: false, head: '>', bothEnds: false },
  25: { dashed: true, head: '>', bothEnds: false },
  33: { dashed: false, head: '►', bothEnds: true },
  34: { dashed: true, head: '►', bothEnds: true },
};
const NOTE = 2;
const AUTONUMBER = 26;
// Activation starts and ends, and a coloured background's: nothing to draw.
const SILENT = new Set([17, 18, 22, 23]);
const BLOCK_STARTS: Record<number, string> = {
  10: 'loop',
  12: 'alt',
  15: 'opt',
  19: 'par',
  27: 'critical',
  30: 'break',
  32: 'par',
};
const BLOCK_SECTIONS: Record<number, string> = { 13: 'else', 20: 'and', 28: 'option' };
const BLOCK_ENDS = new Set([11, 14, 16, 21, 29, 31]);
const NOTE_PLACES = ['left', 'right', 'over'] as const;

const MIN_COLUMN_GAP = 4;
// Each level costs four columns, so no pane has room for more; the drawing also recurses by level.
const MAX_NESTED_BLOCKS = 40;

export function sequenceToText(
  model: Sequence,
  width: number,
  labelWidth: number,
): string[] | 'undrawable' | null {
  // A participant that starts or ends part-way down, or sits in a named group, would lose that.
  if (model.createdActors.size > 0 || model.destroyedActors.size > 0) return 'undrawable';
  if (model.boxes.some(box => box.name)) return 'undrawable';
  const items = readItems(model, labelWidth);
  if (!items) return 'undrawable';
  const actors = [...model.actors.values()].map(actor =>
    labelLines(actor.description || actor.name, labelWidth),
  );
  const columns = placeColumns(actors, items);
  if (columns.at(-1)! - columns[0]! > width) return null;

  const canvas = new TextCanvas();
  const title = labelLines(model.title ?? '', width);
  const actorRows = Math.max(1, ...actors.map(lines => lines.length));
  const top = title.length > 0 ? title.length + 1 : 0;
  const lifelineTop = top + actorRows + 1;
  title.forEach((line, i) => canvas.write(0, i, line, 'text'));
  const bottom = drawItems(canvas, items, columns, lifelineTop + 1) + 1;
  // Named again at the foot, as on the page: it closes the columns, and the top may have scrolled off.
  for (const y of [top, bottom]) {
    actors.forEach((lines, i) => {
      const size = linesWidth(lines) + 4;
      canvas.box(columns[i]! - Math.floor(size / 2), y, size, actorRows + 2, lines);
    });
  }
  for (const x of columns) canvas.down(x, lifelineTop, bottom);
  return canvas.toRows(width);
}

// Null when the diagram holds something this file does not draw.
function readItems(model: Sequence, labelWidth: number): Item[] | null {
  const order = new Map([...model.actors.keys()].map((name, i) => [name, i]));
  const root: Item[] = [];
  const open: Block[] = [];
  let items = root;
  let next = 1;
  let step = 1;
  let isNumbered = false;
  for (const { type = -1, from, to, message, placement, centralConnection } of model.messages) {
    if (typeof message !== 'string') {
      if (type !== AUTONUMBER) return null;
      next = message.start ?? next;
      step = message.step ?? step;
      isNumbered = message.visible;
      continue;
    }
    if (SILENT.has(type)) continue;
    const start = BLOCK_STARTS[type];
    const section = BLOCK_SECTIONS[type];
    if (start || section) {
      const text = `${start ?? section}${message.trim() ? ` [${message.trim()}]` : ''}`;
      const added: Section = { title: labelLines(text, labelWidth), items: [] };
      if (start) {
        if (open.length === MAX_NESTED_BLOCKS) return null;
        const block: Block = { kind: 'block', sections: [added] };
        items.push(block);
        open.push(block);
      } else {
        const block = open.at(-1);
        if (!block) return null;
        block.sections.push(added);
      }
      items = added.items;
      continue;
    }
    if (BLOCK_ENDS.has(type)) {
      open.pop();
      items = open.at(-1)?.sections.at(-1)?.items ?? root;
      continue;
    }
    const a = order.get(from ?? '');
    const b = order.get(to ?? '');
    if (a === undefined || b === undefined) return null;
    if (type === NOTE) {
      const place = NOTE_PLACES[placement ?? -1];
      if (!place) return null;
      const [left, right] = [Math.min(a, b), Math.max(a, b)];
      items.push({
        kind: 'note',
        place,
        from: left,
        to: right,
        lines: labelLines(message, labelWidth),
      });
      continue;
    }
    const arrow = ARROWS[type];
    if (!arrow || centralConnection) return null;
    const label = labelLines(`${isNumbered ? `${next}. ` : ''}${message}`, labelWidth);
    next += step;
    items.push({ kind: 'message', from: a, to: b, label, ...arrow });
  }
  return open.length === 0 ? root : null;
}

// Each participant as far left as the labels between it and the ones before it allow.
function placeColumns(actors: string[][], items: Item[]): number[] {
  const half = actors.map(lines => Math.ceil((linesWidth(lines) + 4) / 2));
  const gaps: { from: number; to: number; gap: number }[] = [];
  const collect = (list: Item[]): void => {
    for (const item of list) {
      if (item.kind === 'block') item.sections.forEach(section => collect(section.items));
      else if (item.kind === 'message') {
        const size = linesWidth(item.label);
        const from = Math.min(item.from, item.to);
        const to = Math.max(item.from, item.to);
        if (from === to) gaps.push({ from, to: to + 1, gap: Math.max(7, size + 4) });
        else gaps.push({ from, to, gap: size + 4 });
      } else {
        const size = linesWidth(item.lines) + 4;
        if (item.place === 'right') gaps.push({ from: item.to, to: item.to + 1, gap: size + 4 });
        else if (item.place === 'left') {
          gaps.push({ from: item.from - 1, to: item.from, gap: size + 4 });
        } else if (item.from === item.to) {
          const side = Math.ceil(size / 2) + 2;
          gaps.push({ from: item.from - 1, to: item.from, gap: side });
          gaps.push({ from: item.from, to: item.from + 1, gap: side });
        } else gaps.push({ from: item.from, to: item.to, gap: size - 4 });
      }
    }
  };
  collect(items);
  const columns = [0];
  for (let i = 1; i < actors.length; i++) {
    let x = columns[i - 1]! + Math.max(MIN_COLUMN_GAP, half[i - 1]! + half[i]! + 1);
    for (const { from, to, gap } of gaps) {
      if (to === i && from >= 0) x = Math.max(x, columns[from]! + gap);
    }
    columns.push(x);
  }
  return columns;
}

function noteExtent(note: Note, columns: number[]): Extent {
  const size = linesWidth(note.lines) + 4;
  const from = columns[note.from]!;
  const to = columns[note.to]!;
  if (note.place === 'right') return { left: to + 2, right: to + 1 + size };
  if (note.place === 'left') return { left: from - 1 - size, right: from - 2 };
  const span = from === to ? size : Math.max(size, to - from + 5);
  const left = Math.floor((from + to) / 2) - Math.floor(span / 2);
  return { left, right: left + span - 1 };
}

function extentOf(item: Item, columns: number[]): Extent {
  if (item.kind === 'note') return noteExtent(item, columns);
  if (item.kind === 'message') {
    const from = columns[item.from]!;
    const to = columns[item.to]!;
    if (from === to) return { left: from, right: from + Math.max(4, 1 + linesWidth(item.label)) };
    return { left: Math.min(from, to), right: Math.max(from, to) };
  }
  const inner = item.sections.flatMap(section => section.items.map(i => extentOf(i, columns)));
  const titleWidth = Math.max(...item.sections.map(section => linesWidth(section.title)));
  let left = Math.min(...inner.map(extent => extent.left), inner.length > 0 ? Infinity : 0) - 2;
  // A side drawn down another participant's column would read as part of it.
  while (columns.includes(left)) left--;
  let right = Math.max(left + titleWidth + 5, ...inner.map(extent => extent.right + 2));
  while (columns.includes(right)) right++;
  return { left, right };
}

// Returns the first row under what it drew.
function drawItems(canvas: TextCanvas, items: Item[], columns: number[], top: number): number {
  let y = top;
  for (const item of items) {
    if (item.kind === 'message') y = drawMessage(canvas, item, columns, y);
    else if (item.kind === 'note') {
      const { left, right } = noteExtent(item, columns);
      const height = item.lines.length + 2;
      canvas.box(left, y, right - left + 1, height, item.lines);
      canvas.seal(left, y, right - left + 1, height);
      y += height;
    } else y = drawBlock(canvas, item, columns, y);
  }
  return y;
}

function drawBlock(canvas: TextCanvas, block: Block, columns: number[], top: number): number {
  const { left, right } = extentOf(block, columns);
  let y = top;
  block.sections.forEach((section, i) => {
    canvas.across(y, left, right, i > 0);
    // The first line sits in the border, and the rest of a wrapped title under it.
    section.title.forEach((line, row) => {
      canvas.write(left + 2, y + row, row === 0 ? ` ${line} ` : ` ${line}`, 'note');
    });
    y = drawItems(canvas, section.items, columns, y + Math.max(1, section.title.length));
  });
  canvas.across(y, left, right);
  canvas.down(left, top, y);
  canvas.down(right, top, y);
  return y + 1;
}

const BACKWARD: Record<string, string> = { '►': '◄', '>': '<', x: 'x' };

function drawMessage(canvas: TextCanvas, item: Message, columns: number[], top: number): number {
  const from = columns[item.from]!;
  const to = columns[item.to]!;
  const y = top + item.label.length;
  if (from === to) {
    item.label.forEach((line, row) => canvas.write(from + 2, top + row, line, 'note'));
    canvas.across(y, from, from + 4, item.dashed);
    canvas.down(from + 4, y, y + 1);
    canvas.across(y + 1, item.head ? from + 1 : from, from + 4, item.dashed);
    if (item.head) canvas.write(from + 1, y + 1, BACKWARD[item.head]!, 'line');
    return y + 2;
  }
  const isForward = from < to;
  const middle = (from + to) / 2;
  item.label.forEach((line, row) => {
    canvas.write(Math.ceil(middle - linesWidth([line]) / 2), top + row, line, 'note');
  });
  // A headed end stops short of the column: `►│` is an arrival, `►┤` a line that goes on.
  const inward = isForward ? 1 : -1;
  const start = item.bothEnds ? from + inward : from;
  canvas.across(y, start, item.head ? to - inward : to, item.dashed);
  if (item.head) {
    const glyph = (forward: boolean) => (forward ? item.head! : BACKWARD[item.head!]!);
    canvas.write(to - inward, y, glyph(isForward), 'line');
    if (item.bothEnds) canvas.write(from + inward, y, glyph(!isForward), 'line');
  }
  return y + 1;
}
