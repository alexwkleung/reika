import stringWidth from 'string-width';

// A segment is one run of text carrying one look. `underline` is the only attribute a segment
// carries beyond its hue — the link underline, which promises a click and so is set only where the
// terminal can deliver one (see `prChip` in Status.tsx).
export type Segment = { text: string; color: string; underline?: boolean };

// A chip is the unit the status line wraps at — a name and its value, never split across lines.
// `group` names the chips that belong together (the model and its rate, the context gauge and its
// cache share): a wrap falls between groups when it can.
export type Chip = Segment[] & { group?: string };

// A chip in this group belongs to no other (the bar's key hint): it goes at the end of whichever
// line has room, shortest first, rather than costing a line of its own.
export const FLOATING_GROUP = 'floating';

// Not enumerable, so a grouped chip still compares and prints as its plain segments.
export function inGroup(group: string, chip: Segment[]): Chip {
  return Object.defineProperty(chip, 'group', { value: group, enumerable: false });
}

// Between two chips on one line. Exported so the row count and the drawn rows pay for it the same.
export const SEP = ' · ';

export function chipWidth(chip: Chip): number {
  return chip.reduce((n, seg) => n + stringWidth(seg.text), 0);
}

// The fewest lines the chips fit on, and where they break. With groups, the break goes between
// groups, at the split whose longest line is shortest: a first-fit filled the first row and left a
// stub of one or two chips on the second, and moved that stub chip by chip as the numbers grew.
// Without groups, or when no split between groups fits in as few lines, it is the first-fit.
export function packChips(chips: Chip[], width: number): Chip[][] {
  const lines = firstFit(chips, width);
  if (lines.length < 2) return lines;
  const floating = chips.filter(c => c.group === FLOATING_GROUP);
  if (floating.length > 0) {
    const placed = withFloating(
      packChips(
        chips.filter(c => !floating.includes(c)),
        width,
      ),
      floating,
      width,
    );
    if (placed && placed.length <= lines.length) return placed;
  }
  return balancedByGroup(chips, width, lines.length) ?? lines;
}

// Where each floating chip sat on the last frame, in the order the lines hold them, as an index into
// the lines with the floating chips taken out — the lines the fit below is worked on.
function floatingAt(lines: Chip[][]): number[] {
  const at: number[] = [];
  let others = 0;
  for (const line of lines) {
    for (const chip of line) if (chip.group === FLOATING_GROUP) at.push(others);
    if (line.some(chip => chip.group !== FLOATING_GROUP)) others++;
  }
  return at;
}

// `at[i]`, when given, is the line the frame before put the i-th floating chip on: it stays there
// as long as it still fits, and only then falls back to the line with the most room for it. The
// shortest line is not a stable address — the numbers beside it gain and lose a column every frame,
// so the hint hopped between the first and second lines the whole turn (#1316). A line that runs
// out of room (the rate chip arriving beside the model) is the only thing that moves it, and from
// there it holds the line it moved to.
//
// `keepOwn` keeps a chip that had a line to itself on one (an index past the last line): the row a
// hold is paying for is part of the shape being held, and seating the chip back onto a line that is
// merely not full leaves the shape a fresh fit would have drawn, so the frame after re-measures to
// that fit and moves the chip again. A fresh fit keeps nothing: an own line is a row the bar is
// paying for, and only a hold has to go on paying it.
function withFloating(
  lines: Chip[][],
  floating: Chip[],
  width: number,
  at: number[] = [],
  keepOwn = false,
): Chip[][] | null {
  const out = lines.map(line => [...line]);
  for (let i = 0; i < floating.length; i++) {
    const chip = floating[i]!;
    const fits = (line: Chip[] | undefined): line is Chip[] =>
      line !== undefined && lineWidth(line) + SEP.length + chipWidth(chip) <= width;
    const was = at[i];
    if (keepOwn && was !== undefined && was >= out.length) {
      out.push([chip]);
      continue;
    }
    const own = out[was ?? -1];
    const room = fits(own)
      ? own
      : out.filter(line => fits(line)).sort((a, b) => lineWidth(a) - lineWidth(b))[0];
    if (!room) return null;
    room.push(chip);
  }
  return out;
}

function lineWidth(chips: Chip[]): number {
  return chips.reduce((n, chip) => n + chipWidth(chip), 0) + SEP.length * (chips.length - 1);
}

function balancedByGroup(chips: Chip[], width: number, rows: number): Chip[][] | null {
  const groups: Chip[][] = [];
  for (const chip of chips) {
    const last = groups[groups.length - 1];
    if (last && chip.group !== undefined && last[0]!.group === chip.group) last.push(chip);
    else groups.push([chip]);
  }
  if (groups.length < rows || chips.every(c => c.group === undefined)) return null;
  let best: Chip[][] | null = null;
  let bestLongest = Infinity;
  // Few groups and a handful of rows: every split is cheap to try.
  const place = (start: number, left: number, acc: Chip[][]): void => {
    for (let end = start + 1; end <= groups.length - left + 1; end++) {
      const line = groups.slice(start, end).flat();
      const w = lineWidth(line);
      if (w > width) return;
      if (left > 1) {
        place(end, left - 1, [...acc, line]);
        continue;
      }
      if (end !== groups.length) continue;
      const longest = Math.max(w, ...acc.map(lineWidth));
      if (longest < bestLongest) {
        bestLongest = longest;
        best = [...acc, line];
      }
    }
  };
  place(0, rows, []);
  return best;
}

