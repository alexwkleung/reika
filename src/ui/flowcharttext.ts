import type { DiagramModel } from '../display/diagrams.js';
import { routeConnector, type Point, type Rect } from './connectorroute.js';
import { labelLines, linesWidth, TextCanvas, type BoxStyle } from './textcanvas.js';

// A flowchart as text. One link into each box makes a tree, whose connectors cannot cross; the rest
// (loops back, branches that meet again) are then routed around what the tree drew. Subgraphs are
// shown as source, and so is a chart one of whose links finds no way.

type Flowchart = Extract<DiagramModel, { type: 'flowchart' }>;
type Link = { label: string[]; dashed: boolean; head: Head; bothEnds: boolean; to: TreeNode };
// `roomy` spaces the tree out, so the links outside it have somewhere to go.
type TreeNode = { lines: string[]; style: BoxStyle; links: Link[]; roomy: boolean; box: Rect };
type ExtraLink = Link & { from: TreeNode };
type Chart = { roots: TreeNode[]; extras: ExtraLink[] };
type Head = 'arrow' | 'cross' | 'circle' | 'none';

const ROUND: BoxStyle = { round: true };
const POINTED: BoxStyle = { pointed: true };
// The shapes whose label reads the same in a box. Others draw no label, or are pictures.
const SHAPES: Record<string, BoxStyle> = {
  square: {},
  rect: {},
  subroutine: {},
  cylinder: ROUND,
  round: ROUND,
  stadium: ROUND,
  circle: ROUND,
  doublecircle: ROUND,
  ellipse: ROUND,
  diamond: POINTED,
  hexagon: POINTED,
  odd: {},
  lean_right: {},
  lean_left: {},
  trapezoid: {},
  inv_trapezoid: {},
};
const HEADS: Record<string, Head> = {
  arrow_point: 'arrow',
  arrow_cross: 'cross',
  arrow_circle: 'circle',
  arrow_open: 'none',
};

// Each is searched for a way through the whole drawing, and past this it is a tangle anyway.
const MAX_EXTRA_LINKS = 16;

const treeGap = (node: TreeNode) => (node.roomy ? 4 : 2);
const stackGap = (node: TreeNode) => (node.roomy ? 1 : 0);

export function flowchartToText(
  model: Flowchart,
  width: number,
  labelWidth: number,
): string[] | 'undrawable' | null {
  const chart = readChart(model, labelWidth);
  if (!chart) return 'undrawable';
  const title = labelLines(model.title ?? '', width);
  const draw = (isDown: boolean) => {
    const rows = drawChart(chart, isDown, width)?.toRows(width);
    return rows ? [...title, ...(title.length > 0 ? [''] : []), ...rows] : null;
  };
  // The direction is layout, not content, so the other one is tried before the labels are wrapped
  // tighter. Reversed directions are drawn forwards.
  const isAcross = /^(LR|RL)$/.test(model.direction ?? '');
  return isAcross ? (draw(false) ?? draw(true)) : (draw(true) ?? draw(false));
}

function readChart(model: Flowchart, labelWidth: number): Chart | null {
  if (model.subgraphs.length > 0) return null;
  const nodes = new Map<string, TreeNode>();
  for (const [id, node] of model.nodes) {
    const style = SHAPES[node.type ?? 'square'];
    if (!style || node.img || node.icon) return null;
    const lines = labelLines(node.text ?? id, labelWidth, node.labelType === 'markdown');
    const box = { x: 0, y: 0, width: linesWidth(lines) + 4, height: Math.max(1, lines.length) + 2 };
    nodes.set(id, { lines, style, links: [], roomy: false, box });
  }
  const links: ExtraLink[] = [];
  for (const edge of model.edges) {
    const from = nodes.get(edge.start);
    const to = nodes.get(edge.end);
    const bothEnds = edge.type?.startsWith('double_') ?? false;
    const head = HEADS[(edge.type ?? 'arrow_open').replace(/^double_/, '')];
    if (!from || !to || from === to || !head || edge.stroke === 'invisible') return null;
    const label = labelLines(edge.text, labelWidth, edge.labelType === 'markdown');
    links.push({ from, to, label, dashed: edge.stroke === 'dotted', head, bothEnds });
  }
  const parents = pickParents([...nodes.values()], links);
  const extras: ExtraLink[] = [];
  for (const link of links) (parents.get(link.to) === link ? link.from.links : extras).push(link);
  if (extras.length > MAX_EXTRA_LINKS) return null;
  for (const node of nodes.values()) {
    // Siblings share the line out of their parent, so a head at its end would belong to all of them.
    if (node.links.length > 1 && node.links.some(link => link.bothEnds)) return null;
    node.roomy = extras.length > 0;
  }
  return { roots: [...nodes.values()].filter(node => !parents.has(node)), extras };
}

