import React from 'react';
import { scrubOutput } from './scrub.js';
import { Box, Text } from 'ink';
import { theme } from './theme.js';
import { queuedPreview, type QueuedMessage } from '../agent/busyqueue.js';

// Past this many the rest are counted, so a long queue cannot fill the live frame.
const MAX_QUEUED_ROWS = 5;

// What the list draws, its margin included. One row a message, or the frame's budget is short by
// every wrap.
export function queuedRows(count: number): number {
  if (count === 0) return 0;
  return 1 + (count > MAX_QUEUED_ROWS ? MAX_QUEUED_ROWS + 1 : count);
}

// The row's margin included, as `queuedRows` counts it.
export const SENDING_ROWS = 2;

/** The line being expanded before its turn starts. The box empties on Enter and the bubble lands
 *  only once the wait is over, so without this row the prompt is nowhere on screen. */
export function SendingRow({ text }: { text: string }) {
  return (
    <Box width="100%" marginTop={1}>
      <Text wrap="truncate-end">
        <Text color={theme.queued}>{'sending › '}</Text>
        <Text>{scrubOutput(queuedPreview({ content: text }))}</Text>
      </Text>
    </Box>
  );
}

/** Ephemeral list of messages waiting for the current turn to finish.
 *  Sits directly above the input where the eye already is; disappears the
 *  moment the queue drains (scrollback receipts keep the record).
 *
 *  Labelled `next ›` / `then ›` rather than `[Queued]`: the receipt already
 *  says *that* a message was queued, so this row's job is to say what runs
 *  next and in what order — a status line, not a second copy of the record. */
export function QueuedList({ queue }: { queue: QueuedMessage[] }) {
  if (queue.length === 0) return null;
  return (
    <Box flexDirection="column" width="100%" marginTop={1}>
      {queue.slice(0, MAX_QUEUED_ROWS).map((msg, i) => (
        <Box key={i} width="100%">
          <Text wrap="truncate-end">
            <Text color={theme.queued}>{i === 0 ? 'next › ' : 'then › '}</Text>
            <Text>{scrubOutput(queuedPreview(msg))}</Text>
          </Text>
        </Box>
      ))}
      {queue.length > MAX_QUEUED_ROWS ? (
        <Text color={theme.muted}>{`… ${queue.length - MAX_QUEUED_ROWS} more queued`}</Text>
      ) : null}
    </Box>
  );
}
