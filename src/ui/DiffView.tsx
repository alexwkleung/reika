import { Box, Text } from 'ink';
import { useMemo } from 'react';
import stringWidth from 'string-width';
import chalk from 'chalk';
import { theme, themeChalk } from './theme.js';
import { highlightLines } from './highlight.js';
import { drawnWidth, sanitizeTerminalText } from './termtext.js';
import { sliceStyled, wrapLines, wrapStyledRows } from './layout.js';
import stripAnsi from 'strip-ansi';
import { assignLineNumbers, parseDiffBlocks, type RenderRow } from '../display/diffrows.js';
import { detectLanguage, intraLineParts } from '../display/intraline.js';
import { highlightDiffRows } from '../display/coderuns.js';

export { assignLineNumbers, intraLineParts, parseDiffBlocks };

export function DiffView({
  diff,
  path,
  maxWidth,
  startLine,
  oldStartLine,
  maxRows,
  hiddenNote = n => `… ${n} more lines`,
}: {
  diff: string;
  path: string;
  // Available cols for diff rendering. Used to pad changed-line backgrounds to
  // full width without overflowing. Caller knows its own container offset.
  maxWidth: number;
  // 1-based file line number of the first line in the diff. When provided, a
  // line-number gutter is rendered (old number for removed lines, new number for
  // added/context). Omit to render without a gutter.
  startLine?: number;
  // Where the same first line sits in the OLD file, when the two drifted apart — the second hunk
  // of a multi-hunk diff, after an earlier hunk added or removed lines. Defaults to `startLine`,
  // which is exact for an edit's single block.
  oldStartLine?: number;
  // Display-row ceiling, footer included. Only the live region needs one: a frame at the
  // viewport's height makes Ink repaint the whole terminal (#447). Omit for no bound.
  maxRows?: number;
  hiddenNote?: (hiddenLines: number) => string;
}) {
  const lang = detectLanguage(path);
  // Parsing, numbering and the row fit are held with the paint below, for the same reason: the
  // approval dialog repaints on every keystroke in the decline field and on each of the hold-ease
  // frames (32ms), and a 400-row hunk measured ~0.75ms of re-parsing and re-fitting per repaint.
  // `fitRowsToHeight` wraps every row, which the wrap cache absorbs, but the parse and the
  // numbering are pure allocation over the whole diff.
  const { rows, fit, gutterWidth, contentWidth } = useMemo(() => {
    const blocks = parseDiffBlocks(sanitizeDiffLines(diff));
    const numbered = assignLineNumbers(blocks, startLine, oldStartLine);
    // Width of the number column, sized to the largest line number in view.
    const gutterWidth = startLine === undefined ? 0 : String(numbered.maxLineNo).length;
    // Gutter eats columns the content background must not pad over: digits + one space.
    const contentWidth =
      startLine === undefined ? maxWidth : Math.max(0, maxWidth - gutterWidth - 1);
    const fit =
      maxRows === undefined
        ? { lines: numbered.lines, hidden: 0 }
        : fitRowsToHeight(numbered.lines, maxRows, contentWidth);
    return { rows: numbered, fit, gutterWidth, contentWidth };
  }, [diff, startLine, oldStartLine, maxWidth, maxRows]);
  const showGutter = startLine !== undefined;
  // Highlighted per version of the file rather than per row (#642), over every row of the hunk
  // even when only the leading ones are drawn: a row's reading must not depend on how many rows
  // the frame had room for. Fitting measures the plain text, which the paint does not change.
  // Held for the mount: the approval dialog repaints on every keystroke and hold-ease frame, and a
  // hunk past the highlight cache's size would otherwise be tokenized again on each one.
  const level = chalk.level;
  const painted = useMemo(
    () => highlightDiffRows(rows.lines, lines => highlightLines(lines, lang)),
    // `rows` is held above, so its identity is the diff and the numbering. `level` is read
    // indirectly: `highlightLines` paints through chalk, so the same hunk is a different string on
    // a 16-colour terminal than on a truecolor one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, lang, level],
  );

  return (
    <>
      {fit.lines.map((row, i) => {
        const gutter = showGutter ? String(row.lineNo).padStart(gutterWidth) : '';
        if (row.kind === 'context') {
          return (
            <ContextLine key={i} highlighted={painted[i]} gutter={gutter} maxWidth={contentWidth} />
          );
        }
        if (row.kind === 'paired') {
          return (
            <PairedLine
              key={i}
              line={row.text}
              highlighted={painted[i]}
              other={row.other}
              side={row.side}
              maxWidth={contentWidth}
              gutter={gutter}
            />
          );
        }
        return (
          <PlainChangeLine
            key={i}
            highlighted={painted[i]}
            side={row.side}
            maxWidth={contentWidth}
            gutter={gutter}
          />
        );
      })}
      {fit.hidden > 0 ? <Text color={theme.muted}>{hiddenNote(fit.hidden)}</Text> : null}
    </>
  );
}

