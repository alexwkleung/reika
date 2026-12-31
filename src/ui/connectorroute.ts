import type { TextCanvas } from './textcanvas.js';

// Finds a way for a connector between two boxes already on the canvas, around everything drawn so
// far. It may cross a line squarely (`┼`) but never join or run along one: a shared stretch would
// read as a link between the wrong boxes.

export type Rect = { x: number; y: number; width: number; height: number };
export type Point = { x: number; y: number };

const STEPS = [
  { x: 0, y: -1 },
  { x: 1, y: 0 },
  { x: 0, y: 1 },
  { x: -1, y: 0 },
];
// A row is about twice as tall as a column is wide.
const COLUMN_COST = 2;
const ROW_COST = 4;
const BEND_COST = 8;
const CROSSING_COST = 10;
const BESIDE_COST = 3;

// Cells times directions one search may look at, so a huge diagram shows its source instead of
// stalling the frame.
const MAX_STATES = 80_000;

// The cells from the border of `from` to the border of `to`, both included, or null. The last cell
// before `to` is entered straight, since the arrowhead that goes there would hide a bend.
export function routeConnector(
  canvas: TextCanvas,
  from: Rect,
  to: Rect,
  area: Rect,
): Point[] | null {
  const cells = area.width * area.height;
  if (cells * 4 > MAX_STATES) return null;
  const indexOf = (p: Point) => (p.y - area.y) * area.width + (p.x - area.x);
  const pointOf = (cell: number): Point => ({
    x: (cell % area.width) + area.x,
    y: Math.floor(cell / area.width) + area.y,
  });
  const contains = (p: Point) =>
    p.x >= area.x && p.x < area.x + area.width && p.y >= area.y && p.y < area.y + area.height;

  // Read once: each cell is asked about up to twenty times below. Outside the area counts as free.
  const kinds = Array.from({ length: cells }, (_, cell) => {
    const { x, y } = pointOf(cell);
    return canvas.at(x, y);
  });
  const kindAt = (p: Point) => (contains(p) ? kinds[indexOf(p)]! : 'free');

  const goals = new Map<number, { border: Point; cost: number }>();
  for (const { border, outside, side, cost } of exitsOf(canvas, to)) {
    // Entered against the way out of that side.
    if (contains(outside)) goals.set(indexOf(outside) * 4 + ((side + 2) % 4), { border, cost });
  }

  const best = new Float64Array(cells * 4).fill(Infinity);
  const cameFrom = new Int32Array(cells * 4).fill(-1);
  const starts = new Map<number, Point>();
  // One list of states per cost: every step costs a small whole number.
  const queue: number[][] = [];
  const reach = (state: number, cost: number, previous: number): boolean => {
    if (cost >= best[state]!) return false;
    best[state] = cost;
    cameFrom[state] = previous;
    (queue[cost] ??= []).push(state);
    return true;
  };
  for (const { border, outside, side, cost } of exitsOf(canvas, from)) {
    if (!contains(outside)) continue;
    const state = indexOf(outside) * 4 + side;
    if (reach(state, cost, -1)) starts.set(state, border);
  }

  let end: { state: number; cost: number; border: Point } | null = null;
  for (let cost = 0; cost < queue.length && (!end || cost < end.cost); cost++) {
    for (const state of queue[cost] ?? []) {
      if (best[state] !== cost) continue;
      const goal = goals.get(state);
      // A start cell is also an end cell only between boxes that touch.
      if (goal && cameFrom[state] !== -1 && (!end || cost + goal.cost < end.cost)) {
        end = { state, cost: cost + goal.cost, border: goal.border };
      }
      const at = pointOf(state >> 2);
      const heading = state & 3;
      const isCrossing = kindAt(at) !== 'free';
      for (let turn = 0; turn < 4; turn++) {
        if (turn === (heading + 2) % 4 || (isCrossing && turn !== heading)) continue;
        const next = { x: at.x + STEPS[turn]!.x, y: at.y + STEPS[turn]!.y };
        if (!contains(next)) continue;
        const kind = kindAt(next);
        const isVertical = turn % 2 === 0;
        if (kind === 'taken' || kind === (isVertical ? 'down' : 'across')) continue;
        const isBeside = STEPS.some(s => kindAt({ x: next.x + s.x, y: next.y + s.y }) === 'taken');
        reach(
          indexOf(next) * 4 + turn,
          cost +
            (isVertical ? ROW_COST : COLUMN_COST) +
            (turn === heading ? 0 : BEND_COST) +
            (kind === 'free' ? 0 : CROSSING_COST) +
            (isBeside ? BESIDE_COST : 0),
          state,
        );
      }
    }
  }
  if (!end) return null;
  const path = [end.border];
  let state = end.state;
  while (state !== -1) {
    path.push(pointOf(state >> 2));
    if (cameFrom[state] === -1) path.push(starts.get(state)!);
    state = cameFrom[state]!;
  }
  return path.reverse();
}

// Where a connector can leave a box: each border cell that has none yet, dearer off centre.
function exitsOf(canvas: TextCanvas, box: Rect) {
  const exits: { border: Point; outside: Point; side: number; cost: number }[] = [];
  const add = (border: Point, side: number, cost: number) => {
    const outside = { x: border.x + STEPS[side]!.x, y: border.y + STEPS[side]!.y };
    if (canvas.at(outside.x, outside.y) === 'free' && !canvas.isJoined(border.x, border.y)) {
      exits.push({ border, outside, side, cost });
    }
  };
  const right = box.x + box.width - 1;
  const bottom = box.y + box.height - 1;
  for (let x = box.x + 1; x < right; x++) {
    const cost = 4 * Math.abs(x - box.x - Math.floor(box.width / 2));
    add({ x, y: box.y }, 0, cost);
    add({ x, y: bottom }, 2, cost);
  }
  for (let y = box.y + 1; y < bottom; y++) {
    const cost = 4 * Math.abs(y - box.y - Math.floor(box.height / 2));
    add({ x: right, y }, 1, cost);
    add({ x: box.x, y }, 3, cost);
  }
  return exits;
}
