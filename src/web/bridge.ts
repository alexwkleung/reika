import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import type { Controller, InputFrontEnd } from '../controller.js';
import { sniffKnownImageMime } from '../ocr/vision.js';
import type { ImageAttachment } from '../agent/attachments.js';
import { type SessionEntry } from '../store/sessions.js';
import type { ApprovalRequest, Message, QuestionRequest } from '../types.js';
import type { ConfirmSpec } from '../ui/dialogspecs.js';
import type { ModelTarget } from '../ui/models.js';
import { adoptPastes, type PastedText } from '../display/pastes.js';
import { shellShortcutRefusal } from '../display/shellline.js';
import { submitStageLabel } from '../agent/submitinput.js';
import { compactThreshold } from '../agent/compaction.js';
import { scrubGeneration } from '../ui/identity.js';
import { scrubDisplay, scrubOutput } from '../ui/scrub.js';
import {
  createStreamScrubber,
  liveChannelText,
  scrubCatalog,
  scrubCompletion,
  scrubDialog,
  scrubError,
  scrubLive,
  scrubMessage,
  scrubSessionList,
  scrubState,
  type LiveChannel,
  type StreamScrubber,
} from './scrubwire.js';
import {
  approvalDialog,
  catalogEvent,
  historyAddEvent,
  historyEvent,
  sameCatalog,
  wireCatalog,
  type WireCatalog,
  type WireCompletion,
  type WireUpload,
  type SubmittedImage,
  confirmDialog,
  dialogEvent,
  helloEvent,
  liveEvent,
  modelDialog,
  questionDialog,
  resolvedEvent,
  sameState,
  sessionId,
  wireSessionEntry,
  MAX_LISTED_SESSIONS,
  type SessionScope,
  type WireSessionList,
  sessionDialog,
  stateEvent,
  wireState,
  type ClientMessage,
  type CommittedEvent,
  type ServerEvent,
  type WireDialog,
  type WireMessage,
  type WireState,
} from './protocol.js';

// The session side of the web front end (#584/#595): drives a controller as one more front end,
// turns what changes into the protocol's events, and turns a tab's messages into controller calls.
// No HTTP here; the server in front of it only moves these events and messages.

// Enough for a tab that dropped for a minute mid-turn to catch up on rows; one gone longer gets a
// snapshot, which costs a reset rather than a replay.
export const MAX_LOG_EVENTS = 2000;

// A conversation replaced whole — a resume, /new, a reconnect's snapshot — goes out a chunk at a
// time: the `reset` carries its first rows, each `messages` after it the next. One event holding a
// whole transcript was a single unbroken task on the tab, parsing, folding and drawing every row of
// it before it could paint, and on a long session that froze the page with the composer in it.
// Small enough that one chunk's render is a frame's work, large enough that a long conversation is
// dozens of frames rather than thousands.
export const RESET_CHUNK_MESSAGES = 25;

const fileExists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

export type WebBridge = {
  // A snapshot (hello, reset, state, every open dialog, live) for a fresh tab or one whose
  // `afterSeq` the log no longer covers; otherwise the committed events after it, then live.
  connect(afterSeq?: number): ServerEvent[];
  subscribe(listener: (event: ServerEvent) => void): () => void;
  // Never throws or rejects. A message that reads the history directory answers in a promise.
  handle(message: ClientMessage): HandleResult | Promise<HandleResult>;
  // An image's raw bytes, from `POST /upload`: read now, held until a submit names it (#979). The
  // server hands a reader, called only once this upload holds the read slot.
  // `signal` is the sender giving up on it: the tab went away, or its chip was removed.
  upload(body: UploadBody, contentType: string, signal?: AbortSignal): Promise<UploadResult>;
  // `--continue` / `--resume <id>`: refuses submits from the call itself until it settles, as a
  // tab's resume does. Rejects when the session cannot be read.
  resumeAtLaunch(entry: SessionEntry): Promise<void>;
  close(): void;
};

// `reply` is what a `complete` or a `sessions` asks for, sent back as the POST's body.
export type HandleResult =
  | { ok: true; reply?: WireCompletion | WireSessionList }
  | { ok: false; error: string; conflict?: true };

export type UploadBody = Uint8Array | (() => Promise<Uint8Array | 'too-large'>);

// `status` is the HTTP answer for a refusal.
export type UploadResult =
  | { ok: true; reply: WireUpload }
  | { ok: false; error: string; status: 400 | 409 | 413 | 415 | 422 | 429 };

// Bounds on what tabs may leave waiting. An upload read as text keeps only its text; one sent to a
// model that can see keeps its bytes, so those are what the byte cap counts.
export const MAX_PENDING_UPLOADS = 16;
export const MAX_PENDING_UPLOAD_BYTES = 128 * 1024 * 1024;
export const UPLOAD_TTL_MS = 30 * 60_000;

type HeldUpload = Omit<ImageAttachment, 'marker' | 'receipt'> & { detail: string; at: number };

type ControllerDialogKind = 'approval' | 'question' | 'confirm';

type OpenDialog = {
  id: string;
  dialog: WireDialog;
  // Set just before this bridge answers it, so the close reads as answered rather than cancelled.
  answered: boolean;
} & (
  | { kind: 'approval'; source: ApprovalRequest }
  | { kind: 'question'; source: QuestionRequest }
  | { kind: 'confirm'; source: ConfirmSpec; rows: number }
  | { kind: 'model'; targets: ModelTarget[] }
  | { kind: 'session'; entries: SessionEntry[] }
);

type ControllerOpenDialog = Extract<OpenDialog, { kind: ControllerDialogKind }>;