// Keep the leading rows that fit in `maxRows` display rows, one row reserved for the footer when
// anything is cut. Counted with the wrap WrappedRow applies, so a long line costs what it draws.
// Exported for unit tests.
export function fitRowsToHeight(
  lines: RenderRow[],
  maxRows: number,
  contentWidth: number,
): { lines: RenderRow[]; hidden: number } {
  const wrapWidth = Math.max(1, contentWidth - CONTINUATION.length);
  const heights = lines.map(row => wrapLines(row.text, wrapWidth).split('\n').length);
  const total = heights.reduce((a, b) => a + b, 0);
  if (total <= maxRows) return { lines, hidden: 0 };
  // As in the command preview: the footer costs a row, and the rows kept must stay inside
  // `maxRows` — a one-row budget draws the footer alone.
  const budget = Math.max(0, maxRows - 1);
  let used = 0;
  let kept = 0;
  while (kept < lines.length && used + heights[kept] <= budget) used += heights[kept++];
  return { lines: lines.slice(0, kept), hidden: lines.length - kept };
}

// File content reaches Ink here, and a tab in it is measured as zero columns while the terminal
// draws it eight wide (issue #154). Every changed line is painted with a background padded to
// `maxWidth`, so in a tab-indented file (Go, a Makefile) the block ran seven-plus columns past
// where every other row ended — ragged at best, and off the right edge for the terminal to wrap
// into a stray colored stub at worst. Flatten the tabs before anything measures the line.
//
// Sanitize each line's CONTENT, never its `+ `/`- `/`  ` marker: that prefix is this view's own
// framing, not file content. Running the whole composed line through let the sanitizer's
// trailing-blank trim — free on program output, where a run of spaces is invisible — eat the space
// off an otherwise empty `+ ` line. The marker stopped matching, the row parsed as CONTEXT, and a
// blank added line rendered two columns in and untinted in the middle of a green block (#165).
// Keeping the prefix out of it also puts tab stops where an editor puts them, measured from the
// start of the line rather than two columns into our own gutter.
// Exported for unit tests.
export function sanitizeDiffLines(diff: string): string[] {
  return diff.split('\n').map(line => {
    const marker = line.slice(0, 2);
    return marker === '+ ' || marker === '- ' || marker === '  '
      ? marker + sanitizeTerminalText(line.slice(2))
      : sanitizeTerminalText(line);
  });
}

// Muted dim color for the line-number gutter so it recedes behind the code. On a changed row the
// gutter takes the row's tint too: the number and the line it numbers are one unit, and a tinted
// block starting two columns in from where the numbers sit read as a block with a notch cut out
// of its left edge (#331). Continuation rows blank the number but keep the tint, so a wrapped
// line stays one solid block.
function Gutter({ gutter, bg, side }: { gutter: string; bg?: string; side?: Side }) {
  if (!gutter) return null;
  return (
    <Text color={side ? markerFg(side) : theme.muted} backgroundColor={bg}>
      {`${gutter} `}
    </Text>
  );
}

type Side = 'removed' | 'added';

// The digits and the `+`/`-` marker on a changed row echo the header's `+n -n` in the row's own
// hue. Fixed hex, not the ANSI `green`/`red` the header uses: the row is already tinted in that
// hue, and a terminal palette's red on REMOVED_BG lands anywhere from 3.7:1 down to 2.1:1 (iTerm's
// default) — the digits sank into the block. This pair sits at a matched ~4.9:1 on its tint,
// above the ~3.8:1 the previous neutral gray managed on green, and below the code's default
// foreground so the numbers still recede behind the line rather than competing with it.
const MARKER_FG: Record<Side, string> = { added: '#6fdc8c', removed: '#f28b8b' };
// A 16-color terminal downsamples both tints to black and the markers to cyan and white, so the
// two sides read the same. There the row keeps no tint and the side is carried by the marker's
// color and the changed word's background, the shape of `git diff` at 16 colors.
const ANSI16_MARKER_FG: Record<Side, string> = { added: 'green', removed: 'red' };
const markerFg = (side: Side) => (chalk.level === 1 ? ANSI16_MARKER_FG : MARKER_FG)[side];
// A summary's `(+3 -1)` reads in the same pair, so the counts match the rows they count.
export const diffStatFg = markerFg;
const rowBg = (side: Side) => (chalk.level === 1 ? undefined : ROW_BG[side]);
// Continuation rows sit under the code, past where the `+`/`-` prefix ended, so a wrapped line
// reads as one line and the prefix column stays scannable.
const CONTINUATION = '  ';

