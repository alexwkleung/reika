import { memo, useMemo, type ReactNode, type RefObject } from 'react';
import { toolVerb } from '../../display/format.js';
import type { WireMessage, WireState } from '../protocol.js';
import { GLYPH, WorkedRow } from './blocks.js';
import { MessageRow } from './MessageRow.js';
import { buildTranscriptLog, type TranscriptItem } from './transcriptlog.js';
import { useRowWindow } from './rowwindow.js';

function isNestedItem(item: TranscriptItem): boolean {
  return item.kind === 'message' && 'nested' in item.message && !!item.message.nested;
}

function drawItem(item: TranscriptItem): ReactNode {
  return item.kind === 'worked' ? (
    <WorkedRow key={item.key} durationMs={item.durationMs} interrupted={item.interrupted} />
  ) : (
    <MessageRow
      key={item.key}
      message={item.message}
      gap={item.ctx.gap}
      groupedReads={item.ctx.groupedReads}
    />
  );
}

// The parent's row, above the task that opens a subagent's block, as the TUI commits it. Only there:
// a top-level notice can split one subagent's rows into two blocks.
function DelegatingRow() {
  return (
    <div className="row row-tool">
      <div className="tool-summary">
        <span className="tool-marker" aria-hidden="true">
          {GLYPH.toolResult}
        </span>
        <span className="tool-summary-text">{`${toolVerb('subagent')}…`}</span>
      </div>
    </div>
  );
}

// A subagent's run of rows goes in one block, so the rows inside keep the spacing they have at top
// level. Wrapped one by one, each row was its own block's first child, and the first-child margin
// rule zeroed every gap between them.
function drawItems(items: TranscriptItem[]): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < items.length;) {
    if (!isNestedItem(items[i]!)) {
      out.push(drawItem(items[i]!));
      i++;
      continue;
    }
    const start = i;
    const first = items[start]!;
    if (first.kind === 'message' && first.message.role === 'user') {
      out.push(<DelegatingRow key={`d${first.key}`} />);
    }
    while (i < items.length && isNestedItem(items[i]!)) i++;
    out.push(
      <div key={`n${first.key}`} className="nest">
        {items.slice(start, i).map(drawItem)}
      </div>,
    );
  }
  return out;
}

// The committed rows. Memoised on the messages array, which the store keeps by identity on every
// live-only event, so the live region streaming below never re-renders this.
export const Transcript = memo(function Transcript({
  messages,
  idle,
  offScreen = [],
  conversation = 0,
  scroller,
}: {
  messages: WireMessage[];
  idle: boolean;
  offScreen?: WireState['offScreen'];
  // Changes when another conversation replaces this one (store.ts `replaced`).
  conversation?: number;
  scroller?: RefObject<HTMLElement | null>;
}) {
  const log = useMemo(() => buildTranscriptLog(messages), [messages]);
  const start = useRowWindow(log.items, conversation, scroller);
  const empty = useMemo(
    () => !messages.some(m => (m.role === 'user' && !m.meta) || m.role === 'shell'),
    [messages],
  );
  return (
    <div className="transcript">
      {drawItems(start === 0 ? log.items : log.items.slice(start))}
      {idle && log.held !== null ? (
        <WorkedRow durationMs={log.held.ms} interrupted={log.held.interrupted} />
      ) : null}
      {empty && offScreen.length > 0 ? <OtherSideNote sides={offScreen.map(o => o.side)} /> : null}
    </div>
  );
});

// A session's chat, its basic conversation and its agent work are separate conversations in one
// file, and a mode switch shows one of them. Seen from another side, an empty screen read as the
// session being wiped.
function OtherSideNote({ sides }: { sides: ('agent' | 'chat' | 'basic')[] }) {
  const list = sides.join(' or ');
  const here = sides.length === 1 ? (sides[0] === 'agent' ? 'an agent' : `a ${sides[0]}`) : 'a new';
  return (
    <p className="other-side-note">
      This conversation is in {list} mode. Switch to {list} to see it, or send a message to start{' '}
      {here} conversation in this session.
    </p>
  );
}