// Greedy first-fit: chips go on the current line while they fit (separator included), and the
// first one that doesn't starts the next. Chips never split, and the separator never leads or
// trails a line — a continuation row starts on its chip, like a wrapped list. A chip wider than
// the whole width still gets a line of its own; the overflow is Ink's to wrap.
function firstFit(chips: Chip[], width: number): Chip[][] {
  const lines: Chip[][] = [];
  let line: Chip[] = [];
  let used = 0;
  for (const chip of chips) {
    const w = chipWidth(chip);
    const need = line.length === 0 ? w : used + SEP.length + w;
    if (line.length > 0 && need > width) {
      lines.push(line);
      line = [chip];
      used = w;
    } else {
      line.push(chip);
      used = need;
    }
  }
  if (line.length > 0) lines.push(line);
  return lines;
}

export type StatusPack = {
  // The lines to draw, and the display rows they take: a chip wider than the whole pane is one line
  // here and several rows on screen, which is what `rows` pays for and what App budgets the frame
  // with.
  lines: Chip[][];
  rows: number;
  // When a fresh fit last needed this many rows, and whether the last row is only here on the
  // dwell in `packStatus`, which counts from it.
  neededAt: number;
  dwelling?: boolean;
};

// Display rows `lines` take at `width`: one per line, except a chip the pane can't hold whole,
// which Ink hard-wraps onto as many rows as it needs.
function countRows(lines: Chip[][], width: number): number {
  const cols = Math.max(1, width);
  return lines.reduce((n, line) => {
    const w = line.reduce((sum, chip) => sum + chipWidth(chip), 0) + SEP.length * (line.length - 1);
    return n + Math.max(1, Math.ceil(w / cols));
  }, 0);
}

// How long the bar keeps a row nothing needs any more, when the frame before cannot be re-drawn.
// Longer than any chip's come-and-go (a cache chip absent for one round, a shed clearing the gauge),
// so a row that would be back within seconds never leaves.
export const ROW_DWELL_MS = 10_000;

// A fresh fit with the floating chips put back where the frame before had them, when they still
// fit there. The chip list can change shape for a round or two (the cache chip on a round that
// reports no count), which loses the held breaks and refits the bar — but the hint has no reason to
// hop to the other line for it (#1316), so its line is kept across that refit too.
function restick(
  lines: Chip[][],
  chips: Chip[],
  width: number,
  prev?: StatusPack | null,
): Chip[][] {
  if (!prev) return lines;
  const floating = chips.filter(c => c.group === FLOATING_GROUP);
  if (floating.length === 0) return lines;
  const base = lines
    .map(line => line.filter(c => c.group !== FLOATING_GROUP))
    .filter(line => line.length > 0);
  return withFloating(base, floating, width, floatingAt(prev.lines)) ?? lines;
}

// `lines` with one more break: the last line holding two chips gives up its last one. The tail of
// the bar is the cheapest place to break — everything before it stays where the fit put it.
function spreadByOneLine(lines: Chip[][]): Chip[][] | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.length < 2) continue;
    return [...lines.slice(0, i), line.slice(0, -1), line.slice(-1), ...lines.slice(i + 1)];
  }
  return null;
}

// This frame's chips packed with the previous frame's BREAKS kept, which is all that survives: the
// chips' text changes every tick and only their order is fixed. A line the bar has outgrown pushes
// its overflow onto the next line, and everything after it is fitted fresh: keeping the old break
// after the pushed chip left it alone on a line of its own (`thinking · 10s` outgrowing line one
// at 82 columns), with room to spare beside it for the whole turn. Null when the chip list changed shape under the breaks (a mode switch, the
// PR chip appearing, a shed adding its count), where a break from the old bar means nothing.
//
// A floating chip is set aside and placed again afterwards: it sits at the end of whichever line had
// room, out of chip order, so a break counted past it would land one chip early.
function heldBreaks(chips: Chip[], width: number, prev: StatusPack): Chip[][] | null {
  const isFloating = (chip: Chip): boolean => chip.group === FLOATING_GROUP;
  const floating = chips.filter(isFloating);
  if (floating.length === 0) return heldInOrder(chips, width, prev.lines);
  const prevLines = prev.lines.map(line => line.filter(c => !isFloating(c))).filter(l => l.length);
  const held = heldInOrder(
    chips.filter(c => !isFloating(c)),
    width,
    prevLines,
  );
  return held && withFloating(held, floating, width, floatingAt(prev.lines), true);
}