// One source line, laid out as however many terminal rows it needs.
//
// A diff row is a Box in ROW direction (gutter + content), and Ink lays those out at their
// children's intrinsic width — it never wraps them. Nearly a fifth of the lines in this repo are
// wider than the diff area at 80 columns, and each one used to run off the edge for the TERMINAL
// to break, at column 0, with the background still painting: a ragged colored stub under an
// otherwise aligned block, a broken border when the diff is inside the approval box, and a line
// Ink counts as one row while the screen spends two (the undercount the live-frame budget can't
// afford). So wrap here, where the widths are known.
//
// wrap-ansi does the breaking because the content is already syntax-highlighted, and
// `wrapStyledRows` re-opens every active style on each row — wrap-ansi alone re-opens only the
// innermost, which dropped a wrapped comment's gray (#852). `hard` breaks tokens with no space in
// them — a long path or a base64 blob — which is the common case in code.
function WrappedRow({
  content,
  prefix,
  gutter,
  maxWidth,
  side,
}: {
  content: string;
  prefix: string;
  gutter: string;
  maxWidth: number;
  // Omitted for context lines: only `+`/`-` rows are tinted, and an untinted row needs no padding.
  side?: Side;
}) {
  const bg = side ? rowBg(side) : undefined;
  const rows = wrapStyledRows(content, maxWidth - prefix.length);
  // Columns the gutter holds: its digits plus the space between it and the code.
  const gutterCells = gutter ? gutter.length + 1 : 0;
  return (
    <>
      {rows.map((row, i) => {
        const lead = i === 0 ? prefix : CONTINUATION;
        const pad = bg ? padToWidth(lead + row, maxWidth) : '';
        return (
          // The box is given the INK width the row measures — its drawn columns plus what the pad
          // added for glyphs the terminal draws in one cell and string-width spends two on (`✔`,
          // `⚠`, `⏺`; `drawnWidth`, termtext.ts). Ink lays a row out by measurement and re-wraps
          // whatever runs past the width it was handed, which put that slack on a row of its own
          // under the block (#439), so the budget has to cover it. Nothing is DRAWN in the extra
          // columns: the row's drawn width is still exactly `maxWidth` + the gutter.
          <Box key={i} width={gutterCells + stringWidth(lead + row) + pad.length}>
            {/* Blanked, not dropped: the gutter still has to hold its columns or the
                continuation slides left and the code column stops lining up. */}
            <Gutter gutter={i === 0 ? gutter : ' '.repeat(gutter.length)} bg={bg} side={side} />
            <Text backgroundColor={bg}>
              {side && i === 0 ? themeChalk(markerFg(side))(lead) : lead}
              {row}
              {pad}
            </Text>
          </Box>
        );
      })}
    </>
  );
}

// Context lines carry the same syntax highlighting as changed lines so the diff
// reads like an editor view — only the `+`/`-` lines get a tinted background.
function ContextLine({
  highlighted,
  gutter,
  maxWidth,
}: {
  highlighted: string;
  gutter: string;
  maxWidth: number;
}) {
  return (
    <WrappedRow content={highlighted} prefix={CONTINUATION} gutter={gutter} maxWidth={maxWidth} />
  );
}

// Dark backgrounds — readable on dark terminals (the syntax palette over a red/green tint).
// Saturation is where these read as red and green rather than as a dull tint (#331); luminance is
// what the pastel foreground needs, so it is held where the previous values had it. The floor is
// the GRAY comment color on the green line, at ~2.2:1 — it recedes, but it stays readable; the
// green string and rose variable colors that sit on the same-hue tints stay above 3:1. GitHub's
// dark-theme tints composite duller than the values these replaced, so they were not the reference.
const REMOVED_BG = '#6b1a22';
const ADDED_BG = '#0f5a2c';
const ROW_BG: Record<Side, string> = { added: ADDED_BG, removed: REMOVED_BG };
// Brighter variants for the intra-line word-level highlight, so changed words stand out from the
// line's base background. The changed word is painted in one fixed foreground, not in syntax
// colors, so only that one contrast binds here.
const REMOVED_HIGHLIGHT_BG = '#a3303a';
const ADDED_HIGHLIGHT_BG = '#1f8a48';
// The changed word's foreground. Not bold, and not the terminal's default: the brighter tint
// already marks the span, and bold on top of it read as glare; the default fg is whatever the
// terminal theme picked, which on a pure-white theme is that same glare. Half a step below white
// — 3.6:1 on the green highlight, 5.6:1 on the red — so the word still reads as the brightest
// thing on the row without shouting.
const HIGHLIGHT_FG = '#e8e8e8';