// The TUI status line's ceiling (ui/App.tsx): the session's config carries the reserve it resolved,
// learned or pinned, which is what the next request will be held under.
export function contextUsable(controller: Controller): number | null {
  const session = controller.session;
  if (!session) return null;
  const cfg = session.getSnapshot().config;
  const profile = cfg.profiles[session.profile] ?? cfg.profiles.default;
  // The window as wireState names it, so the meter's two numbers come from one profile.
  const window = profile?.contextWindow ?? cfg.contextWindow;
  if (!window) return null;
  return Math.round(compactThreshold(window, session.config?.minGenTokens ?? cfg.minGenTokens));
}

function startsWithByIdentity(next: Message[], prev: Message[]): boolean {
  return next.length >= prev.length && prev.every((m, i) => next[i] === m);
}

// `/help`'s key rows for the page: the TUI's ctrl-v and shift+tab do other things in a browser.
export const WEB_HELP_KEYS: readonly string[] = [
  '  ⌘V/Ctrl+V, drop    attach an image; its text is read out and attached',
  '  shift+enter        new line in the input box',
  '  ↑/↓                the lines you sent, from the first or last line of the box',
  '  esc                stop the running turn (from an empty input box)',
  '  mode pill          switch mode (the menu in the input box)',
];

export function createWebBridge(
  controller: Controller,
  // `now` must be the controller's clock: a live event pairs it with `pending.since`.
  opts: { onExit?: () => void; maxLogEvents?: number; now?: () => number } = {},
): WebBridge {
  const now = opts.now ?? Date.now;
  const maxLogEvents = opts.maxLogEvents ?? MAX_LOG_EVENTS;
  const listeners = new Set<(event: ServerEvent) => void>();
  let closed = false;

  let lastSeq = 0;
  // The seq of the newest event the bounded log has let go of: an `afterSeq` below it is a gap.
  let droppedThrough = 0;
  const log: CommittedEvent[] = [];

  // What a submit is waiting on, from the controller's onStage hook; the controller keeps none.
  let stage: string | null = null;
  // The scrub rules in force (#990): `/anon` swaps them, and everything a tab holds is re-sent.
  let generation = scrubGeneration();
  // Read at each scrub: `/cd` moves it, and the process's own cwd never follows.
  const cwd = (): string => controller.session?.bundle.cwd ?? process.cwd();
  // A message is scrubbed once per rule set, against the cwd it was first sent under, so its rows
  // do not change on a reload after a `/cd`.
  const wired = new WeakMap<Message, { generation: number; cwd: string; wire: WireMessage }>();
  const wire = (m: Message): WireMessage => {
    const hit = wired.get(m);
    if (hit && hit.generation === generation) return hit.wire;
    const at = hit?.cwd ?? cwd();
    const out = scrubMessage(m, at);
    wired.set(m, { generation, cwd: at, wire: out });
    return out;
  };
  const scrubbedState = (): WireState =>
    scrubState(wireState(controller, stage, contextUsable(controller)));
  const scrubbedDialog = (d: WireDialog): WireDialog => scrubDialog(d, cwd());
  const streamed: Record<LiveChannel, StreamScrubber> = {
    content: createStreamScrubber(s => scrubDisplay(s, cwd())),
    reasoning: createStreamScrubber(s => scrubDisplay(s, cwd())),
    tool: createStreamScrubber(s => scrubOutput(s, cwd())),
  };
  let streamedTool: string | null = null;
  // Brought up to the controller's live text: a delta missed, a new round, a new tool block.
  const catchUpStreams = (force = false): void => {
    const toolName = controller.live.tool?.name ?? null;
    for (const channel of ['content', 'reasoning', 'tool'] as const) {
      const scrubber = streamed[channel];
      const raw = liveChannelText(controller.live, channel);
      const sameBlock = channel !== 'tool' || toolName === streamedTool;
      if (!force && sameBlock && raw === scrubber.raw) continue;
      if (!force && sameBlock && raw.startsWith(scrubber.raw)) {
        scrubber.push(raw.slice(scrubber.raw.length));
      } else scrubber.reset(raw);
    }
    streamedTool = toolName;
  };
  const messageEvent = (seq: number, m: Message): CommittedEvent => ({
    type: 'message',
    seq,
    message: wire(m),
  });
  // A conversation replaced whole, as the events that carry it: the `reset` with its first rows and
  // a `messages` chunk each after that (RESET_CHUNK_MESSAGES). `next` hands out the seq of each, so
  // a replayed log has one seq per chunk and a snapshot gives them all its own.
  const conversationEvents = (all: Message[], next: () => number): CommittedEvent[] => {
    const out: CommittedEvent[] = [];
    let at = 0;
    do {
      const end = at + RESET_CHUNK_MESSAGES;
      out.push({
        type: at === 0 ? 'reset' : 'messages',
        seq: next(),
        messages: all.slice(at, end).map(wire),
        ...(end < all.length ? { more: true as const } : {}),
      });
      at = end;
    } while (at < all.length);
    return out;
  };
  let messages = controller.messages;
  let state: WireState = scrubbedState();
  const scrubbedCatalog = (): WireCatalog => scrubCatalog(wireCatalog(controller), cwd());
  let catalog = scrubbedCatalog();
  let history = controller.getSnapshot().history;
  // Pastes from every tab, session-long as the TUI keeps its own: a recalled line's markers must
  // still expand, and a queued line's at replay.
  let pastes: PastedText[] = [];
  let dialogCounter = 0;
  const dialogs = new Map<string, OpenDialog>();
  const fromController: Record<ControllerDialogKind, ControllerOpenDialog | null> = {
    approval: null,
    question: null,
    confirm: null,
  };
  // The row `ask` was handed for the spec it is about to open. Per spec: a confirm asked while another is open waits its turn (#993), so two can be asked
  // before either is shown.
  const askedInitial = new Map<ConfirmSpec, number>();

  // A resume is reading its file: a submit now would land in the conversation it is replacing.
  let resuming = false;
  // The part of a resume that swaps the conversation, and the conversation last sent (sync).
  let loading = false;
  let sentConversation = controller.conversation;
  // The entries the drawer last listed: a click names one of them, and listing a project again
  // reads the header of every session it has.
  let listed: { scope: SessionScope; cwd: string | undefined; entries: SessionEntry[] } | null =
    null;
  // Uploads by id, per session rather than per tab: a POST is not tied to a stream. Freed once a
  // line that names them is built, by a `discard`, by age, and by a new conversation, a resume and
  // close. `claimed` holds one for a line still asking its questions: a cancelled line hands it
  // back, as the TUI leaves an image in the box until a turn takes it.
  const uploads = new Map<string, HeldUpload & { claimed: boolean }>();
  // One read at a time: a vision model or the OCR child is the slow part, and a second tab's
  // paste waits for its own answer rather than racing it.
  let reading = false;
  // Ends the read in progress. A vision request has no time limit, so without this a hung server
  // would hold the one slot, and refuse every upload, for the rest of the session.
  let uploadRead: AbortController | null = null;
  // Bumped by a new conversation and a resume: a read that finishes after one belongs to the
  // conversation it was pasted into, which is gone.
  let uploadGeneration = 0;
  let uploadConversation = controller.conversation;
  const heldBytes = (): number =>
    [...uploads.values()].reduce((n, u) => n + (u.native?.bytes.length ?? 0), 0);
  const sweepUploads = (): void => {
    for (const [id, u] of uploads) if (now() - u.at > UPLOAD_TTL_MS) uploads.delete(id);
  };
  // Age is checked on every upload and submit too; the timer is for a session nobody touches.
  const sweepTimer = setInterval(sweepUploads, 60_000);
  sweepTimer.unref?.();
  const clearUploads = (): void => {
    uploads.clear();
    uploadGeneration++;
    uploadRead?.abort();
  };

  type UploadRefusal = Extract<UploadResult, { ok: false }>;
  // What can be refused before the bytes are read, so a refused upload never buffers 32MB.
  const uploadRefusal = (incoming = 0): UploadRefusal | null => {
    if (closed) return { ok: false, error: 'closed', status: 409 };
    // Shell mode sends the line to bash, which would try to run `[Image 1]`.
    if (controller.mode === 'shell') {
      return { ok: false, error: "can't attach an image in shell mode", status: 409 };
    }
    if (reading) return { ok: false, error: 'another image is still being read', status: 429 };
    sweepUploads();
    if (uploads.size >= MAX_PENDING_UPLOADS) {
      return { ok: false, error: 'too many images waiting to be sent', status: 429 };
    }
    if (heldBytes() + incoming > MAX_PENDING_UPLOAD_BYTES) {
      return { ok: false, error: 'the images waiting to be sent are too large', status: 413 };
    }
    return null;
  };

  const readUpload = async (
    body: UploadBody,
    contentType: string,
    gone?: AbortSignal,
  ): Promise<UploadResult> => {
    // The slot is taken before the body is read, so parallel uploads are refused unbuffered.
    const refused = uploadRefusal();
    if (refused) return refused;
    reading = true;
    const generation = uploadGeneration;
    const own = new AbortController();
    uploadRead = own;
    const signal = gone ? AbortSignal.any([own.signal, gone]) : own.signal;
    try {
      const bytes = typeof body === 'function' ? await body() : body;
      if (bytes === 'too-large') return { ok: false, error: 'payload too large', status: 413 };
      // The bytes decide, and the declared type must agree: a refusal names a mislabelled file
      // rather than sending a model data under a type it is not.
      const mime = sniffKnownImageMime(bytes);
      if (mime === null || mime !== contentType) {
        return { ok: false, error: 'not a PNG, JPEG, WebP or GIF image', status: 415 };
      }
      if (heldBytes() + bytes.length > MAX_PENDING_UPLOAD_BYTES) {
        return { ok: false, error: 'the images waiting to be sent are too large', status: 413 };
      }
      const read = await controller.readImage(bytes, 'image', signal);
      // First, so a read ended by any of these is not reported as an image that failed.
      if (closed) return { ok: false, error: 'closed', status: 409 };
      if (generation !== uploadGeneration) {
        return {
          ok: false,
          error: 'the conversation changed while the image was read',
          status: 409,
        };
      }
      if (signal.aborted) return { ok: false, error: 'the upload was cancelled', status: 409 };
      if (!read.ok) {
        // Persistent, for every tab: the chip goes when it is removed, and the failure must not.
        controller.append({ role: 'system', content: read.notice, tone: 'warn' });
        return { ok: false, error: read.notice, status: 422 };
      }
      const id = randomUUID();
      uploads.set(id, {
        text: read.text,
        source: 'upload',
        ...(read.native ? { native: read.native } : {}),
        detail: read.detail,
        at: now(),
        claimed: false,
      });
      return { ok: true, reply: { id, chars: read.native ? null : read.text.length } };
    } catch (e) {
      return { ok: false, error: (e as Error).message, status: 422 };
    } finally {
      uploadRead = null;
      reading = false;
    }
  };
  // A refusal can quote what the OCR child or a vision server said, a path included (#990).
  const upload = async (
    body: UploadBody,
    contentType: string,
    gone?: AbortSignal,
  ): Promise<UploadResult> => {
    const result = await readUpload(body, contentType, gone);
    return result.ok ? result : { ...result, error: scrubError(result.error, cwd()) };
  };

  // Every named upload, or a refusal and nothing claimed: a line must not run without an image
  // the user saw on its chip. Claimed, not deleted: the line may still be cancelled.
  const claimUploads = (
    images: SubmittedImage[],
  ): { images: ImageAttachment[]; ids: string[] } | { error: string } => {
    sweepUploads();
    const out: ImageAttachment[] = [];
    for (const { marker, id } of images) {
      const held = uploads.get(id);
      if (!held) return { error: `${marker} is no longer held: attach it again` };
      if (held.claimed) return { error: `${marker} is already being sent` };
      const { detail, at: _at, claimed: _claimed, ...attachment } = held;
      out.push({ ...attachment, marker, receipt: `${marker} — ${detail}.` });
    }
    const ids = images.map(i => i.id);
    for (const id of ids) uploads.get(id)!.claimed = true;
    return { images: out, ids };
  };
  // The line was built (or queued): the uploads are its now.
  const takeUploads = (ids: string[]): void => {
    for (const id of ids) uploads.delete(id);
  };
  // The line ended without being built: whatever it still claims is the tab's again.
  const releaseUploads = (ids: string[]): void => {
    for (const id of ids) {
      const held = uploads.get(id);
      if (held) held.claimed = false;
    }
  };

  const emit = (event: ServerEvent): void => {
    if (closed) return;
    for (const listener of [...listeners]) {
      // A listener is a tab's connection, and this runs inside the controller's own update: a
      // write that throws must cost that tab its stream, not the turn.
      try {
        listener(event);
      } catch {
        listeners.delete(listener);
      }
    }
  };
  const record = (event: CommittedEvent): void => {
    log.push(event);
    while (log.length > maxLogEvents) droppedThrough = log.shift()!.seq;
    emit(event);
  };
  const commit = (make: (seq: number) => CommittedEvent): void => record(make(++lastSeq));
  // A conversation replaced whole: one event per chunk, each on its own seq, so the log replays it.
  const commitReset = (all: Message[]): void => {
    for (const event of conversationEvents(all, () => ++lastSeq)) record(event);
  };

  const scrubbedLive = (): ServerEvent => {
    catchUpStreams();
    const text = {
      content: streamed.content.text(),
      reasoning: streamed.reasoning.text(),
      tool: streamed.tool.text(),
    };
    return liveEvent(scrubLive(controller.live, text, cwd()), now());
  };
  const emitLive = (): void => emit(scrubbedLive());

  const openDialog = (entry: OpenDialog): void => {
    dialogs.set(entry.id, entry);
    commit(seq => dialogEvent(seq, entry.id, scrubbedDialog(entry.dialog)));
  };
  // Ends the image reads of answers to a dialog that is gone (answered elsewhere, or its turn
  // stopped), or a hung vision server would hold their uploads.
  const answerReads = new Map<string, AbortController>();
  const closeDialog = (entry: OpenDialog): void => {
    if (!dialogs.delete(entry.id)) return;
    answerReads.get(entry.id)?.abort();
    answerReads.delete(entry.id);
    commit(seq => resolvedEvent(seq, entry.id, entry.answered ? 'answered' : 'cancelled'));
  };
  const nextId = (): string => `d${++dialogCounter}`;

  const controllerDialog = (
    kind: ControllerDialogKind,
    source: ApprovalRequest | QuestionRequest | ConfirmSpec,
  ): ControllerOpenDialog => {
    const id = nextId();
    if (kind === 'approval') {
      const request = source as ApprovalRequest;
      return { id, kind, source: request, dialog: approvalDialog(request), answered: false };
    }
    if (kind === 'question') {
      const request = source as QuestionRequest;
      return { id, kind, source: request, dialog: questionDialog(request), answered: false };
    }
    const spec = source as ConfirmSpec;
    const initial = askedInitial.get(spec) ?? 0;
    askedInitial.delete(spec);
    return {
      id,
      kind,
      source: spec,
      rows: spec.options.length,
      dialog: confirmDialog(spec, initial),
      answered: false,
    };
  };

  const syncDialogs = (): void => {
    const snap = controller.getSnapshot();
    for (const kind of ['approval', 'question', 'confirm'] as const) {
      const current = snap[kind];
      const tracked = fromController[kind];
      if (tracked && tracked.source === current) continue;
      if (tracked) {
        fromController[kind] = null;
        closeDialog(tracked);
      }
      if (current) {
        const entry = controllerDialog(kind, current);
        fromController[kind] = entry;
        openDialog(entry);
      }
    }
  };

  let session = controller.session;
  let unsubscribeSession = session?.subscribe(() => sync()) ?? null;
  const followSession = (): void => {
    if (controller.session === session) return;
    unsubscribeSession?.();
    session = controller.session;
    unsubscribeSession = session?.subscribe(() => sync()) ?? null;
  };

  // A listener of ours may call `handle`, which changes the controller inside this pass; that
  // change is taken by one more pass after this one, so events never interleave.
  let syncing = false;
  let dirty = false;
  // A live change made inside a pass is sent after it, behind the dialog events it follows.
  let liveHeld = false;
  const sync = (): void => {
    if (closed) return;
    if (syncing) {
      dirty = true;
      return;
    }
    syncing = true;
    try {
      do {
        dirty = false;
        // A resume empties the conversation before it fills it (loadConversation), and a tab sent
        // the empty one painted it: nothing is sent until the rows are in.
        if (loading && controller.conversation !== sentConversation) return;
        sentConversation = controller.conversation;
        followSession();
        // A typed `/new` or a `/resume` picker reaches the controller without passing here.
        if (controller.conversation !== uploadConversation) {
          uploadConversation = controller.conversation;
          clearUploads();
        }
        const nextGeneration = scrubGeneration();
        if (nextGeneration !== generation) {
          // A tab reconnecting must not be replayed what was sent under the old rules: the log
          // empties, so anything older than now gets a snapshot.
          generation = nextGeneration;
          log.length = 0;
          droppedThrough = lastSeq;
          catchUpStreams(true);
          commitReset(messages);
          state = scrubbedState();
          commit(seq => stateEvent(seq, state));
          for (const entry of dialogs.values()) {
            commit(seq => dialogEvent(seq, entry.id, scrubbedDialog(entry.dialog)));
          }
          liveHeld = true;
        }
        const next = controller.messages;
        if (next !== messages) {
          const prev = messages;
          messages = next;
          // Rows filling an empty transcript are another conversation, not a run of new rows: sent
          // one event each, a tab drew the load row by row.
          const filled = prev.length === 0 && next.length > RESET_CHUNK_MESSAGES;
          if (!filled && startsWithByIdentity(next, prev)) {
            for (const m of next.slice(prev.length)) commit(seq => messageEvent(seq, m));
          } else {
            commitReset(next);
          }
        }
        syncDialogs();
        const nextState = scrubbedState();
        if (!sameState(state, nextState)) {
          state = nextState;
          commit(seq => stateEvent(seq, nextState));
        }
        const nextCatalog = scrubbedCatalog();
        if (!sameCatalog(catalog, nextCatalog)) {
          catalog = nextCatalog;
          commit(seq => catalogEvent(seq, nextCatalog));
        }
        const nextHistory = controller.getSnapshot().history;
        if (nextHistory !== history) {
          const prev = history;
          history = nextHistory;
          const appended =
            nextHistory.length === prev.length + 1 && prev.every((l, i) => nextHistory[i] === l);
          if (appended) commit(seq => historyAddEvent(seq, nextHistory[prev.length]));
          else commit(seq => historyEvent(seq, nextHistory));
        }
      } while (dirty);
    } finally {
      syncing = false;
    }
    if (liveHeld) {
      liveHeld = false;
      emitLive();
    }
    scheduleDrain();
  };

  // Queued prompts are replayed once the controller is idle, as the TUI does; a microtask, so the
  // replay never runs inside the change that freed the queue.
  let drainQueued = false;
  const scheduleDrain = (): void => {
    if (drainQueued) return;
    drainQueued = true;
    queueMicrotask(() => {
      drainQueued = false;
      if (closed) return;
      const next = controller.takeQueued({ resuming });
      if (!next) return;
      void submitSafely(next.content, inputFrontEnd(next.images ?? []), next.answers).finally(() =>
        controller.replayDone(),
      );
    });
  };

  const submitSafely = (
    text: string,
    front: InputFrontEnd,
    carried?: Parameters<Controller['submit']>[2],
  ): Promise<void> =>
    controller.submit(text, front, carried).catch((e: unknown) => {
      controller.append({ role: 'error', content: (e as Error).message });
    });

  // A switch only between lines. The status stays idle while a line asks its questions and fetches
  // its links, and the line reads the mode after those waits; a switch then would run it in a mode
  // it was not typed for. A queued line is about to replay, so it holds a switch too.
  // The same rule holds a resume (#1004): it replaces the conversation a waiting line was typed for.
  const switchRefusal = (
    what: 'modes' | 'models' | 'sessions' | 'conversations',
  ): HandleResult | null => {
    const snap = controller.getSnapshot();
    const between =
      controller.session !== null &&
      snap.status === 'idle' &&
      !snap.preparing &&
      !snap.replaying &&
      !resuming &&
      snap.queue.length === 0 &&
      snap.approval === null &&
      snap.confirm === null;
    if (between) return null;
    return {
      ok: false,
      error: `Cannot switch ${what} while a prompt is running or waiting.`,
      conflict: true,
    };
  };

  // Everything a tab is sent goes out through the bridge, replies included, so a later scrub of
  // what reaches a browser (#990) has one place to stand.
  const completionReply = (text: string): WireCompletion =>
    scrubCompletion(controller.completions(text), cwd());

  // Answered while busy, unlike `/resume`: the drawer is only looking. Filtered here rather than in
  // the tab, so a session past the cap can still be found.
  // The filter reads the titles as the tab draws them: matched raw, it would say what `/anon` hid.
  const sessionsReply = async (scope: SessionScope, filter = ''): Promise<WireSessionList> => {
    const all = await controller.sessionList(scope);
    listed = { scope, cwd: cwd(), entries: all };
    const current = controller.sessionPath;
    const reply = scrubSessionList(
      {
        scope,
        entries: all.map(e => wireSessionEntry(e, e.path === current)),
        total: all.length,
        autosave: Boolean(controller.session?.getSnapshot().config.autosave),
      },
      cwd(),
    );
    const needle = filter.trim().toLowerCase();
    const matched = needle
      ? reply.entries.filter(e => (e.title ?? 'untitled').toLowerCase().includes(needle))
      : reply.entries;
    return { ...reply, entries: matched.slice(0, MAX_LISTED_SESSIONS), total: matched.length };
  };

  // The drawer names a session by its file name; the file opened is one this server listed,
  // so a tab's id is never read as a path. `resuming` is set before the first await: a second
  // resume, from this tab or another, is refused rather than interleaved with this one.
  const resumeById = async (scope: SessionScope, id: string): Promise<HandleResult> => {
    resuming = true;
    try {
      const named = (entries: SessionEntry[]) => entries.find(e => sessionId(e.path) === id);
      let picked =
        listed?.scope === scope && listed.cwd === cwd() ? named(listed.entries) : undefined;
      // Not listed yet, or deleted since: the directory is read again before it is refused.
      if (!picked || !(await fileExists(picked.path))) {
        picked = named(await controller.sessionList(scope));
      }
      if (!picked) {
        return { ok: false, error: 'that session is no longer listed', conflict: true };
      }
      if (picked.path === controller.sessionPath) {
        return { ok: false, error: 'that session is the one open', conflict: true };
      }
      // A `/resume` picker's list no longer says what is open.
      supersedePicker('session');
      const outcome = await resume(picked);
      if (outcome === 'cancelled') return { ok: true };
      if (outcome === 'failed') return { ok: false, error: 'the session could not be read' };
      clearUploads();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    } finally {
      resuming = false;
      scheduleDrain();
    }
  };

  const supersedePicker = (kind: 'model' | 'session'): void => {
    for (const entry of [...dialogs.values()]) if (entry.kind === kind) closeDialog(entry);
  };

  const ask = (spec: ConfirmSpec, initial = 0): Promise<number | 'abort'> => {
    askedInitial.set(spec, Math.max(0, Math.min(initial, spec.options.length - 1)));
    return controller.openConfirm(spec);
  };

  const inputFrontEnd = (
    images: ImageAttachment[] = [],
    onImagesTaken?: () => void,
  ): InputFrontEnd => ({
    turn: {},
    get pastes() {
      return pastes;
    },
    images,
    ...(onImagesTaken ? { onImagesTaken } : {}),
    ask,
    exit: () => opts.onExit?.(),
    pickModel: (targets: ModelTarget[]) => {
      supersedePicker('model');
      openDialog({
        id: nextId(),
        kind: 'model',
        targets,
        dialog: modelDialog(targets),
        answered: false,
      });
    },
    pickSession: list => {
      supersedePicker('session');
      openDialog({
        id: nextId(),
        kind: 'session',
        entries: list.entries,
        dialog: sessionDialog(list),
        answered: false,
      });
    },
    helpKeys: WEB_HELP_KEYS,
    shell: {},
    onStage: next => {
      stage = next ? submitStageLabel(next) : null;
      sync();
    },
    onTaken: () => {},
  });

  // A resume cancelled at the folder question (#1426) leaves the conversation alone and is not a
  // failure the tab is shown an error for.
  const resume = async (entry: SessionEntry): Promise<'loaded' | 'cancelled' | 'failed'> => {
    try {
      return (await loadSession(entry, rows => rows)) ? 'loaded' : 'cancelled';
    } catch (e) {
      controller.append({ role: 'error', content: `resume failed: ${(e as Error).message}` });
      return 'failed';
    }
  };

  const loadSession = async (
    entry: SessionEntry,
    arrange: (rows: Message[]) => Message[],
  ): Promise<boolean> => {
    loading = true;
    try {
      const rows = await controller.resumeSession(entry);
      if (rows) controller.replace(arrange(rows));
      return rows !== null;
    } finally {
      loading = false;
      sync();
    }
  };

  type AnswerMessage = Extract<ClientMessage, { type: 'answer' }>;
  type ImageAnswer = Extract<AnswerMessage, { kind: 'approval' | 'question' }>;

  // The typed part of an answer: the only place an image's marker can ride. A plain approve, or a
  // picked row with no note, has none.
  const answerText = (message: AnswerMessage): string | null => {
    if (message.kind === 'approval') {
      return typeof message.answer === 'object' ? message.answer.feedback : null;
    }
    if (message.kind === 'question') {
      const answer = message.answer;
      if (!answer) return null;
      return answer.index === undefined ? answer.text : (answer.notes ?? null);
    }
    return null;
  };

  // The answer with the typed part expanded (#1241). Built here only, from uploads the server
  // holds: the parser drops any `expanded` a tab sends, or a tab could put its own text in the
  // model's context labelled as the user's image.
  const withExpanded = (message: ImageAnswer, expanded: string): AnswerMessage => {
    if (message.kind === 'approval' && typeof message.answer === 'object') {
      return { ...message, answer: { ...message.answer, expanded } };
    }
    if (message.kind === 'question' && message.answer !== null) {
      return { ...message, answer: { ...message.answer, expanded } };
    }
    return message;
  };

  // An answer that names uploads (#1247): claimed before anything awaits, expanded on the server,
  // and answered with `expanded` once the dialog is still the one asked.
  const answerWithImages = async (
    message: ImageAnswer,
    entry: OpenDialog,
  ): Promise<HandleResult> => {
    const typed = answerText(message);
    if (typed === null || typed === '') {
      return {
        ok: false,
        error:
          message.kind === 'approval'
            ? 'an image can only ride a decline reason'
            : 'an image can only ride a typed answer',
      };
    }
    const taken = claimUploads(message.images ?? []);
    if ('error' in taken) return { ok: false, error: taken.error, conflict: true };
    let expanded: string | undefined;
    // One per dialog: two tabs answering it both stop when it closes.
    const reads = answerReads.get(entry.id) ?? new AbortController();
    answerReads.set(entry.id, reads);
    try {
      const read = await controller.expandAnswer(typed, {
        images: taken.images,
        pastes,
        signal: reads.signal,
      });
      if (read && !reads.signal.aborted) {
        for (const n of read.notices) controller.append({ role: 'system', ...n });
        if (read.expanded !== typed) expanded = read.expanded;
      }
    } catch (e) {
      releaseUploads(taken.ids);
      return { ok: false, error: (e as Error).message };
    }
    // Answered elsewhere, aborted or skipped while its image was read: the uploads are the tab's.
    if (dialogs.get(message.id) !== entry) {
      releaseUploads(taken.ids);
      return { ok: false, error: `no open ${message.kind} dialog ${message.id}`, conflict: true };
    }
    const result = answerNow(
      expanded === undefined ? message : withExpanded(message, expanded),
      entry,
    );
    if (result.ok) takeUploads(taken.ids);
    else releaseUploads(taken.ids);
    return result;
  };

  const answerNow = (message: AnswerMessage, entry: OpenDialog): HandleResult => {
    switch (message.kind) {
      case 'approval':
        entry.answered = true;
        controller.answerApproval(message.answer, { always: message.always === true, via: 'web' });
        return { ok: true };
      case 'question':
        entry.answered = true;
        controller.answerQuestion(message.answer);
        return { ok: true };
      case 'confirm': {
        const rows = entry.kind === 'confirm' ? entry.rows : 0;
        if (message.choice !== 'abort' && message.choice >= rows) {
          return { ok: false, error: `choice must be below ${rows}` };
        }
        entry.answered = true;
        controller.answerConfirm(message.choice);
        return { ok: true };
      }
      case 'model': {
        if (message.name === null) {
          entry.answered = true;
          closeDialog(entry);
          return { ok: true };
        }
        const offered = entry.kind === 'model' ? entry.targets : [];
        // Only a target this dialog listed: an unknown name would become an ad-hoc profile, which
        // is for a typed `/model x` (#995).
        if (!offered.some(t => t.name === message.name)) {
          return { ok: false, error: 'name is not one this dialog offered' };
        }
        // The between-lines rule the pill follows: a line still preparing or queued was typed for
        // the model it would otherwise lose.
        const busy = switchRefusal('models');
        if (busy) return busy;
        entry.answered = true;
        closeDialog(entry);
        controller.pickModel(message.name);
        return { ok: true };
      }
      case 'session': {
        if (message.session === null) {
          entry.answered = true;
          closeDialog(entry);
          return { ok: true };
        }
        const offered = entry.kind === 'session' ? entry.entries : [];
        const picked = offered.find(e => sessionId(e.path) === message.session);
        // Only a file this dialog listed: a tab's id is never read as a path.
        if (!picked) return { ok: false, error: 'session is not one this dialog offered' };
        // The drawer may have opened it since this picker listed it.
        if (picked.path === controller.sessionPath) {
          return { ok: false, error: 'that session is the one open', conflict: true };
        }
        const busy = switchRefusal('sessions');
        if (busy) return busy;
        entry.answered = true;
        closeDialog(entry);
        resuming = true;
        void resume(picked)
          .catch((e: unknown) => {
            controller.append({ role: 'error', content: `resume failed: ${(e as Error).message}` });
          })
          .finally(() => {
            resuming = false;
            scheduleDrain();
          });
        return { ok: true };
      }
    }
  };

  const answer = (message: AnswerMessage): HandleResult | Promise<HandleResult> => {
    const entry = dialogs.get(message.id);
    if (!entry || entry.kind !== message.kind) {
      return { ok: false, error: `no open ${message.kind} dialog ${message.id}`, conflict: true };
    }
    if (
      (message.kind === 'approval' || message.kind === 'question') &&
      (message.images?.length ?? 0) > 0
    ) {
      return answerWithImages(message, entry);
    }
    return answerNow(message, entry);
  };

  const unsubscribeController = controller.subscribe(sync);
  const unsubscribeLive = controller.subscribeLive(change => {
    // No tab draws the estimate, and a `live` event per chunk resends the whole reply (#1387).
    if (change.type === 'usage') return;
    if (change.type === 'delta') {
      const scrubber = streamed[change.channel];
      // The offset the controller stamped says the chunk continues what the scrubber holds, in
      // O(1). Comparing the joined text against the scrubber's copy instead built and flattened two
      // whole copies of the reply per delta — hundreds a second, ~90MB of short-lived strings over
      // a 90KB reply, on the thread the turn itself is streaming on.
      const sameBlock = change.channel !== 'tool' || controller.live.tool?.name === streamedTool;
      if (sameBlock && change.at === scrubber.raw.length) {
        const out = scrubber.push(change.text);
        if (out) {
          emit({
            type: 'delta',
            channel: change.channel,
            text: out.text,
            ...(out.drop > 0 ? { drop: out.drop } : {}),
          });
        }
        return;
      }
    }
    if (syncing) liveHeld = true;
    else emitLive();
  });
  // Dialogs already open when the bridge is made are listed by the next snapshot, not replayed.
  for (const kind of ['approval', 'question', 'confirm'] as const) {
    const current = controller.getSnapshot()[kind];
    if (!current) continue;
    const entry = controllerDialog(kind, current);
    fromController[kind] = entry;
    dialogs.set(entry.id, entry);
  }

  const snapshotEvents = (): ServerEvent[] => [
    // Every snapshot event carries the newest seq, so a tab that reconnects with any seq it was
    // sent here is replayed exactly what came after the snapshot.
    helloEvent(lastSeq),
    // The conversation as chunks, all on that seq. A tab folds a snapshot aside until its closing
    // `live`, so one dropped halfway was never taken and is sent whole again on reconnect.
    ...conversationEvents(messages, () => lastSeq),
    stateEvent(lastSeq, state),
    catalogEvent(lastSeq, catalog),
    // The user's own lines, raw as the TUI's box holds them: a recalled one is sent again.
    historyEvent(lastSeq, history),
    ...[...dialogs.values()].map(d => dialogEvent(lastSeq, d.id, scrubbedDialog(d.dialog))),
    scrubbedLive(),
  ];

  const handleRaw = (message: ClientMessage): HandleResult | Promise<HandleResult> => {
    if (closed) return { ok: false, error: 'closed' };
    try {
      switch (message.type) {
        case 'submit': {
          // Left with the tab, as the TUI leaves it in the box: the resume replaces the
          // conversation it was typed against.
          if (resuming) return { ok: false, error: 'a session is still loading' };
          // Another tab switched the mode before this tab saw it: a prompt typed for agent must
          // not run as a shell command.
          if (message.mode !== undefined && message.mode !== controller.mode) {
            return {
              ok: false,
              error: `the mode is now ${controller.mode}, not ${message.mode}`,
              conflict: true,
            };
          }
          const named = message.images ?? [];
          if (named.length > 0 && controller.mode === 'shell') {
            return { ok: false, error: "can't attach an image in shell mode", conflict: true };
          }
          // Refused here as well as in the controller, so the line stays in the tab's box.
          const refusal = shellShortcutRefusal(message.text, controller.mode, named);
          if (refusal) return { ok: false, error: refusal, conflict: true };
          // Before anything awaits, like the pastes below, so two submits cannot take one upload.
          const taken = claimUploads(named);
          if ('error' in taken) return { ok: false, error: taken.error, conflict: true };
          // Before anything awaits, so two tabs' pastes can never be given the same number.
          const adopted = adoptPastes(pastes, message.text, message.pastes ?? []);
          pastes = adopted.pastes;
          void submitSafely(
            adopted.text,
            inputFrontEnd(taken.images, () => takeUploads(taken.ids)),
          ).finally(() => releaseUploads(taken.ids));
          return { ok: true };
        }
        case 'abort':
          // As the TUI's ctrl-c: an open approval is declined and a question dropped first. An
          // abort alone leaves the tool waiting on an answer, and the dialog up over a stopped turn.
          if (controller.approval) controller.answerApproval(false, { via: 'web' });
          if (controller.question) controller.answerQuestion(null);
          controller.abort();
          return { ok: true };
        case 'discard':
          for (const id of message.ids) uploads.delete(id);
          return { ok: true };
        case 'mode': {
          if (message.mode === controller.mode) return { ok: true };
          const busy = switchRefusal('modes');
          if (busy) return busy;
          controller.transition(message.mode);
          return { ok: true };
        }
        case 'model': {
          // A typed `/model x` reaches an ad-hoc model; a pill offers only the listed ones.
          if (!controller.modelTargets().some(t => t.name === message.name)) {
            return { ok: false, error: 'name is not one of the listed models' };
          }
          const busy = switchRefusal('models');
          if (busy) return busy;
          supersedePicker('model');
          controller.pickModel(message.name);
          return { ok: true };
        }
        case 'complete':
          return { ok: true, reply: completionReply(message.text) };
        case 'typing':
          // Sent once, on the edge into a prompt (`isWarmEdge`); the controller decides the rest.
          if (!resuming) controller.warm(message.text);
          return { ok: true };
        case 'sessions':
          return sessionsReply(message.scope, message.filter).then(
            (reply): HandleResult => ({ ok: true, reply }),
            (e: unknown): HandleResult => ({ ok: false, error: (e as Error).message }),
          );
        case 'resume': {
          const busy = switchRefusal('sessions');
          if (busy) return busy;
          return resumeById(message.scope, message.id);
        }
        case 'new': {
          // Its own message rather than a submitted `/new`, which mid-turn would be queued and
          // wipe the conversation whenever the turn ended. No echo: nobody typed `/new`.
          const busy = switchRefusal('conversations');
          if (busy) return busy;
          supersedePicker('session');
          clearUploads();
          controller.newConversation();
          return { ok: true };
        }
        case 'answer':
          return answer(message);
      }
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  };

  // An error can quote a path, as a resume's ENOENT does.
  const scrubResult = (result: HandleResult): HandleResult =>
    result.ok ? result : { ...result, error: scrubError(result.error, cwd()) };

  return {
    connect: afterSeq => {
      const covered =
        afterSeq !== undefined &&
        Number.isInteger(afterSeq) &&
        afterSeq >= droppedThrough &&
        afterSeq <= lastSeq;
      if (!covered) return snapshotEvents();
      return [...log.filter(e => e.seq > afterSeq), scrubbedLive()];
    },
    subscribe: listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    upload,
    resumeAtLaunch: async entry => {
      resuming = true;
      try {
        // Printed for this launch, so they stay, under the resumed rows.
        const notices = controller.messages;
        await loadSession(entry, rows => [...rows, ...notices]);
      } finally {
        resuming = false;
        scheduleDrain();
      }
    },
    handle: message => {
      const result = handleRaw(message);
      return result instanceof Promise ? result.then(scrubResult) : scrubResult(result);
    },
    close: () => {
      if (closed) return;
      supersedePicker('model');
      supersedePicker('session');
      closed = true;
      clearUploads();
      clearInterval(sweepTimer);
      unsubscribeController();
      unsubscribeLive();
      unsubscribeSession?.();
      unsubscribeSession = null;
      listeners.clear();
    },
  };
}