// The link each box hangs from: of those that do not lead back, the one from the furthest box, so a
// box comes after everything that leads to it.
function pickParents(nodes: TreeNode[], links: ExtraLink[]): Map<TreeNode, ExtraLink> {
  const out = new Map<TreeNode, ExtraLink[]>(nodes.map(node => [node, []]));
  for (const link of links) out.get(link.from)!.push(link);
  const entered = new Set(links.map(link => link.to));
  const state = new Map<TreeNode, 'open' | 'done'>();
  const backwards = new Set<ExtraLink>();
  const finished: TreeNode[] = [];
  const visit = (node: TreeNode): void => {
    state.set(node, 'open');
    for (const link of out.get(node)!) {
      if (state.get(link.to) === 'open') backwards.add(link);
      else if (!state.has(link.to)) visit(link.to);
    }
    state.set(node, 'done');
    finished.push(node);
  };
  // From the boxes nothing leads to first, so a loop is entered where the chart enters it.
  for (const node of [...nodes.filter(n => !entered.has(n)), ...nodes]) {
    if (!state.has(node)) visit(node);
  }
  const depth = new Map<TreeNode, number>();
  const parents = new Map<TreeNode, ExtraLink>();
  for (const node of finished.reverse()) {
    const next = (depth.get(node) ?? 0) + 1;
    for (const link of out.get(node)!) {
      if (backwards.has(link) || next <= (depth.get(link.to) ?? 0)) continue;
      depth.set(link.to, next);
      parents.set(link.to, link);
    }
  }
  return parents;
}

function drawChart(chart: Chart, isDown: boolean, width: number): TextCanvas | null {
  const canvas = new TextCanvas();
  // Room outside the tree for the links that go around it. Unused rows are not drawn.
  const margin = chart.extras.length > 0 ? 3 + chart.extras.length * 2 : 0;
  let at = 0;
  for (const root of chart.roots) {
    if (isDown) {
      drawDownwards(canvas, root, at, margin);
      at += spreadAcross(root) + treeGap(root);
    } else {
      drawRightwards(canvas, root, 0, margin + at);
      at += spreadDown(root) + 1 + stackGap(root);
    }
  }
  if (chart.extras.length === 0) return canvas;
  const { left, right, bottom } = canvas.extent();
  if (right - left >= width) return null;
  const area = {
    x: left - margin,
    y: 0,
    width: right - left + 1 + margin * 2,
    height: bottom + 1 + margin,
  };
  return chart.extras.every(link => drawExtraLink(canvas, link, area)) ? canvas : null;
}

function drawExtraLink(canvas: TextCanvas, link: ExtraLink, area: Rect): boolean {
  const path = routeConnector(canvas, link.from.box, link.to.box, area);
  if (!path) return false;
  const label = link.label.length > 0 ? placeLabel(canvas, path, link.label) : [];
  if (!label) return false;
  // A headed end stops short of the border it points at.
  const start = link.bothEnds && link.head !== 'none' ? 1 : 0;
  canvas.trace(path.slice(start, link.head === 'none' ? undefined : -1), link.dashed);
  const drawHead = (tip: Point, border: Point) => {
    const arrow = tip.y < border.y ? '▼' : tip.y > border.y ? '▲' : tip.x < border.x ? '►' : '◄';
    const head = headGlyph(link.head, arrow);
    if (head) canvas.write(tip.x, tip.y, head, 'line');
  };
  drawHead(path.at(-2)!, path.at(-1)!);
  if (link.bothEnds) drawHead(path[1]!, path[0]!);
  for (const { x, y, text } of label) canvas.write(x, y, text, 'note');
  return true;
}