function PlainChangeLine({
  highlighted,
  side,
  maxWidth,
  gutter,
}: {
  highlighted: string;
  side: 'removed' | 'added';
  maxWidth: number;
  gutter: string;
}) {
  const prefix = side === 'added' ? '+ ' : '- ';
  return (
    <WrappedRow
      content={highlighted}
      prefix={prefix}
      gutter={gutter}
      maxWidth={maxWidth}
      side={side}
    />
  );
}

// Pad with trailing spaces so the line bg spans the full available width even
// for short or empty lines. Returns no padding if content already exceeds width.
//
// Measured in COLUMNS, not characters: a CJK glyph or an emoji in a changed line is two columns
// wide, so counting characters overshot the padding and pushed the background past the edge — the
// same misalignment tabs used to cause, from the other direction.
//
// And measured as the TERMINAL draws them, not as string-width reports them (`drawnWidth`), which
// is the same direction again: `✔`, `⚠`, `⏺` and the rest of the text-presentation pictographs
// spend two columns to Ink and one on the screen, so padding by the measurement left the tint a
// column short per glyph — the block's right edge stepped in on exactly the rows carrying a check
// mark. A row that draws its full width then MEASURES wider than it draws, which is why WrappedRow
// hands the row box that ink width as slack (#439).
function padToWidth(text: string, maxWidth: number): string {
  const visible = drawnWidth(text);
  return visible < maxWidth ? ' '.repeat(maxWidth - visible) : '';
}

// A line that has a counterpart on the other side — render with intra-line
// word-level diff highlighting via jsdiff, IF the lines are similar enough.
function PairedLine({
  line,
  highlighted,
  other,
  side,
  maxWidth,
  gutter,
}: {
  line: string;
  // The row as its version's run painted it: the unchanged parts are cut out of it.
  highlighted: string;
  other: string;
  side: 'removed' | 'added';
  maxWidth: number;
  gutter: string;
}) {
  const oldText = side === 'removed' ? line : other;
  const newText = side === 'removed' ? other : line;
  const parts = intraLineParts(oldText, newText);

  if (parts === null) {
    return (
      <PlainChangeLine highlighted={highlighted} side={side} maxWidth={maxWidth} gutter={gutter} />
    );
  }

  const highlightBg = side === 'added' ? ADDED_HIGHLIGHT_BG : REMOVED_HIGHLIGHT_BG;
  const prefix = side === 'added' ? '+ ' : '- ';

  // Painted into one string rather than nested <Text> elements: wrapping needs a single run of
  // text to break, and chalk re-opens the outer style after each nested close, so the line's base
  // background survives every highlighted span the same way Ink's own nesting would.
  //
  // The line is highlighted whole and the unchanged parts cut out of it: highlighted alone, a part
  // from the middle of a comment has no `//` and came out in the default color (#852). Cut with
  // the styles active at each cut re-opened (`sliceStyled`), so a part keeps its own token's paint
  // and the nesting around it, never the colour of whatever token came before it.
  const sliceable = stripAnsi(highlighted) === line;
  let offset = 0;
  const painted = parts
    .map(p => {
      // Skip segments that belong only to the other side.
      if (side === 'removed' && p.added) return '';
      if (side === 'added' && p.removed) return '';
      const start = offset;
      offset += p.value.length;
      const isChange = side === 'removed' ? p.removed : p.added;
      // Brighter background for the changed portion — stands out against the line's own.
      if (isChange) {
        return chalk.level === 1
          ? chalk[side === 'added' ? 'bgGreen' : 'bgRed'].whiteBright(p.value)
          : chalk.bgHex(highlightBg).hex(HIGHLIGHT_FG)(p.value);
      }
      return sliceable ? sliceStyled(highlighted, start, offset) : p.value;
    })
    .join('');

  return (
    <WrappedRow content={painted} prefix={prefix} gutter={gutter} maxWidth={maxWidth} side={side} />
  );
}

export function diffStats(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+ ')) added++;
    else if (line.startsWith('- ')) removed++;
  }
  return { added, removed };
}
