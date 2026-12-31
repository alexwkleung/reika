import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { TranscriptItem } from './transcriptlog.js';

// Which rows of a conversation are drawn: the newest ones, and older ones a page at a time as the
// reader scrolls up to them. Building thousands of rows to show the last ten is what made a long
// session slow to open, in Safari most of all (#1524).

export const WINDOW_ROWS = 60;

// Older rows are added while they are still this many viewports away, so a scroll rarely waits.
const LOAD_AHEAD_VIEWPORTS = 2;

function isNested(item: TranscriptItem): boolean {
  return item.kind === 'message' && 'nested' in item.message && !!item.message.nested;
}

// The first row drawn when `rows` more are wanted above `end`. Never inside a subagent's run: its
// block is keyed by its first row, so a cut there would remount the block when the rest arrives.
export function windowStart(items: readonly TranscriptItem[], end: number, rows = WINDOW_ROWS) {
  let start = Math.max(0, end - rows);
  while (start > 0 && isNested(items[start]!)) start--;
  return start;
}

type Window = { start: number; conversation: number; empty: boolean };

export function useRowWindow(
  items: readonly TranscriptItem[],
  conversation: number,
  scroller?: RefObject<HTMLElement | null>,
): number {
  const [drawn, setDrawn] = useState<Window>({ start: 0, conversation: -1, empty: true });
  let current = drawn;
  // A tab's first snapshot fills an empty transcript without counting as another conversation.
  if (
    drawn.conversation !== conversation ||
    drawn.empty !== (items.length === 0) ||
    drawn.start > items.length
  ) {
    current = {
      start: windowStart(items, items.length),
      conversation,
      empty: items.length === 0,
    };
    setDrawn(current);
  }
  const { start } = current;

  // Rows too short to overflow leave nothing to scroll, so no scroll event would ask for more.
  useLayoutEffect(() => {
    const el = scroller?.current;
    if (el && start > 0 && el.scrollHeight <= el.clientHeight) {
      setDrawn(w => ({ ...w, start: windowStart(items, w.start) }));
    }
  }, [items, start, scroller]);

  useEffect(() => {
    const el = scroller?.current;
    if (!el || start === 0) return;
    const onScroll = () => {
      if (el.scrollTop > el.clientHeight * LOAD_AHEAD_VIEWPORTS) return;
      // Measured, drawn and put back in one task, so no frame shows the rows shifted. Set from the
      // bottom rather than by a delta: where the browser anchors the scroll too, both agree.
      const fromBottom = el.scrollHeight - el.scrollTop;
      flushSync(() => setDrawn(w => ({ ...w, start: windowStart(items, w.start) })));
      el.scrollTop = el.scrollHeight - fromBottom;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [items, start, scroller]);

  return start;
}