// Where a label sits on its own line, as near the middle as it goes: in a level stretch, or across
// an upright one with nothing beside it. Null when neither is long enough.
function placeLabel(
  canvas: TextCanvas,
  path: Point[],
  label: string[],
): (Point & { text: string })[] | null {
  const isFree = (x: number, y: number) => canvas.at(x, y) === 'free';
  const middle = Math.floor(path.length / 2);
  const nearestFirst = path
    .map((_, i) => i)
    .sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle));
  const text = ` ${label.join(' ')} `;
  const size = linesWidth([text]);
  // The label's cells, with `clear` more of the same straight line at each end.
  const runAt = (i: number, length: number, clear: number): Point[] | null => {
    const from = i - Math.floor(length / 2) - clear;
    const around = path.slice(Math.max(0, from), from + length + clear * 2);
    const isStraight =
      around.length === length + clear * 2 &&
      (around.every(p => p.y === around[0]!.y) || around.every(p => p.x === around[0]!.x));
    return isStraight ? around.slice(clear, -clear) : null;
  };
  const placeLevel = (clear: number) => {
    for (const i of nearestFirst) {
      const run = runAt(i, size, clear);
      if (run && run[0]!.y === run.at(-1)!.y && run.every(p => isFree(p.x, p.y))) {
        return [{ x: Math.min(run[0]!.x, run.at(-1)!.x), y: run[0]!.y, text }];
      }
    }
    return null;
  };
  // Clear of any bend if it can be, and up against one before giving up.
  const level = placeLevel(2);
  if (level) return level;
  for (const i of nearestFirst) {
    const run = runAt(i, label.length, 2)?.sort((a, b) => a.y - b.y);
    if (!run || path[i - 1]?.x !== path[i + 1]?.x) continue;
    const lines = label.map((line, row) => {
      const width = linesWidth([line]);
      const at = run[row]!;
      return { x: at.x - Math.floor(width / 2), y: at.y, text: line, width };
    });
    const fits = lines.every(({ x, y, width }) =>
      Array.from({ length: width + 2 }, (_, n) => x - 1 + n).every(cx => isFree(cx, y)),
    );
    if (fits) return lines;
  }
  return placeLevel(1);
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

const FORWARD_HEADS = { down: '▼', right: '►' };
const BACKWARD_HEADS = { down: '▲', right: '◄' };

function headGlyph(head: Head, arrow: string): string | null {
  if (head === 'none') return null;
  return head === 'arrow' ? arrow : head === 'cross' ? 'x' : 'o';
}

// Columns a box and everything under it take.
const acrossMemo = new WeakMap<TreeNode, number>();
function spreadAcross(node: TreeNode): number {
  let spread = acrossMemo.get(node);
  if (spread === undefined) {
    spread = Math.max(node.box.width, childrenAcross(node));
    acrossMemo.set(node, spread);
  }
  return spread;
}

function linkAcross(link: Link): number {
  return Math.max(spreadAcross(link.to), linesWidth(link.label));
}

function childrenAcross(node: TreeNode): number {
  return sum(node.links.map(linkAcross)) + treeGap(node) * Math.max(0, node.links.length - 1);
}

