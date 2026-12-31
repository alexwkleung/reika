import {
  PROTOCOL_VERSION,
  type CommittedEvent,
  type ServerEvent,
  type WireCatalog,
  type WireDialog,
  type WireLive,
  type WireMessage,
  type WireState,
} from '../protocol.js';

// Everything the tab knows about the session, folded from the event stream. One pure function, so
// the same events always give the same screen, and a reconnect is just more events.

export type OpenDialog = { id: string; dialog: WireDialog };

export type ClientState = {
  messages: WireMessage[];
  // The chunks of a replacement conversation taken so far; null when none is arriving.
  incoming: WireMessage[] | null;
  session: WireState | null;
  // The model list the pills offer, and input history for ↑/↓, shared by every tab.
  catalog: WireCatalog | null;
  history: string[];
  live: WireLive | null;
  // Arrival order, so a second dialog stacks under the first.
  dialogs: OpenDialog[];
  // The newest committed seq taken: what a reconnect asks the server to resume after.
  lastSeq: number | null;
  // Every event of a snapshot carries the same seq (bridge.ts), so while one is arriving that seq
  // is taken again; the `live` that closes every snapshot ends it.
  snapshotSeq: number | null;
  // The server's version when it differs from this page's.
  versionMismatch: number | null;
  // The server's clock minus this tab's, measured at each live event's arrival (pendingdelay.ts).
  clockOffset: number | null;
  // Bumped each time the conversation is replaced (a resume, `/new`): the view jumps to its end.
  replaced: number;
  // A snapshot being folded: its events share one seq, so none of them is shown (or advances
  // `lastSeq`) until the snapshot's closing `live` publishes `pending` whole. `pending` inside
  // `pending` is always null.
  pending: ClientState | null;
};

// The seq a dropped stream resumes after (`Last-Event-ID` in main.tsx): null mid-snapshot, so the
// server sends the snapshot again instead of skipping events that share its seq.
export function resumeSeq(state: ClientState): number | null {
  return state.snapshotSeq !== null ? null : state.lastSeq;
}

export const initialClientState: ClientState = {
  messages: [],
  incoming: null,
  session: null,
  catalog: null,
  history: [],
  live: null,
  dialogs: [],
  lastSeq: null,
  snapshotSeq: null,
  versionMismatch: null,
  clockOffset: null,
  replaced: 0,
  pending: null,
};

function isSnapshotEvent(state: ClientState, seq: number): boolean {
  return state.snapshotSeq !== null && seq === state.snapshotSeq;
}

// A replay can overlap what the tab already took; anything not newer is a duplicate.
function isStale(state: ClientState, seq: number): boolean {
  return state.lastSeq !== null && seq <= state.lastSeq && !isSnapshotEvent(state, seq);
}

function applyCommitted(state: ClientState, event: CommittedEvent): ClientState {
  const base = state;
  if (isStale(base, event.seq)) return base;
  const next: ClientState = {
    ...base,
    lastSeq: event.seq,
    snapshotSeq: isSnapshotEvent(base, event.seq) ? base.snapshotSeq : null,
  };
  switch (event.type) {
    case 'message':
      return { ...next, messages: [...base.messages, event.message] };
    case 'reset':
    case 'messages': {
      // Held until the last chunk (`more`), so the page swaps conversations once: drawn as they
      // land, the view chased a bottom that kept moving.
      const rows =
        event.type === 'reset' ? event.messages : [...(base.incoming ?? []), ...event.messages];
      if (event.more) return { ...next, incoming: rows };
      // Messages only: dialogs close by their own `resolved`, and live is sent on its own.
      // A reconnect's snapshot redraws the same conversation, so a reader scrolled up keeps their place.
      return {
        ...next,
        messages: rows,
        incoming: null,
        replaced: isSnapshotEvent(base, event.seq) ? base.replaced : base.replaced + 1,
      };
    }
    case 'state':
      return { ...next, session: event.state };
    case 'dialog': {
      const entry = { id: event.id, dialog: event.dialog };
      const at = base.dialogs.findIndex(d => d.id === event.id);
      const dialogs =
        at === -1 ? [...base.dialogs, entry] : base.dialogs.map((d, i) => (i === at ? entry : d));
      return { ...next, dialogs };
    }
    case 'resolved': {
      const dialogs = base.dialogs.some(d => d.id === event.id)
        ? base.dialogs.filter(d => d.id !== event.id)
        : base.dialogs;
      return { ...next, dialogs };
    }
    case 'catalog':
      return { ...next, catalog: event.catalog };
    case 'history':
      return { ...next, history: event.entries };
    case 'historyAdd':
      return { ...next, history: [...base.history, event.entry] };
    default:
      // An event this page does not know: a newer server, which `hello` has already flagged.
      // Taken for its seq so a reconnect does not ask for it again.
      return next;
  }
}