function heldInOrder(chips: Chip[], width: number, prevLines: Chip[][]): Chip[][] | null {
  const count = prevLines.reduce((n, line) => n + line.length, 0);
  if (count !== chips.length) return null;
  const starts = new Set<number>();
  let at = 0;
  for (const line of prevLines) {
    starts.add(at);
    at += line.length;
  }
  const lines: Chip[][] = [];
  let line: Chip[] = [];
  let used = 0;
  let overflowed = false;
  chips.forEach((chip, i) => {
    const w = chipWidth(chip);
    const need = line.length === 0 ? w : used + SEP.length + w;
    const held = starts.has(i) && !overflowed;
    if (line.length > 0 && (held || need > width)) {
      if (!held) overflowed = true;
      lines.push(line);
      line = [chip];
      used = w;
    } else {
      line.push(chip);
      used = need;
    }
  });
  if (line.length > 0) lines.push(line);
  return lines;
}

// The status bar's packing (#948).
//
// `packChips` is a pure re-fit, and the bar is re-fitted on every render — which on a narrow pane
// means one re-fit a tick for the whole of a turn, because the chips' text is volatile: a round's
// timer runs `0s` → `1m 09s` and resets at the next one, and the token counts gain a character as
// they cross a digit. Every gain and loss of a column can be enough to move the bar's last row, and
// a row that comes and goes moves the live region and the input box with it — the flicker at the
// bottom of the screen (#948).
//
// So the bar keeps the row it already has: when a fresh fit comes out SHORTER than the frame before,
// the breaks of that frame are kept instead, as long as they can still be drawn. Nothing else is
// carried between frames — no latched width, no chip identities — because the breaks re-measure
// themselves against this frame's chips and hold only while the bar could actually have drawn them.
//
// The key hint is the one chip placed out of order, and its line is held the same way (#1316): it
// stays on the line the frame before put it on until that line has no room, then goes to the line
// with the most room. Placing it by the shortest line each frame moved it between the first two rows
// while a turn waited for its first rate chip, since the numbers beside it were a column apart.
//
// The hold is bounded, so the bar can never drift away from the pane it is drawn on:
//
// - One row, at most. When the bar shrinks far enough that keeping its shape would cost two rows
//   more than a fresh fit, the shape is given up rather than held: an extra row is worth a re-fit,
//   a permanently ragged bar is not.
// - It is not a ratchet. The hold is the previous frame's shape, not a separate preference, so it
//   ends the moment the bar outgrows one of those lines — which growing chips do within a few ticks
//   — and the next frame is fitted fresh.
// - A resize that makes the bar fit into fewer rows gives the held shape up by the same rule.
//
// Breaks cannot be held across a chip that comes or goes (the cache chip on a round that reports no
// count, the gauge after a shed) or a line the bar outgrew, and there the fresh fit used to drop
// the row at once — a row gained and lost a second apart. So a row is also held by COUNT: when the
// fresh fit is one row short of the frame before, it is spread back onto that many rows until the
// row has gone unneeded for `ROW_DWELL_MS`. The clock restarts whenever a fresh fit needs the row,
// so a chip toggling faster than the dwell never moves the bar; one that is gone for good costs the
// row for ten seconds.
export function packStatus(
  chips: Chip[],
  width: number,
  prev?: StatusPack | null,
  now: number = Date.now(),
): StatusPack {
  const fresh = restick(packChips(chips, width), chips, width, prev);
  const freshRows = countRows(fresh, width);
  if (!prev) return { lines: fresh, rows: freshRows, neededAt: now };
  const held = heldBreaks(chips, width, prev);
  const heldRows = held ? countRows(held, width) : 0;
  // The old breaks cost nothing here, and a fresh fit would move chips between lines for no row
  // saved: a chip that hops up when its neighbour shrinks hops back when it grows. Only where
  // they cost no row the bar still had: a held shape re-measured to FEWER rows than the frame
  // before would give back the row the dwell below is holding, one tick after it was spread —
  // the chip count changing under a dwelled bar loses the old breaks (so `held` is this frame's
  // fit, not the frame before's shape) and the row went back a second later.
  if (held && heldRows === freshRows && heldRows >= prev.rows) {
    return { lines: held, rows: heldRows, neededAt: now };
  }
  if (freshRows >= prev.rows) return { lines: fresh, rows: freshRows, neededAt: now };
  const dwell = freshRows === prev.rows - 1 && now - prev.neededAt < ROW_DWELL_MS;
  // A shape the bar fitted itself is held for as long as it can be drawn; one that is only a
  // spread is held for what is left of its dwell.
  if (held && heldRows === freshRows + 1 && heldRows <= prev.rows && (!prev.dwelling || dwell)) {
    return { lines: held, rows: heldRows, neededAt: prev.neededAt, dwelling: prev.dwelling };
  }
  const spread = dwell ? spreadByOneLine(fresh) : null;
  if (spread) {
    return {
      lines: spread,
      rows: countRows(spread, width),
      neededAt: prev.neededAt,
      dwelling: true,
    };
  }
  return { lines: fresh, rows: freshRows, neededAt: now };
}