// Returns the column its box is entered at.
function drawDownwards(canvas: TextCanvas, node: TreeNode, left: number, top: number): number {
  const width = node.box.width;
  const height = node.box.height;
  const bottom = top + height - 1;
  const isFork = node.links.length > 1;
  // Siblings start level, whatever their labels take.
  const labelRows = Math.max(0, ...node.links.map(link => link.label.length));
  const bus = bottom + (isFork ? 1 : 0);
  const childTop = bus + (isFork ? 0 : 1) + labelRows + 2 + (node.roomy ? 1 : 0);
  let x = left + Math.floor((spreadAcross(node) - childrenAcross(node)) / 2);
  const slots: number[] = [];
  const entries = node.links.map(link => {
    const slot = linkAcross(link);
    slots.push(x);
    const entry = drawDownwards(
      canvas,
      link.to,
      x + Math.floor((slot - spreadAcross(link.to)) / 2),
      childTop,
    );
    x += slot + treeGap(node);
    return entry;
  });
  const center = isFork
    ? Math.floor((entries[0]! + entries.at(-1)!) / 2)
    : (entries[0] ?? left + Math.floor(spreadAcross(node) / 2));
  const boxLeft = Math.max(
    left,
    Math.min(center - Math.floor(width / 2), left + spreadAcross(node) - width),
  );
  node.box = { x: boxLeft, y: top, width, height };
  canvas.box(boxLeft, top, width, height, node.lines, node.style);
  if (isFork) {
    canvas.down(center, bottom, bus);
    canvas.across(bus, Math.min(center, entries[0]!), Math.max(center, entries.at(-1)!));
  }
  node.links.forEach((link, i) => {
    const entry = entries[i]!;
    canvas.down(entry, bus, childTop - 1, link.dashed);
    link.label.forEach((line, row) => {
      // Kept in its own slot: an entry is off centre above a lopsided subtree.
      const lineWidth = linesWidth([line]);
      const last = slots[i]! + linkAcross(link) - lineWidth;
      const at = Math.max(slots[i]!, Math.min(entry - Math.floor(lineWidth / 2), last));
      canvas.write(at, childTop - 1 - link.label.length + row, line, 'note');
    });
    const head = headGlyph(link.head, FORWARD_HEADS.down);
    if (head) canvas.write(entry, childTop - 1, head, 'line');
    const tail = link.bothEnds && headGlyph(link.head, BACKWARD_HEADS.down);
    if (tail) canvas.write(entry, bottom + 1, tail, 'line');
  });
  return center;
}

// Rows a box and everything right of it take.
const downMemo = new WeakMap<TreeNode, number>();
function spreadDown(node: TreeNode): number {
  let spread = downMemo.get(node);
  if (spread === undefined) {
    spread = Math.max(node.box.height, childrenDown(node));
    downMemo.set(node, spread);
  }
  return spread;
}

function childrenDown(node: TreeNode): number {
  const rows = sum(node.links.map(link => spreadDown(link.to)));
  return rows + stackGap(node) * Math.max(0, node.links.length - 1);
}

// Returns the row its box is entered at.
function drawRightwards(canvas: TextCanvas, node: TreeNode, left: number, top: number): number {
  const width = node.box.width;
  const height = node.box.height;
  const right = left + width - 1;
  const isFork = node.links.length > 1;
  const labels = node.links.map(link => link.label.join(' '));
  const labelWidth = linesWidth(labels);
  const bus = right + (isFork ? 2 : 0);
  // The line shows on both sides of a label: `── yes ─►`.
  const childLeft = bus + (labelWidth > 0 ? labelWidth + 7 : 4) + (node.roomy ? 2 : 0);
  let y = top + Math.floor((spreadDown(node) - childrenDown(node)) / 2);
  const entries = node.links.map(link => {
    const entry = drawRightwards(canvas, link.to, childLeft, y);
    y += spreadDown(link.to) + stackGap(node);
    return entry;
  });
  const center =
    entries.length > 0
      ? Math.floor((entries[0]! + entries.at(-1)!) / 2)
      : top + Math.floor(spreadDown(node) / 2);
  const boxTop = Math.max(
    top,
    Math.min(center - Math.floor(height / 2), top + spreadDown(node) - height),
  );
  node.box = { x: left, y: boxTop, width, height };
  canvas.box(left, boxTop, width, height, node.lines, node.style);
  if (isFork) {
    canvas.across(center, right, bus);
    canvas.down(bus, Math.min(center, entries[0]!), Math.max(center, entries.at(-1)!));
  }
  node.links.forEach((link, i) => {
    const entry = entries[i]!;
    canvas.across(entry, bus, childLeft - 1, link.dashed);
    if (labels[i]) canvas.write(bus + 3, entry, ` ${labels[i]} `, 'note');
    const head = headGlyph(link.head, FORWARD_HEADS.right);
    if (head) canvas.write(childLeft - 1, entry, head, 'line');
    const tail = link.bothEnds && headGlyph(link.head, BACKWARD_HEADS.right);
    if (tail) canvas.write(right + 1, entry, tail, 'line');
  });
  return center;
}