function foldCommitted(state: ClientState, event: CommittedEvent): ClientState {
  if (event.type === 'hello') {
    // A snapshot replaces everything, whatever seq the tab held: the dialogs it lists are the open
    // ones, and the live it ends with is the turn's. Folded aside until its `live`, so a drop
    // halfway through never shows half a transcript or a wrong resume point.
    const staged: ClientState = {
      ...state,
      pending: null,
      incoming: null,
      dialogs: [],
      live: null,
      lastSeq: event.seq,
      snapshotSeq: event.seq,
      versionMismatch: event.version === PROTOCOL_VERSION ? null : event.version,
    };
    // The version banner locks the box at once rather than after a long snapshot.
    return {
      ...state,
      snapshotSeq: event.seq,
      versionMismatch: staged.versionMismatch,
      pending: staged,
    };
  }
  if (state.pending !== null && event.seq === state.pending.snapshotSeq) {
    return { ...state, pending: applyCommitted(state.pending, event) };
  }
  // Not part of a staged snapshot (a reconnect's replay after a drop, or a newer event): drop the
  // unfinished snapshot and fold onto the last complete state the tab exposed.
  const shown = state.pending === null ? state : { ...state, pending: null, snapshotSeq: null };
  return applyCommitted(shown, event);
}

function foldDelta(
  state: ClientState,
  event: Extract<ServerEvent, { type: 'delta' }>,
): ClientState {
  const live = state.live;
  // A delta extends a snapshot; with none taken yet there is nothing to extend, and the next
  // `live` carries the text whole.
  if (!live || state.pending !== null) return state;
  if (event.channel === 'tool') {
    // The controller sends a chunk for another tool as `live`, never as a delta, so a tool delta
    // always belongs to the block on screen.
    if (!live.tool) return state;
    return {
      ...state,
      live: { ...live, tool: { ...live.tool, output: applyDelta(live.tool.output, event) } },
    };
  }
  return { ...state, live: { ...live, [event.channel]: applyDelta(live[event.channel], event) } };
}

// `drop` takes back what the server's scrubber has since matched as part of a path or a name.
function applyDelta(text: string, event: { text: string; drop?: number }): string {
  const drop = Math.min(event.drop ?? 0, text.length);
  return text.slice(0, text.length - drop) + event.text;
}

// `receivedAt` is this tab's clock when the event arrived, passed in so the fold stays pure.
export function foldEvent(
  state: ClientState,
  event: ServerEvent,
  receivedAt?: number,
): ClientState {
  switch (event.type) {
    case 'live': {
      const target = state.pending === null ? state : { ...state.pending, pending: null };
      return {
        ...target,
        live: event.live,
        snapshotSeq: null,
        pending: null,
        clockOffset: receivedAt === undefined ? target.clockOffset : event.now - receivedAt,
      };
    }
    case 'delta':
      return foldDelta(state, event);
    default:
      return foldCommitted(state, event);
  }
}
