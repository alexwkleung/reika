import { Box, Text } from 'ink';
import { type SubagentRow, subagentRowDetail, subagentsHeader } from '../display/subagentrows.js';
import { glyphs } from './glyphs.js';
import { sliceStyled, useContentWidth } from './layout.js';
import { scrubDisplay } from './scrub.js';
import { drawnWidth } from './termtext.js';
import { theme } from './theme.js';

// Live rows for subagents running side by side (#1140): one line each rather than a pane each, since
// up to four streams would compete for a frame that must stay under the viewport.

// Where a committed `↳` result row sits, so the header, the rows and the results share a column.
const INDENT = '  ';
const MARKER_WIDTH = 2;
const MAX_TASK_WIDTH = 48;

// Rows the panel takes, given what the rest of the frame leaves: the gap above it, the header, and a
// blank row before the subagents. A pane too short for a row each keeps the header, which carries
// the count.
export function subagentProgressRows(count: number, room: number, gap: number): number {
  const full = gap + 2 + count;
  return room >= full ? full : gap + 1;
}

function fitTask(task: string, width: number): string {
  const text = task.replace(/\s+/g, ' ');
  const cut = drawnWidth(text) > width ? `${sliceStyled(text, 0, width - 1)}…` : text;
  return cut + ' '.repeat(Math.max(0, width - drawnWidth(cut)));
}

export function SubagentProgress({
  rows,
  height,
  gap,
  now,
}: {
  rows: readonly SubagentRow[];
  height: number;
  gap: number;
  now: number;
}) {
  const width = useContentWidth() - INDENT.length - MARKER_WIDTH;
  // A fixed share, so the column beside it does not move as its text changes.
  const taskWidth = Math.max(8, Math.min(MAX_TASK_WIDTH, Math.floor(width / 2)));
  return (
    <Box flexDirection="column" marginTop={gap}>
      <Text color={theme.secondary} wrap="truncate-end">
        {INDENT}
        <Text color={theme.tool}>{`${glyphs.toolResult} `}</Text>
        {subagentsHeader(rows)}
      </Text>
      {height < gap + 2 + rows.length ? null : (
        <Box flexDirection="column" marginTop={1}>
          {rows.map((row, i) => (
            <Text key={i} color={row.ended ? theme.muted : theme.secondary} wrap="truncate-end">
              {INDENT}
              <Text
                color={
                  row.ended ? (row.ended.failed ? theme.error : theme.success) : theme.subagent
                }
              >
                {`${row.ended && !row.ended.failed ? glyphs.check : i + 1} `}
              </Text>
              {fitTask(scrubDisplay(row.task), taskWidth)}
              <Text color={theme.muted}>{`  ${scrubDisplay(subagentRowDetail(row, now))}`}</Text>
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
}
