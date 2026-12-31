import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createController } from '../controller.js';
import type { Session, SubmitOptions } from '../session.js';
import { newSessionPath, projectHistoryDir, writeSession } from '../store/sessions.js';
import { TRANSCRIPT_VERSION } from '../store/transcript.js';
import type { Config, Message, Mode, Profile } from '../types.js';
import { clearIdentity, setIdentity } from '../ui/identity.js';
import { compactThreshold } from '../agent/compaction.js';
import {
  createWebBridge,
  MAX_PENDING_UPLOADS,
  RESET_CHUNK_MESSAGES,
  WEB_HELP_KEYS,
} from './bridge.js';
import {
  MAX_LISTED_SESSIONS,
  sessionId,
  type ClientMessage,
  type ServerEvent,
} from './protocol.js';
import type * as PastedUrls from '../agent/pastedurls.js';

// The warmer's own dedupe and skips are warm.ts's tests; these check what reaches it (#998).
const warmer = vi.hoisted(() => ({ onEdge: vi.fn(), cancel: vi.fn() }));
vi.mock('../agent/warm.js', () => ({ createPrefixWarmer: () => warmer }));

// A pasted-link fetch that announces itself and waits for the test to let it finish.
const linkFetch = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock('../agent/pastedurls.js', async importOriginal => {
  const real = await importOriginal<typeof PastedUrls>();
  return {
    ...real,
    expandPastedUrls: async (...args: Parameters<typeof real.expandPastedUrls>) => {
      if (!linkFetch.gate) return real.expandPastedUrls(...args);
      args[1].onStart?.(1);
      await linkFetch.gate;
      return { blocks: ['<url href="stub">the page</url>'], notices: [], fetched: [] };
    },
  };
});

const user = (content: string): Message => ({ role: 'user', content });
const note = (content: string): Message => ({ role: 'system', content });
const profileOf = (model: string): Profile => ({
  model,
  baseURL: 'http://127.0.0.1:1/v1',
  apiKey: 'test',
});

type Turn = (text: string, opts: SubmitOptions) => Promise<Message[]>;

// The parts of a session the controller and the bridge read, with a subscribe the bridge follows.
function fakeSession() {
  const cfg = {
    autoApprove: 'off',
    models: ['local'],
    profiles: { default: profileOf('local'), other: profileOf('other-model') },
  } as unknown as Config;
  const listeners = new Set<() => void>();
  let turn: Turn = async (text, opts) => {
    opts.onTurnStart?.();
    const bubble = user(opts.display ?? text);
    opts.events?.onMessage?.(bubble);
    opts.onTurnEnd?.();
    return [bubble];
  };
  const session = {
    profile: 'default',
    bundle: { cwd: '/repo/app', skills: [], fileIndex: [] },
    config: cfg,
    shrink: { sheds: 0, folds: 0 },
    lists: { agent: [], plan: [], chat: [], basic: [], minimal: [], grind: [] },
    getSnapshot: () => ({ config: cfg }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set turn(next: Turn) {
      turn = next;
    },
    submit: vi.fn((text: string, opts: SubmitOptions) => turn(text, opts)),
    mcp: { call: vi.fn(), commands: [], list: vi.fn(() => '') },
    updateBundle: vi.fn(),
    switchSide: vi.fn(),
    loadHistory: vi.fn(),
    reset: vi.fn(),
    addProfile: vi.fn(),
    setProfile: vi.fn(async (name: string): Promise<Message[]> => {
      session.profile = name;
      for (const l of listeners) l();
      return [];
    }),
  };
  return session;
}

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'reika-bridge-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function setup(mode: Mode = 'agent', opts: Parameters<typeof createWebBridge>[1] = {}) {
  const controller = createController({
    mode,
    remember: vi.fn(),
    historyRoot: root,
    now: () => 1000,
  });
  const session = fakeSession();
  controller.attachSession(session as unknown as Session, 'default');
  controller.setStatus('idle');
  const bridge = createWebBridge(controller, { now: () => 1000, ...opts });
  const events: ServerEvent[] = [];
  bridge.subscribe(e => events.push(e));
  return { controller, session, bridge, events };
}

const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
const types = (events: ServerEvent[]) => events.map(e => e.type);
const committed = (events: ServerEvent[]) => events.filter(e => 'seq' in e);
const lastLive = (events: ServerEvent[]) => {
  const live = events.filter(e => e.type === 'live').at(-1);
  if (live?.type !== 'live') throw new Error('no live event');
  return live.live;
};
const dialogs = (events: ServerEvent[]) => events.flatMap(e => (e.type === 'dialog' ? [e] : []));
const resolved = (events: ServerEvent[]) =>
  events.flatMap(e => (e.type === 'resolved' ? [{ id: e.id, outcome: e.outcome }] : []));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => (resolve = r));
  return { promise, resolve };
}

describe('connect', () => {
  it('sends a fresh tab hello, reset, state, catalog, history and live, all at the newest seq', () => {
    const { bridge } = setup();
    const events = bridge.connect();
    expect(types(events)).toEqual(['hello', 'reset', 'state', 'catalog', 'history', 'live']);
    expect(committed(events).map(e => (e as { seq: number }).seq)).toEqual([0, 0, 0, 0, 0]);
    expect(events[2]).toMatchObject({ state: { mode: 'agent', status: 'idle', model: 'local' } });
  });
});

describe('committed events', () => {
  it('sends appended rows as messages, in order and numbered from one', () => {
    const { controller, events } = setup();
    controller.append(user('a'), note('b'));
    controller.append(note('c'));
    expect(events).toEqual([
      { type: 'message', seq: 1, message: user('a') },
      { type: 'message', seq: 2, message: note('b') },
      { type: 'message', seq: 3, message: note('c') },
    ]);
  });

  it('redraws a long conversation in chunks: the reset first, then a messages event each', () => {
    const { controller, events } = setup();
    controller.append(user('seed'));
    const all = Array.from({ length: RESET_CHUNK_MESSAGES * 2 + 3 }, (_, i) => user(`m${i}`));
    events.length = 0;
    controller.replace(all);
    expect(types(events)).toEqual(['reset', 'messages', 'messages']);
    // Each chunk on its own seq, so the log replays the conversation from any chunk a tab took.
    expect(committed(events).map(e => (e as { seq: number }).seq)).toEqual([2, 3, 4]);
    const sent = events.flatMap(e =>
      e.type === 'reset' || e.type === 'messages' ? e.messages : [],
    );
    expect(sent).toEqual(all);
    // Every chunk but the last says another follows, so a tab swaps the conversation in once.
    expect(events.map(e => 'more' in e && e.more)).toEqual([true, true, false]);
    expect((events[0] as { messages: unknown[] }).messages).toHaveLength(RESET_CHUNK_MESSAGES);
  });

  it('sends rows that fill an empty transcript in chunks', () => {
    const { controller, events } = setup();
    controller.append(user('seed'));
    const all = Array.from({ length: RESET_CHUNK_MESSAGES * 2 }, (_, i) => user(`m${i}`));
    events.length = 0;
    controller.replace([]);
    controller.replace(all);
    expect(types(events)).toEqual(['reset', 'reset', 'messages']);
  });

  it('sends a block of rows added mid-conversation as rows, not as another conversation', () => {
    const { controller, events } = setup();
    controller.append(user('seed'));
    const added = Array.from({ length: RESET_CHUNK_MESSAGES + 5 }, (_, i) => note(`n${i}`));
    events.length = 0;
    controller.replace([...controller.messages, ...added]);
    expect(new Set(types(events))).toEqual(new Set(['message']));
  });

  it('sends the rest of a chunked redraw to a tab that reconnects midway through it', () => {
    const { controller, bridge, events } = setup();
    controller.append(user('seed'));
    events.length = 0;
    const all = Array.from({ length: RESET_CHUNK_MESSAGES + 2 }, (_, i) => user(`m${i}`));
    controller.replace(all);
    const [reset, rest] = committed(events) as { seq: number; messages?: unknown[] }[];
    // A tab that took the reset and dropped before the next chunk is sent just what follows.
    expect(types(bridge.connect(reset!.seq))).toEqual(['messages', 'live']);
    expect((bridge.connect(reset!.seq)[0] as { messages: unknown[] }).messages).toEqual(
      rest!.messages,
    );
  });

  it('chunks a snapshot too, all on its own seq', () => {
    const { controller, bridge } = setup();
    controller.replace(Array.from({ length: RESET_CHUNK_MESSAGES + 2 }, (_, i) => user(`m${i}`)));
    const snapshot = bridge.connect();
    expect(types(snapshot)).toEqual([
      'hello',
      'reset',
      'messages',
      'state',
      'catalog',
      'history',
      'live',
    ]);
    const seqs = committed(snapshot).map(e => (e as { seq: number }).seq);
    expect(new Set(seqs).size).toBe(1);
  });

  it('sends one reset for /new, a switch across the chat boundary and a replace', async () => {
    const { controller, bridge, events } = setup();
    controller.append(user('a'));
    events.length = 0;
    bridge.handle({ type: 'submit', text: '/new' });
    await flush();
    expect(types(events).filter(t => t === 'reset')).toHaveLength(1);
    expect(events.find(e => e.type === 'message')).toBeUndefined();

    events.length = 0;
    controller.transition('chat');
    expect(types(events).filter(t => t !== 'live')).toEqual(['reset', 'state']);

    controller.append(user('in chat'));
    events.length = 0;
    controller.replace([note('fresh')]);
    expect(events).toEqual([{ type: 'reset', seq: expect.any(Number), messages: [note('fresh')] }]);
  });

  it("/help lists the page's keys, not the terminal's", async () => {
    const { bridge, events } = setup();
    bridge.handle({ type: 'submit', text: '/help' });
    await flush();
    const help = events.flatMap(e =>
      e.type === 'message' && e.message.role === 'system' ? [e.message.content] : [],
    );
    expect(help).toHaveLength(1);
    for (const row of WEB_HELP_KEYS) expect(help[0]).toContain(row);
    expect(help[0]).not.toContain('ctrl-v');
    expect(help[0]).not.toContain('cycle mode');
  });

  it('sends state once when it changes and not for an unrelated change', () => {
    const { controller, events } = setup();
    controller.setStatus('busy');
    expect(types(events)).toEqual(['state']);
    events.length = 0;
    void controller.openConfirm({ title: 't', subtitle: 's', details: [], options: ['a'] });
    expect(types(events)).toEqual(['dialog']);
  });

  it('sends state and the model list for a change only the session reports', async () => {
    const { session, events } = setup();
    await session.setProfile('other');
    expect(events).toEqual([
      expect.objectContaining({
        type: 'state',
        state: expect.objectContaining({ model: 'other-model', profile: 'other' }),
      }),
      expect.objectContaining({
        type: 'catalog',
        catalog: {
          hints: expect.objectContaining({ model: '[name]' }),
          models: expect.arrayContaining([
            expect.objectContaining({ name: 'other', active: true }),
          ]),
        },
      }),
    ]);
  });

  it('follows a session that boots after the bridge was made', async () => {
    const controller = createController({ mode: 'agent', remember: vi.fn(), historyRoot: root });
    const bridge = createWebBridge(controller);
    const events: ServerEvent[] = [];
    bridge.subscribe(e => events.push(e));
    const session = fakeSession();
    controller.attachSession(session as unknown as Session, 'default');
    controller.setStatus('idle');
    const states = () => events.filter(e => e.type === 'state');
    expect(states().at(-1)).toMatchObject({ state: { model: 'local' } });
    await session.setProfile('other');
    expect(states().at(-1)).toMatchObject({ state: { model: 'other-model' } });
  });
});

describe('replay', () => {
  it('sends a reconnecting tab exactly what it missed, then live', () => {
    const { controller, bridge } = setup();
    controller.append(user('a'));
    controller.append(user('b'));
    controller.append(user('c'));
    const replay = bridge.connect(1);
    expect(replay).toEqual([
      { type: 'message', seq: 2, message: user('b') },
      { type: 'message', seq: 3, message: user('c') },
      { type: 'live', live: expect.any(Object), now: 1000 },
    ]);
  });

  it('lets a tab reconnect after a snapshot with no duplicates', () => {
    const { controller, bridge } = setup();
    controller.append(user('a'));
    const snapshot = bridge.connect();
    const seen = (snapshot[0] as { seq: number }).seq;
    controller.append(user('b'));
    expect(bridge.connect(seen)).toEqual([
      { type: 'message', seq: seen + 1, message: user('b') },
      { type: 'live', live: expect.any(Object), now: 1000 },
    ]);
  });

  it('sends a snapshot for a seq the bounded log no longer covers', () => {
    const { controller, bridge } = setup('agent', { maxLogEvents: 2 });
    for (const t of ['a', 'b', 'c', 'd']) controller.append(user(t));
    expect(types(bridge.connect(1))).toEqual([
      'hello',
      'reset',
      'state',
      'catalog',
      'history',
      'live',
    ]);
    expect(types(bridge.connect(2))).toEqual(['message', 'message', 'live']);
    expect(types(bridge.connect(99))).toEqual([
      'hello',
      'reset',
      'state',
      'catalog',
      'history',
      'live',
    ]);
  });

  it('sends only live to a tab that is up to date', () => {
    const { controller, bridge } = setup();
    controller.append(user('a'));
    expect(types(bridge.connect(1))).toEqual(['live']);
  });
});

describe('controller dialogs', () => {
  const request = { tool: 'bash', subject: 'Run', preview: 'ls' };

  it('opens an approval, lists it on connect, and answers it', () => {
    const { controller, bridge, events } = setup();
    const answered = controller.requestApproval(request);
    const [opened] = dialogs(events);
    expect(opened).toMatchObject({ id: 'd1', dialog: { kind: 'approval', preview: 'ls' } });
    expect(types(bridge.connect())).toEqual([
      'hello',
      'reset',
      'state',
      'catalog',
      'history',
      'dialog',
      'live',
    ]);

    expect(
      bridge.handle({ type: 'answer', id: 'd1', kind: 'approval', answer: true, always: true }),
    ).toEqual({ ok: true });
    expect(resolved(events)).toEqual([{ id: 'd1', outcome: 'answered' }]);
    expect(controller.getSnapshot().sessionAutoApprove).toBe(true);
    expect(types(bridge.connect())).not.toContain('dialog');
    return expect(answered).resolves.toBe(true);
  });

  it('refuses a wrong id or kind as a conflict and changes nothing', () => {
    const { controller, bridge } = setup();
    void controller.requestApproval(request);
    expect(
      bridge.handle({ type: 'answer', id: 'd9', kind: 'approval', answer: true }),
    ).toMatchObject({ ok: false, conflict: true });
    expect(
      bridge.handle({ type: 'answer', id: 'd1', kind: 'question', answer: null }),
    ).toMatchObject({ ok: false, conflict: true });
    expect(controller.approval).toEqual(request);
  });

  it('calls an approval resolved elsewhere cancelled, and a late answer a conflict', () => {
    const { controller, bridge, events } = setup();
    void controller.requestApproval(request);
    controller.answerApproval(false);
    expect(resolved(events)).toEqual([{ id: 'd1', outcome: 'cancelled' }]);
    expect(
      bridge.handle({ type: 'answer', id: 'd1', kind: 'approval', answer: true }),
    ).toMatchObject({ conflict: true });
  });

  it('answers a question, or calls it cancelled when closed elsewhere', async () => {
    const { controller, bridge, events } = setup();
    const asked = controller.openQuestion({ question: 'Which?', options: [{ label: 'A' }] });
    expect(dialogs(events)[0]).toMatchObject({
      id: 'd1',
      dialog: { kind: 'question', question: 'Which?' },
    });
    bridge.handle({ type: 'answer', id: 'd1', kind: 'question', answer: { text: 'A', index: 0 } });
    await expect(asked).resolves.toEqual({ text: 'A', index: 0 });

    void controller.openQuestion({ question: 'Again?', options: [] });
    controller.answerQuestion(null);
    expect(resolved(events)).toEqual([
      { id: 'd1', outcome: 'answered' },
      { id: 'd2', outcome: 'cancelled' },
    ]);
  });

  it("carries ask's initial row, 0 for a confirm the controller opened, and checks the choice", async () => {
    const { controller, bridge, events } = setup();
    bridge.handle({ type: 'submit', text: '/approvals' });
    await flush();
    const [toggle] = dialogs(events);
    expect(toggle.dialog).toMatchObject({
      kind: 'confirm',
      options: ['on', 'off', 'Cancel'],
      initial: 1,
    });
    expect(bridge.handle({ type: 'answer', id: toggle.id, kind: 'confirm', choice: 3 })).toEqual({
      ok: false,
      error: expect.any(String),
    });
    expect(bridge.handle({ type: 'answer', id: toggle.id, kind: 'confirm', choice: 0 })).toEqual({
      ok: true,
    });
    await flush();
    expect(controller.getSnapshot().sessionAutoApprove).toBe(true);

    const own = controller.openConfirm({
      title: 't',
      subtitle: 's',
      details: [],
      options: ['a', 'b'],
    });
    const [, second] = dialogs(events);
    expect(second.dialog).toMatchObject({ kind: 'confirm', initial: 0 });
    expect(
      bridge.handle({ type: 'answer', id: second.id, kind: 'confirm', choice: 'abort' }),
    ).toEqual({ ok: true });
    await expect(own).resolves.toBe('abort');
    expect(resolved(events).at(-1)).toEqual({ id: second.id, outcome: 'answered' });
  });
});

describe('pickers', () => {
  it('opens a model picker for a bare /model and picks, or dismisses, through it', async () => {
    const { controller, session, bridge, events } = setup();
    bridge.handle({ type: 'submit', text: '/model' });
    await flush();
    const [picker] = dialogs(events);
    expect(picker.dialog).toMatchObject({ kind: 'model' });
    expect(bridge.handle({ type: 'answer', id: picker.id, kind: 'model', name: 'other' })).toEqual({
      ok: true,
    });
    expect(session.setProfile).toHaveBeenCalledWith('other');
    expect(resolved(events)).toEqual([{ id: picker.id, outcome: 'answered' }]);

    bridge.handle({ type: 'submit', text: '/model' });
    await flush();
    const second = dialogs(events)[1];
    bridge.handle({ type: 'answer', id: second.id, kind: 'model', name: null });
    expect(session.setProfile).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().messages.at(-1)).toMatchObject({ content: '/model' });
  });

  it('takes only a model the picker offered, and not while a turn runs (#995)', async () => {
    const { controller, session, bridge, events } = setup();
    bridge.handle({ type: 'submit', text: '/model' });
    await flush();
    const [picker] = dialogs(events);
    for (const name of ['anything', '']) {
      expect(bridge.handle({ type: 'answer', id: picker.id, kind: 'model', name })).toEqual({
        ok: false,
        error: 'name is not one this dialog offered',
      });
    }
    controller.setStatus('busy');
    expect(
      bridge.handle({ type: 'answer', id: picker.id, kind: 'model', name: 'other' }),
    ).toMatchObject({ ok: false, conflict: true });

    expect(session.setProfile).not.toHaveBeenCalled();
    expect(session.addProfile).not.toHaveBeenCalled();
    expect(resolved(events)).toEqual([]);

    controller.setStatus('idle');
    expect(bridge.handle({ type: 'answer', id: picker.id, kind: 'model', name: 'other' })).toEqual({
      ok: true,
    });
    expect(session.setProfile).toHaveBeenCalledWith('other');
  });

  it('takes a model only between lines, as the pill does: not with a line queued', async () => {
    const { bridge, controller, session, events } = setup();
    bridge.handle({ type: 'submit', text: '/model' });
    await flush();
    const picker = dialogs(events).at(-1)!;
    controller.enqueue({ content: 'queued', answers: {} });
    expect(
      bridge.handle({ type: 'answer', id: picker.id, kind: 'model', name: 'other' }),
    ).toMatchObject({ ok: false, conflict: true });
    expect(session.setProfile).not.toHaveBeenCalled();
  });

  it('cancels a picker superseded by a new one of the same kind', async () => {
    const { bridge, events } = setup();
    bridge.handle({ type: 'submit', text: '/model' });
    await flush();
    bridge.handle({ type: 'submit', text: '/model' });
    await flush();
    expect(resolved(events)).toEqual([{ id: 'd1', outcome: 'cancelled' }]);
    expect(dialogs(events).map(d => d.id)).toEqual(['d1', 'd2']);
  });

  it('loads only a session the dialog offered, ending in a reset', async () => {
    const path = newSessionPath(projectHistoryDir('/repo/app', root), new Date(), 'saved');
    const turns = [user('fix the parser'), { role: 'assistant', content: 'done' } as Message];
    await writeSession(
      path,
      { agent: turns, chat: [], basic: [] },
      {
        version: TRANSCRIPT_VERSION,
        savedAt: new Date().toISOString(),
        model: 'local',
        baseURL: 'http://127.0.0.1:1/v1',
        cwd: '/repo/app',
        messageCount: turns.length,
        mode: 'agent',
      },
    );
    const { controller, bridge, events } = setup();
    bridge.handle({ type: 'submit', text: '/resume' });
    // Listing reads the history directory.
    await vi.waitFor(() => expect(dialogs(events)).toHaveLength(1));
    const [picker] = dialogs(events);
    expect(picker.dialog).toMatchObject({
      kind: 'session',
      entries: [expect.objectContaining({ id: sessionId(path) })],
    });
    expect(JSON.stringify(picker.dialog)).not.toContain(path);

    expect(
      bridge.handle({ type: 'answer', id: picker.id, kind: 'session', session: 'other.jsonl' }),
    ).toEqual({ ok: false, error: expect.any(String) });
    expect(
      bridge.handle({ type: 'answer', id: picker.id, kind: 'session', session: sessionId(path) }),
    ).toEqual({ ok: true });
    // The TUI leaves a prompt in the box while a resume loads; a tab keeps it the same way.
    expect(bridge.handle({ type: 'submit', text: 'too soon' })).toMatchObject({ ok: false });
    await vi.waitFor(() => expect(types(events)).toContain('reset'));
    expect(controller.messages.slice(0, 2)).toEqual(turns);
  });

  it('refuses a resume while a line is prepared, queued or asked about, or a turn runs (#1004)', async () => {
    const path = newSessionPath(projectHistoryDir('/repo/app', root), new Date(), 'saved');
    const turns = [user('fix the parser'), { role: 'assistant', content: 'done' } as Message];
    await writeSession(
      path,
      { agent: turns, chat: [], basic: [] },
      {
        version: TRANSCRIPT_VERSION,
        savedAt: new Date().toISOString(),
        model: 'local',
        baseURL: 'http://127.0.0.1:1/v1',
        cwd: '/repo/app',
        messageCount: turns.length,
        mode: 'agent',
      },
    );
    const { controller, session, bridge, events } = setup();
    bridge.handle({ type: 'submit', text: '/resume' });
    await vi.waitFor(() => expect(dialogs(events)).toHaveLength(1));
    const [picker] = dialogs(events);
    const pick = () =>
      bridge.handle({ type: 'answer', id: picker.id, kind: 'session', session: sessionId(path) });
    const refused = { ok: false, conflict: true };

    // A line held before its turn starts: preparing, with the status still idle.
    const gate = deferred();
    session.turn = async (text, opts) => {
      await gate.promise;
      opts.onTurnStart?.();
      opts.events?.onMessage?.(user(text));
      opts.onTurnEnd?.();
      return [];
    };
    bridge.handle({ type: 'submit', text: 'first' });
    await flush();
    expect(controller.getSnapshot()).toMatchObject({ status: 'idle', preparing: true });
    expect(pick()).toMatchObject(refused);
    gate.resolve();
    await vi.waitFor(() => expect(controller.getSnapshot().preparing).toBe(false));

    controller.setStatus('busy');
    expect(pick()).toMatchObject(refused);
    controller.setStatus('idle');

    const asked = controller.openConfirm({
      title: 't',
      subtitle: 's',
      details: [],
      options: ['a'],
    });
    expect(pick()).toMatchObject(refused);
    controller.answerConfirm(0);
    await asked;

    controller.enqueue({ content: 'later', answers: {} });
    expect(pick()).toMatchObject(refused);
    expect(types(events)).not.toContain('reset');
    // The picker stays open for a resume once the session is between prompts again.
    expect(resolved(events).some(r => r.id === picker.id)).toBe(false);
  });

  it('reports a failed load in the scrollback', async () => {
    const path = newSessionPath(projectHistoryDir('/repo/app', root), new Date(), 'saved');
    await writeSession(
      path,
      { agent: [user('x')], chat: [], basic: [] },
      {
        version: TRANSCRIPT_VERSION,
        savedAt: new Date().toISOString(),
        model: 'local',
        baseURL: 'http://127.0.0.1:1/v1',
        cwd: '/repo/app',
        messageCount: 1,
        mode: 'agent',
      },
    );
    const { controller, bridge, events } = setup();
    bridge.handle({ type: 'submit', text: '/resume' });
    // Listing reads the history directory.
    await vi.waitFor(() => expect(dialogs(events)).toHaveLength(1));
    const [picker] = dialogs(events);
    await rm(path);
    bridge.handle({ type: 'answer', id: picker.id, kind: 'session', session: sessionId(path) });
    await vi.waitFor(() =>
      expect(controller.messages.at(-1)).toMatchObject({
        role: 'error',
        content: expect.stringMatching(/^resume failed: /),
      }),
    );
  });
});

describe('history drawer', () => {
  const project = () => projectHistoryDir('/repo/app', root);
  // A session file whose title is its first prompt, saved `ago` ms before now.
  async function saved(dir: string, stem: string, prompt: string, ago = 0): Promise<string> {
    const path = newSessionPath(dir, new Date(), stem);
    const turns = [user(prompt), { role: 'assistant', content: 'done' } as Message];
    await writeSession(
      path,
      { agent: turns, chat: [], basic: [] },
      {
        version: TRANSCRIPT_VERSION,
        savedAt: new Date(Date.now() - ago).toISOString(),
        model: 'local',
        baseURL: 'http://127.0.0.1:1/v1',
        cwd: '/repo/app',
        messageCount: turns.length,
        mode: 'agent',
      },
    );
    return path;
  }
  const list = async (bridge: ReturnType<typeof setup>['bridge'], filter?: string) => {
    const result = await bridge.handle({
      type: 'sessions',
      scope: 'project',
      ...(filter !== undefined ? { filter } : {}),
    });
    if (!result.ok || !result.reply || !('scope' in result.reply)) throw new Error('no list');
    return result.reply;
  };
  const resumeTo = (bridge: ReturnType<typeof setup>['bridge'], id: string) =>
    Promise.resolve(bridge.handle({ type: 'resume', scope: 'project', id }));

  it('lists the project newest first by id, while busy, with no root fallback or paths', async () => {
    await saved(project(), 'older', 'fix the parser', 60_000);
    await saved(project(), 'newer', 'rename foo to bar');
    const { controller, bridge } = setup();
    controller.setStatus('busy');
    const reply = await list(bridge);
    expect(reply).toMatchObject({ scope: 'project', total: 2, autosave: false });
    expect(reply.entries.map(e => [e.id, e.title])).toEqual([
      ['newer.jsonl', 'rename foo to bar'],
      ['older.jsonl', 'fix the parser'],
    ]);
    expect(JSON.stringify(reply)).not.toContain(root);

    // An empty project lists nothing, where `/resume` would offer the /save files.
    await rm(project(), { recursive: true });
    await saved(root, 'manual', 'a save');
    expect(await list(bridge)).toMatchObject({ entries: [], total: 0 });
    const roots = await bridge.handle({ type: 'sessions', scope: 'root' });
    expect(roots).toMatchObject({ ok: true, reply: { entries: [{ id: 'manual.jsonl' }] } });
  });

  it('filters titles on the server and caps the list, counting every match', async () => {
    for (let i = 0; i < MAX_LISTED_SESSIONS + 3; i++) {
      await saved(project(), `s${String(i).padStart(3, '0')}`, i % 2 ? 'Parser work' : 'other', i);
    }
    const { bridge } = setup();
    const all = await list(bridge);
    expect(all.entries).toHaveLength(MAX_LISTED_SESSIONS);
    expect(all.total).toBe(MAX_LISTED_SESSIONS + 3);
    const parser = await list(bridge, '  parser ');
    expect(parser.total).toBe(Math.floor((MAX_LISTED_SESSIONS + 3) / 2));
    expect(parser.entries.every(e => e.title === 'Parser work')).toBe(true);
  });

  it('resumes by id from a fresh list, then marks it current and refuses it again', async () => {
    await saved(project(), 'a', 'fix the parser');
    const { controller, bridge, events } = setup();
    expect(await resumeTo(bridge, 'a.jsonl')).toEqual({ ok: true });
    expect(controller.messages[0]).toMatchObject({ content: 'fix the parser' });
    const state = events.filter(e => e.type === 'state').at(-1);
    expect(state).toMatchObject({ state: { session: 'a.jsonl' } });
    expect((await list(bridge)).entries).toEqual([
      expect.objectContaining({ id: 'a.jsonl', current: true }),
    ]);
    expect(await resumeTo(bridge, 'a.jsonl')).toMatchObject({ ok: false, conflict: true });
  });

  it('finds a session by file name when the scope covers several directories (#1426)', async () => {
    const one = await saved(projectHistoryDir('/repo/one', root), 'a', 'from one');
    const two = await saved(projectHistoryDir('/repo/two', root), 'b', 'from two');
    const { controller, bridge } = setup();
    const listed = [one, two].map((path, i) => ({
      path,
      title: i === 0 ? 'from one' : 'from two',
      savedAt: '2026-09-22T00:00:00.000Z',
      messageCount: 2,
    }));
    vi.spyOn(controller, 'sessionList').mockResolvedValue(listed);

    expect((await list(bridge)).entries.map(e => e.id)).toEqual(['a.jsonl', 'b.jsonl']);
    expect(await resumeTo(bridge, 'b.jsonl')).toEqual({ ok: true });
    expect(controller.messages[0]).toMatchObject({ content: 'from two' });
  });

  it('sends a resumed conversation once, never the empty one the controller loads it into', async () => {
    await saved(project(), 'a', 'fix the parser');
    const { controller, bridge, events } = setup();
    controller.append(user('old'));
    events.length = 0;
    expect(await resumeTo(bridge, 'a.jsonl')).toEqual({ ok: true });
    const resets = events.filter(e => e.type === 'reset');
    expect(resets).toHaveLength(1);
    expect(resets[0]!.messages[0]).toMatchObject({ content: 'fix the parser' });
    expect(types(events)).not.toContain('message');
  });

  it('opens a listed session without listing again, and lists again for one deleted since', async () => {
    await saved(project(), 'a', 'one');
    const gone = await saved(project(), 'b', 'two');
    const { controller, bridge } = setup();
    await list(bridge);
    const listing = vi.spyOn(controller, 'sessionList');
    expect(await resumeTo(bridge, 'a.jsonl')).toEqual({ ok: true });
    expect(listing).not.toHaveBeenCalled();
    await rm(gone);
    expect(await resumeTo(bridge, 'b.jsonl')).toMatchObject({ ok: false, conflict: true });
    expect(listing).toHaveBeenCalledTimes(1);
  });

  it('refuses an id the fresh list does not hold, and reads nothing', async () => {
    const path = await saved(project(), 'gone', 'x');
    const { controller, bridge, events } = setup();
    await rm(path);
    expect(await resumeTo(bridge, 'gone.jsonl')).toMatchObject({ ok: false, conflict: true });
    expect(await resumeTo(bridge, 'never.jsonl')).toMatchObject({ ok: false, conflict: true });
    expect(types(events)).not.toContain('reset');
    expect(controller.messages.some(m => m.role === 'error')).toBe(false);
  });

  it('loads exactly one of two resumes sent together', async () => {
    await saved(project(), 'a', 'first');
    await saved(project(), 'b', 'second');
    const { controller, bridge } = setup();
    const [one, two] = await Promise.all([
      resumeTo(bridge, 'a.jsonl'),
      resumeTo(bridge, 'b.jsonl'),
    ]);
    expect(one).toEqual({ ok: true });
    expect(two).toMatchObject({ ok: false, conflict: true });
    expect(controller.messages.filter(m => m.role === 'user').map(m => m.content)).toEqual([
      'first',
    ]);
  });

  it('refuses a resume or a new conversation unless between prompts', async () => {
    await saved(project(), 'a', 'x');
    const { controller, bridge, events } = setup();
    const refused = { ok: false, conflict: true };

    controller.setStatus('busy');
    expect(await resumeTo(bridge, 'a.jsonl')).toMatchObject(refused);
    expect(bridge.handle({ type: 'new' })).toMatchObject(refused);
    controller.setStatus('idle');

    const asked = controller.openConfirm({
      title: 't',
      subtitle: 's',
      details: [],
      options: ['a'],
    });
    expect(await resumeTo(bridge, 'a.jsonl')).toMatchObject(refused);
    expect(bridge.handle({ type: 'new' })).toMatchObject(refused);
    controller.answerConfirm(0);
    await asked;

    controller.enqueue({ content: 'later', answers: {} });
    expect(await resumeTo(bridge, 'a.jsonl')).toMatchObject(refused);
    expect(bridge.handle({ type: 'new' })).toMatchObject(refused);
    expect(types(events)).not.toContain('reset');
    // Refused rather than queued: no `/new` echo and no resumed rows, now or after the replay.
    await flush();
    const contents = controller.messages.map(m => ('content' in m ? m.content : ''));
    expect(contents).not.toContain('/new');
    expect(contents).not.toContain('x');
  });

  it('starts a new conversation with an empty transcript, closing an open /resume picker', async () => {
    await saved(project(), 'a', 'x');
    const { controller, bridge, events } = setup();
    bridge.handle({ type: 'submit', text: '/resume' });
    await vi.waitFor(() => expect(dialogs(events)).toHaveLength(1));
    const [picker] = dialogs(events);
    expect(bridge.handle({ type: 'new' })).toEqual({ ok: true });
    expect(resolved(events)).toContainEqual({ id: picker.id, outcome: 'cancelled' });
    expect(controller.messages).toEqual([]);
    expect(events.filter(e => e.type === 'reset').at(-1)).toMatchObject({ messages: [] });
    expect(controller.getSnapshot().history).toEqual(['/resume']);
  });

  it('closes an open /resume picker on a drawer resume, and refuses its pick of the open session', async () => {
    await saved(project(), 'a', 'first');
    const b = await saved(project(), 'b', 'second');
    const { bridge, events } = setup();
    bridge.handle({ type: 'submit', text: '/resume' });
    await vi.waitFor(() => expect(dialogs(events)).toHaveLength(1));
    const [stale] = dialogs(events);
    expect(await resumeTo(bridge, 'b.jsonl')).toEqual({ ok: true });
    expect(resolved(events)).toContainEqual({ id: stale.id, outcome: 'cancelled' });

    // A picker listed before the drawer opened `b` must not open it a second time.
    bridge.handle({ type: 'submit', text: '/resume all' });
    await vi.waitFor(() => expect(dialogs(events)).toHaveLength(2));
    const picker = dialogs(events)[1];
    const offered = picker.dialog.kind === 'session' ? picker.dialog.entries : [];
    expect(offered.some(e => e.id === sessionId(b))).toBe(false);
  });
});

describe('live', () => {
  it('sends a tab only the new text while a token estimate moves with every chunk (#1387)', async () => {
    const { session, bridge, events } = setup();
    const gate = deferred();
    const streamedAll = deferred();
    const chunks = Array.from({ length: 200 }, (_, i) => `word${i} `);
    session.turn = async (text, opts) => {
      opts.onTurnStart?.();
      const ev = opts.events!;
      ev.onMessage!(user(text));
      ev.onPhase!('thinking');
      events.length = 0;
      ev.onLiveUsage!({ promptTokens: 9, completionTokens: 0 });
      chunks.forEach((chunk, i) => {
        ev.onContentDelta!(chunk);
        ev.onLiveUsage!({ promptTokens: 9, completionTokens: i + 1 });
      });
      ev.onLiveUsage!(undefined);
      ev.onUsage!({ promptTokens: 10, completionTokens: 200 });
      streamedAll.resolve();
      await gate.promise;
      opts.onTurnEnd?.();
      return [];
    };
    bridge.handle({ type: 'submit', text: 'go' });
    await streamedAll.promise;
    expect(types(events).filter(t => t === 'live')).toEqual([]);
    const streamed = events.flatMap(e => (e.type === 'delta' ? [e.text] : [])).join('');
    expect(streamed).toBe(chunks.join(''));
    // The real count still reaches the tab, and one that connects now gets the text whole.
    const state = events.filter(e => e.type === 'state').at(-1);
    expect(state).toMatchObject({ state: { usage: { promptTokens: 10, completionTokens: 200 } } });
    const joined = lastLive(bridge.connect());
    expect(joined.content).toBe(chunks.join(''));
    expect(joined).not.toHaveProperty('usage');
    gate.resolve();
    await flush();
  });

  it('streams a turn: deltas, live for the rest, and clears at commits and turn end', async () => {
    const { session, bridge, events } = setup();
    const gate = deferred();
    const steps = [{ n: 1, text: 'edit', paths: [], commands: [], snippets: [], done: false }];
    session.turn = async (text, opts) => {
      opts.onTurnStart?.();
      const ev = opts.events!;
      ev.onMessage!(user(text));
      ev.onPhase!('thinking');
      ev.onReasoningDelta!('let me ');
      ev.onReasoningDelta!('see ');
      ev.onContentDelta!('Hi ');
      ev.onPlanProgress!(steps as never);
      await gate.promise;
      ev.onMessage!({ role: 'assistant', content: 'Hi' });
      ev.onToolStart!('bash');
      ev.onToolProgress!('out\n', 'bash');
      ev.onToolProgress!('put\n', 'bash');
      ev.onToolProgress!('x\n', 'grep');
      ev.onMessage!({ role: 'tool', callId: 'c1', summary: 'Ran: ls' });
      opts.onTurnEnd?.();
      return [];
    };
    bridge.handle({ type: 'submit', text: 'go' });
    await flush();
    expect(events.filter(e => e.type === 'delta')).toEqual([
      { type: 'delta', channel: 'reasoning', text: 'let me ' },
      { type: 'delta', channel: 'reasoning', text: 'see ' },
      { type: 'delta', channel: 'content', text: 'Hi ' },
    ]);
    const mid = bridge.connect().at(-1);
    expect(mid).toMatchObject({
      type: 'live',
      live: { phase: 'thinking', reasoning: 'let me see ', content: 'Hi ' },
    });
    // The loop mutates its array in place.
    steps[0].done = true;
    expect(lastLive(bridge.connect()).plan).toEqual([expect.objectContaining({ done: false })]);

    events.length = 0;
    gate.resolve();
    await flush();
    const lives = events.flatMap(e => (e.type === 'live' ? [e.live] : []));
    expect(lives[0]).toMatchObject({ content: '', reasoning: '' });
    expect(lives[1]).toMatchObject({ pending: { name: 'bash', since: 1000 } });
    expect(lives[2]).toMatchObject({ tool: { name: 'bash', output: 'out\n' } });
    expect(events).toContainEqual({ type: 'delta', channel: 'tool', text: 'put\n' });
    expect(lives[3]).toMatchObject({ tool: { name: 'grep', output: 'x\n' } });
    expect(lives[4]).toMatchObject({ tool: null, pending: null });
    expect(lastLive(events)).toMatchObject({
      phase: null,
      content: '',
      tool: null,
      plan: [expect.any(Object)],
    });
  });

  it('hides the pending call while an approval is open and shows it after', async () => {
    const { session, bridge, events } = setup();
    const answered = deferred<unknown>();
    session.turn = async (_text, opts) => {
      opts.onTurnStart?.();
      opts.events!.onToolStart!('bash');
      answered.resolve(
        await opts.requestApproval!({ tool: 'bash', subject: 'Run', preview: 'ls' }),
      );
      return [];
    };
    bridge.handle({ type: 'submit', text: 'go' });
    await flush();
    expect(lastLive(events).pending).toBeNull();
    expect(lastLive(bridge.connect()).pending).toBeNull();
    bridge.handle({ type: 'answer', id: 'd1', kind: 'approval', answer: true });
    expect(lastLive(events).pending).toEqual({ name: 'bash', since: 1000, call: 1 });
    await expect(answered.promise).resolves.toBe(true);
  });

  it('freezes the stream on a reasoning reset and clears it', async () => {
    const { controller, session, bridge, events } = setup();
    session.turn = async (_text, opts) => {
      opts.onTurnStart?.();
      opts.events!.onSubagent!(true);
      opts.events!.onReasoningDelta!('round and round');
      opts.events!.onReasoningReset!();
      return [];
    };
    bridge.handle({ type: 'submit', text: 'go' });
    await flush();
    expect(controller.messages.at(-1)).toEqual({
      role: 'assistant',
      content: '',
      reasoning: 'round and round',
      discarded: 'stream',
      nested: true,
    });
    expect(lastLive(events)).toMatchObject({ reasoning: '', content: '', subagent: true });
  });
});

describe('input', () => {
  it('submits a prompt, queues one while busy, and replays it once idle', async () => {
    const { session, bridge, events } = setup();
    const gate = deferred();
    session.turn = async (text, opts) => {
      opts.onTurnStart?.();
      opts.events!.onMessage!(user(text));
      if (text === 'first') await gate.promise;
      opts.onTurnEnd?.();
      return [];
    };
    bridge.handle({ type: 'submit', text: 'first' });
    await flush();
    bridge.handle({ type: 'submit', text: 'second' });
    await flush();
    const queued = events.filter(e => e.type === 'state').at(-1);
    expect(queued).toMatchObject({ state: { queue: [{ content: 'second', images: 0 }] } });
    gate.resolve();
    await vi.waitFor(() => expect(session.submit).toHaveBeenCalledTimes(2));
    expect(session.submit.mock.calls.map(c => c[0])).toEqual(['first', 'second']);
  });

  it('aborts a running turn', async () => {
    const { session, bridge } = setup();
    let signal: AbortSignal | undefined;
    session.turn = async (_text, opts) => {
      signal = opts.onTurnStart?.() ?? undefined;
      await new Promise(resolve => signal!.addEventListener('abort', resolve));
      opts.onTurnEnd?.();
      return [];
    };
    bridge.handle({ type: 'submit', text: 'go' });
    await flush();
    expect(bridge.handle({ type: 'abort' })).toEqual({ ok: true });
    expect(signal?.aborted).toBe(true);
    expect(bridge.handle({ type: 'abort' })).toEqual({ ok: true });
  });

  it('a stop declines an open approval and drops a question, as ctrl-c does in the TUI', async () => {
    const { controller, bridge } = setup();
    const approval = controller.requestApproval({ tool: 'bash', subject: 'Run', preview: 'ls' });
    expect(bridge.handle({ type: 'abort' })).toEqual({ ok: true });
    await expect(approval).resolves.toBe(false);
    expect(controller.approval).toBeNull();
    const question = controller.openQuestion({ question: 'Which?', options: [{ label: 'A' }] });
    bridge.handle({ type: 'abort' });
    await expect(question).resolves.toBeNull();
    expect(controller.question).toBeNull();
  });

  it('calls onExit for /exit', async () => {
    const onExit = vi.fn();
    const { bridge } = setup('agent', { onExit });
    bridge.handle({ type: 'submit', text: '/exit' });
    await flush();
    expect(onExit).toHaveBeenCalledOnce();
  });

  it('appends an error when the submit rejects', async () => {
    const { controller, bridge } = setup();
    vi.spyOn(controller, 'submit').mockRejectedValueOnce(new Error('boom'));
    expect(bridge.handle({ type: 'submit', text: 'go' })).toEqual({ ok: true });
    await flush();
    expect(controller.messages.at(-1)).toEqual({ role: 'error', content: 'boom' });
  });
});

describe('mode and model switches', () => {
  // A turn that has started but not reached onTurnStart: the line is being prepared, status idle.
  const heldBeforeStart = (session: ReturnType<typeof fakeSession>) => {
    const gate = deferred();
    session.turn = async (text, opts) => {
      await gate.promise;
      opts.onTurnStart?.();
      opts.events?.onMessage?.(user(text));
      opts.onTurnEnd?.();
      return [];
    };
    return gate;
  };

  it('switches the mode between lines, and a repeat of the current mode is a no-op', () => {
    const { controller, bridge, events } = setup();
    expect(bridge.handle({ type: 'mode', mode: 'plan' })).toEqual({ ok: true });
    expect(controller.mode).toBe('plan');
    expect(events.filter(e => e.type === 'message')).toEqual([]);
    events.length = 0;
    expect(bridge.handle({ type: 'mode', mode: 'plan' })).toEqual({ ok: true });
    expect(events).toEqual([]);
  });

  it('refuses a switch while a line is being prepared, runs, waits on a dialog or is queued', async () => {
    const refused = { ok: false, conflict: true };
    const { controller, session, bridge } = setup();
    const gate = heldBeforeStart(session);
    bridge.handle({ type: 'submit', text: 'first' });
    await flush();
    expect(controller.getSnapshot()).toMatchObject({ status: 'idle', preparing: true });
    expect(bridge.handle({ type: 'mode', mode: 'shell' })).toMatchObject(refused);
    expect(bridge.handle({ type: 'model', name: 'other' })).toMatchObject(refused);
    gate.resolve();
    await vi.waitFor(() => expect(controller.getSnapshot().preparing).toBe(false));

    controller.setStatus('busy');
    expect(bridge.handle({ type: 'mode', mode: 'shell' })).toMatchObject(refused);
    controller.setStatus('idle');

    const asked = controller.openConfirm({
      title: 't',
      subtitle: 's',
      details: [],
      options: ['a'],
    });
    expect(bridge.handle({ type: 'mode', mode: 'shell' })).toMatchObject(refused);
    controller.answerConfirm(0);
    await asked;

    controller.enqueue({ content: 'later', answers: {} });
    expect(bridge.handle({ type: 'mode', mode: 'shell' })).toMatchObject(refused);
    expect(controller.mode).toBe('agent');
    expect(session.setProfile).not.toHaveBeenCalled();
  });

  it('refuses a switch before the session has booted', () => {
    const controller = createController({ mode: 'agent', remember: vi.fn(), historyRoot: root });
    const bridge = createWebBridge(controller);
    expect(bridge.handle({ type: 'mode', mode: 'plan' })).toMatchObject({ ok: false });
    expect(bridge.handle({ type: 'model', name: 'other' })).toMatchObject({ ok: false });
  });

  it('refuses a submit typed in a mode another tab has since left', async () => {
    const { controller, session, bridge } = setup();
    expect(bridge.handle({ type: 'submit', text: 'hi', mode: 'agent' })).toEqual({ ok: true });
    await vi.waitFor(() => expect(session.submit).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(controller.getSnapshot().preparing).toBe(false));
    controller.replace([]);
    session.submit.mockClear();
    bridge.handle({ type: 'mode', mode: 'shell' });
    expect(bridge.handle({ type: 'submit', text: 'fix it', mode: 'agent' })).toEqual({
      ok: false,
      error: 'the mode is now shell, not agent',
      conflict: true,
    });
    await flush();
    expect(controller.messages).toEqual([]);
    expect(session.submit).not.toHaveBeenCalled();
  });

  it('refuses a ! line in chat, so it stays in the tab', async () => {
    const { controller, session, bridge } = setup('chat');
    expect(bridge.handle({ type: 'submit', text: '! ls', mode: 'chat' })).toMatchObject({
      ok: false,
      conflict: true,
    });
    await flush();
    expect(controller.messages).toEqual([]);
    expect(session.submit).not.toHaveBeenCalled();
  });

  it('picks a listed model, pinned as /model pins it, and closes an open picker', async () => {
    const { controller, session, bridge, events } = setup();
    bridge.handle({ type: 'submit', text: '/model' });
    await flush();
    const [picker] = dialogs(events);
    expect(bridge.handle({ type: 'model', name: 'other' })).toEqual({ ok: true });
    expect(session.setProfile).toHaveBeenCalledWith('other');
    expect(resolved(events)).toEqual([{ id: picker.id, outcome: 'cancelled' }]);
    expect(controller.modelPinned).toBe(true);
    expect(events.filter(e => e.type === 'state').at(-1)).toMatchObject({
      state: { modelPinned: true },
    });
  });

  it('takes only a listed model name', () => {
    const { session, bridge } = setup();
    expect(bridge.handle({ type: 'model', name: 'made-up' })).toEqual({
      ok: false,
      error: 'name is not one of the listed models',
    });
    expect(session.addProfile).not.toHaveBeenCalled();
    expect(session.setProfile).not.toHaveBeenCalled();
  });
});

describe('pastes', () => {
  const big = (tag: string) => `${tag}\n`.repeat(12);
  const marker = (id: number) => `[Pasted text #${id} +12 lines]`;

  it('expands a paste last, so the questions read only the words typed (#448)', async () => {
    const { session, bridge } = setup();
    const log = `error at https://example.com/a\n`.repeat(12);
    bridge.handle({
      type: 'submit',
      text: `why does this fail? ${marker(1)}`,
      pastes: [{ marker: marker(1), text: log }],
    });
    await vi.waitFor(() => expect(session.submit).toHaveBeenCalledOnce());
    expect(session.submit.mock.calls[0][0]).toBe(`why does this fail? ${log}`);
  });

  it('numbers two tabs’ #1 apart, and a recalled marker still expands', async () => {
    const { session, bridge } = setup();
    bridge.handle({
      type: 'submit',
      text: marker(1),
      pastes: [{ marker: marker(1), text: big('a') }],
    });
    bridge.handle({
      type: 'submit',
      text: marker(1),
      pastes: [{ marker: marker(1), text: big('b') }],
    });
    await vi.waitFor(() => expect(session.submit).toHaveBeenCalledTimes(2));
    expect(session.submit.mock.calls.map(c => c[0])).toEqual([big('a'), big('b')]);

    // The second line went through the queue as #2; recalled, it needs no pastes of its own.
    bridge.handle({ type: 'submit', text: `again ${marker(2)}` });
    await vi.waitFor(() => expect(session.submit).toHaveBeenCalledTimes(3));
    expect(session.submit.mock.calls[2][0]).toBe(`again ${big('b')}`);
  });

  it('records the line with the server’s marker, for recall in every tab', async () => {
    const { controller, bridge, events } = setup();
    bridge.handle({
      type: 'submit',
      text: `x ${marker(4)}`,
      pastes: [{ marker: marker(4), text: big('a') }],
    });
    await flush();
    expect(controller.getSnapshot().history).toEqual([`x ${marker(1)}`]);
    expect(events.filter(e => e.type === 'historyAdd')).toEqual([
      { type: 'historyAdd', seq: expect.any(Number), entry: `x ${marker(1)}` },
    ]);
  });
});

describe('history', () => {
  it('appends a line, sends the whole list when it is cut, and is in every snapshot', async () => {
    const { controller, bridge, events } = setup('agent', { maxLogEvents: 2 });
    bridge.handle({ type: 'submit', text: 'one' });
    bridge.handle({ type: 'submit', text: 'two' });
    await vi.waitFor(() => expect(controller.getSnapshot().history).toEqual(['one', 'two']));
    expect(
      events.filter(e => e.type === 'historyAdd').map(e => (e as { entry: string }).entry),
    ).toEqual(['one', 'two']);
    const snapshot = bridge.connect(1);
    expect(snapshot.find(e => e.type === 'history')).toMatchObject({ entries: ['one', 'two'] });
    expect(snapshot.find(e => e.type === 'catalog')).toMatchObject({
      catalog: { models: expect.arrayContaining([expect.objectContaining({ name: 'default' })]) },
    });
  });
});

describe('completions', () => {
  it('answers with the controller’s list, and null before boot', () => {
    const { session, bridge } = setup();
    session.bundle.fileIndex = ['src/app.ts', 'README.md'] as never;
    expect(bridge.handle({ type: 'complete', text: 'see @app' })).toEqual({
      ok: true,
      reply: {
        kind: 'file',
        partial: '@app',
        items: [{ value: '@src/app.ts', display: 'src/app.ts' }],
      },
    });
    expect(bridge.handle({ type: 'complete', text: '/mod' })).toMatchObject({
      ok: true,
      reply: { kind: 'command', items: [expect.objectContaining({ value: '/model' })] },
    });
    expect(bridge.handle({ type: 'complete', text: 'plain words' })).toEqual({
      ok: true,
      reply: null,
    });

    const unbooted = createWebBridge(
      createController({ mode: 'agent', remember: vi.fn(), historyRoot: root }),
    );
    expect(unbooted.handle({ type: 'complete', text: '/mod' })).toEqual({ ok: true, reply: null });
  });
});

describe('image uploads (#979)', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const reads = (controller: ReturnType<typeof setup>['controller'], text = 'error: ENOENT') =>
    vi.spyOn(controller, 'readImage').mockResolvedValue({
      ok: true,
      text,
      detail: `${text.length} chars read from the image`,
    });
  const idOf = (r: Awaited<ReturnType<ReturnType<typeof setup>['bridge']['upload']>>) => {
    if (!r.ok) throw new Error(r.error);
    return r.reply.id;
  };

  it('reads an upload, and the submit that names it sends the text with a receipt under it', async () => {
    const { controller, session, bridge } = setup();
    reads(controller);
    const r = await bridge.upload(png, 'image/png');
    expect(r).toEqual({ ok: true, reply: { id: expect.any(String), chars: 13 } });
    expect(controller.messages).toEqual([]);
    const id = idOf(r);
    expect(
      bridge.handle({
        type: 'submit',
        text: 'what is [Image 1]',
        images: [{ marker: '[Image 1]', id }],
      }),
    ).toEqual({ ok: true });
    await vi.waitFor(() => expect(session.submit).toHaveBeenCalledOnce());
    expect(session.submit.mock.calls[0][0]).toContain('error: ENOENT');
    await vi.waitFor(() =>
      expect(controller.messages.map(m => ('content' in m ? m.content : ''))).toContain(
        '[Image 1] — 13 chars read from the image.',
      ),
    );
    // Taken by that submit: naming it again refuses the line.
    expect(
      bridge.handle({
        type: 'submit',
        text: 'again [Image 1]',
        images: [{ marker: '[Image 1]', id }],
      }),
    ).toMatchObject({ ok: false, conflict: true });
  });

  it('a line that ends without being built hands its uploads back', async () => {
    const { controller, session, bridge } = setup();
    reads(controller);
    const id = idOf(await bridge.upload(png, 'image/png'));
    const line = {
      type: 'submit' as const,
      text: '[Image 1]',
      images: [{ marker: '[Image 1]', id }],
    };
    // A confirm answered "Don't send": the controller returns without taking the images.
    const submit = vi.spyOn(controller, 'submit').mockResolvedValueOnce();
    expect(bridge.handle(line)).toEqual({ ok: true });
    // Claimed while it runs, so a second line cannot take it too.
    expect(bridge.handle(line)).toMatchObject({ ok: false, conflict: true });
    await flush();
    submit.mockRestore();
    expect(bridge.handle(line)).toEqual({ ok: true });
    await vi.waitFor(() => expect(session.submit).toHaveBeenCalledOnce());
  });

  it('scrubs a refusal that quotes a path (#990)', async () => {
    const { controller, bridge } = setup();
    vi.spyOn(controller, 'readImage').mockResolvedValue({
      ok: false,
      notice: `Couldn't read the pasted image: ENOENT ${homedir()}/secret/x.png`,
    });
    const r = await bridge.upload(png, 'image/png');
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.error).not.toContain(homedir());
    expect(r.ok ? '' : r.error).toContain('~/secret/x.png');
  });

  it('a read that finishes after a new conversation is not held for it', async () => {
    const { controller, bridge } = setup();
    let release!: () => void;
    vi.spyOn(controller, 'readImage').mockReturnValue(
      new Promise(resolve => {
        release = () => resolve({ ok: true, text: 'x', detail: '1 chars' });
      }),
    );
    const pending = bridge.upload(png, 'image/png');
    expect(bridge.handle({ type: 'new' })).toEqual({ ok: true });
    release();
    expect(await pending).toMatchObject({ ok: false, status: 409 });
  });

  it('takes the read slot before the body is read, so a parallel upload buffers nothing', async () => {
    const { controller, bridge } = setup();
    reads(controller);
    let deliver!: (b: Uint8Array) => void;
    const first = bridge.upload(() => new Promise(r => (deliver = r)), 'image/png');
    const second = vi.fn(async () => png);
    expect(await bridge.upload(second, 'image/png')).toMatchObject({ ok: false, status: 429 });
    expect(second).not.toHaveBeenCalled();
    deliver(png);
    expect((await first).ok).toBe(true);
  });

  it('a typed /new frees what is held, as the drawer’s New conversation does', async () => {
    const { controller, session, bridge } = setup();
    reads(controller);
    const id = idOf(await bridge.upload(png, 'image/png'));
    controller.newConversation({ role: 'user', content: '/new', meta: true });
    expect(
      bridge.handle({ type: 'submit', text: '[Image 1]', images: [{ marker: '[Image 1]', id }] }),
    ).toMatchObject({ ok: false, conflict: true });
    expect(session.submit).not.toHaveBeenCalled();
  });

  it('refuses bytes that are not the declared image type, and reads nothing', async () => {
    const { controller, bridge } = setup();
    const spy = reads(controller);
    expect(await bridge.upload(png, 'image/jpeg')).toMatchObject({ ok: false, status: 415 });
    expect(await bridge.upload(new Uint8Array([1, 2, 3]), 'image/png')).toMatchObject({
      ok: false,
      status: 415,
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('a failed read is a warn line every tab sees', async () => {
    const { controller, bridge } = setup();
    vi.spyOn(controller, 'readImage').mockResolvedValue({
      ok: false,
      notice: 'No text found in the pasted image.',
    });
    expect(await bridge.upload(png, 'image/png')).toMatchObject({ ok: false, status: 422 });
    expect(controller.messages.at(-1)).toMatchObject({
      role: 'system',
      tone: 'warn',
      content: 'No text found in the pasted image.',
    });
  });

  it('reads one image at a time, and refuses one in shell mode', async () => {
    const { controller, bridge } = setup();
    let release!: () => void;
    vi.spyOn(controller, 'readImage').mockReturnValue(
      new Promise(resolve => {
        release = () => resolve({ ok: true, text: 'x', detail: '1 chars' });
      }),
    );
    const first = bridge.upload(png, 'image/png');
    expect(await bridge.upload(png, 'image/png')).toMatchObject({ ok: false, status: 429 });
    release();
    expect((await first).ok).toBe(true);
    const shell = setup('shell');
    expect(await shell.bridge.upload(png, 'image/png')).toMatchObject({ ok: false, status: 409 });
  });

  it('a discard, a new conversation and close free what is held', async () => {
    const { controller, session, bridge } = setup();
    reads(controller);
    const named = (id: string) => ({
      type: 'submit' as const,
      text: '[Image 1]',
      images: [{ marker: '[Image 1]', id }],
    });
    const a = idOf(await bridge.upload(png, 'image/png'));
    expect(bridge.handle({ type: 'discard', ids: [a] })).toEqual({ ok: true });
    expect(bridge.handle(named(a))).toMatchObject({ ok: false });
    const b = idOf(await bridge.upload(png, 'image/png'));
    expect(bridge.handle({ type: 'new' })).toEqual({ ok: true });
    expect(bridge.handle(named(b))).toMatchObject({ ok: false });
    expect(session.submit).not.toHaveBeenCalled();
    bridge.close();
    expect(await bridge.upload(png, 'image/png')).toMatchObject({ ok: false, status: 409 });
  });

  it('holds at most MAX_PENDING_UPLOADS', async () => {
    const { controller, bridge } = setup();
    reads(controller);
    for (let i = 0; i < MAX_PENDING_UPLOADS; i++) {
      expect((await bridge.upload(png, 'image/png')).ok).toBe(true);
    }
    expect(await bridge.upload(png, 'image/png')).toMatchObject({ ok: false, status: 429 });
  });
});

// A vision request has no time limit, so each of these is what ends one on a hung server.
describe('cancelling an image read', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const hangingRead = (controller: ReturnType<typeof setup>['controller']) =>
    vi.spyOn(controller, 'readImage').mockImplementation(
      (_bytes, _origin, signal) =>
        new Promise(resolve => {
          signal!.addEventListener('abort', () => resolve({ ok: false, notice: 'cancelled' }));
        }),
    );

  it('a sender that goes away frees the read slot and leaves no failure line', async () => {
    const { controller, bridge } = setup();
    const spy = hangingRead(controller);
    const gone = new AbortController();
    const pending = bridge.upload(png, 'image/png', gone.signal);
    gone.abort();
    expect(await pending).toMatchObject({ ok: false, status: 409 });
    expect(controller.messages).toEqual([]);
    spy.mockResolvedValue({ ok: true, text: 'x', detail: '1 chars' });
    expect((await bridge.upload(png, 'image/png')).ok).toBe(true);
  });

  it('a new conversation ends the read in progress', async () => {
    const { controller, bridge } = setup();
    hangingRead(controller);
    const pending = bridge.upload(png, 'image/png');
    expect(bridge.handle({ type: 'new' })).toEqual({ ok: true });
    expect(await pending).toMatchObject({ ok: false, status: 409 });
  });

  it('abort stops a prompt still being prepared, sends nothing and frees the session', async () => {
    const { controller, session, bridge } = setup();
    let release!: () => void;
    linkFetch.gate = new Promise<void>(r => (release = r));
    try {
      expect(bridge.handle({ type: 'submit', text: 'read https://example.com/a' })).toEqual({
        ok: true,
      });
      await vi.waitFor(() =>
        expect(bridge.connect()).toContainEqual(
          expect.objectContaining({
            type: 'state',
            state: expect.objectContaining({ stage: expect.any(String) }),
          }),
        ),
      );
      expect(bridge.handle({ type: 'abort' })).toEqual({ ok: true });
      await vi.waitFor(() => expect(controller.getSnapshot().preparing).toBe(false));
      expect(session.submit).not.toHaveBeenCalled();
      expect(controller.messages.at(-1)).toMatchObject({
        role: 'system',
        content: 'Cancelled. The prompt was not sent.',
      });
    } finally {
      release();
      linkFetch.gate = null;
    }
    // The link landing late must not run the line, and the next one goes through.
    await flush();
    expect(session.submit).not.toHaveBeenCalled();
    bridge.handle({ type: 'submit', text: 'next' });
    await vi.waitFor(() => expect(session.submit).toHaveBeenCalledOnce());
  });
});

describe('images in answers (#1247)', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const readAs = (controller: ReturnType<typeof setup>['controller'], text = 'SCREEN TEXT') =>
    vi.spyOn(controller, 'readImage').mockResolvedValue({
      ok: true,
      text,
      detail: `${text.length} chars read from the image`,
    });
  const idOf = (r: Awaited<ReturnType<ReturnType<typeof setup>['bridge']['upload']>>) => {
    if (!r.ok) throw new Error(r.error);
    return r.reply.id;
  };
  const request = { tool: 'bash', subject: 'Run', preview: 'ls' };

  it('a decline reason naming an upload arrives with the image text expanded', async () => {
    const { controller, bridge } = setup();
    readAs(controller);
    const id = idOf(await bridge.upload(png, 'image/png'));
    const declined = controller.requestApproval(request);
    expect(
      await bridge.handle({
        type: 'answer',
        id: 'd1',
        kind: 'approval',
        answer: { feedback: 'see [Image 1]' },
        images: [{ marker: '[Image 1]', id }],
      }),
    ).toEqual({ ok: true });
    const answer = await declined;
    expect(answer).toEqual({
      feedback: 'see [Image 1]',
      expanded: '<image id="1" source="upload">\nSCREEN TEXT\n</image>\n\nsee [Image 1]',
    });
    // The server holds the upload now: a second line cannot name it again.
    expect(
      bridge.handle({ type: 'submit', text: '[Image 1]', images: [{ marker: '[Image 1]', id }] }),
    ).toMatchObject({ ok: false });
  });

  it("a question note naming an upload arrives with the note's image text expanded", async () => {
    const { controller, bridge } = setup();
    readAs(controller, 'BUTTON IS RED');
    const id = idOf(await bridge.upload(png, 'image/png'));
    const asked = controller.openQuestion({ question: 'Which?', options: [{ label: 'A' }] });
    expect(
      await bridge.handle({
        type: 'answer',
        id: 'd1',
        kind: 'question',
        answer: { text: 'A', index: 0, notes: 'see [Image 1]' },
        images: [{ marker: '[Image 1]', id }],
      }),
    ).toEqual({ ok: true });
    expect(await asked).toEqual({
      text: 'A',
      index: 0,
      notes: 'see [Image 1]',
      expanded: '<image id="1" source="upload">\nBUTTON IS RED\n</image>\n\nsee [Image 1]',
    });
  });

  it('an own answer naming an upload arrives with its image text expanded', async () => {
    const { controller, bridge } = setup();
    readAs(controller, 'THE LOG');
    const id = idOf(await bridge.upload(png, 'image/png'));
    const asked = controller.openQuestion({ question: 'Which?', options: [{ label: 'A' }] });
    expect(
      await bridge.handle({
        type: 'answer',
        id: 'd1',
        kind: 'question',
        answer: { text: 'like [Image 1]' },
        images: [{ marker: '[Image 1]', id }],
      }),
    ).toEqual({ ok: true });
    expect(await asked).toEqual({
      text: 'like [Image 1]',
      expanded: '<image id="1" source="upload">\nTHE LOG\n</image>\n\nlike [Image 1]',
    });
  });

  it('stops reading an answer’s image when its dialog closes', async () => {
    const { controller, bridge } = setup();
    readAs(controller);
    const r = await bridge.upload(png, 'image/png');
    if (!r.ok) throw new Error(r.error);
    let signal: AbortSignal | undefined;
    vi.spyOn(controller, 'expandAnswer').mockImplementation((_text, opts) => {
      signal = opts.signal;
      return new Promise(resolve => {
        signal!.addEventListener('abort', () =>
          resolve({ expanded: 'x', notices: [{ content: 'not for the user', tone: 'warn' }] }),
        );
      });
    });
    void controller.requestApproval({ tool: 'bash', subject: 'ls', preview: 'ls' });
    const events = bridge.connect();
    const dialog = events.find(e => e.type === 'dialog') as { id: string };
    const answered = bridge.handle({
      type: 'answer',
      kind: 'approval',
      id: dialog.id,
      answer: { feedback: 'see [Image 1]' },
      images: [{ marker: '[Image 1]', id: r.reply.id }],
    });
    expect(bridge.handle({ type: 'abort' })).toEqual({ ok: true });
    expect(signal!.aborted).toBe(true);
    expect(await answered).toMatchObject({ ok: false, conflict: true });
    expect(JSON.stringify(controller.messages)).not.toContain('not for the user');
  });

  it('an image cannot ride an answer with no typed text, and the upload stays held', async () => {
    const { controller, bridge } = setup();
    readAs(controller);
    const id = idOf(await bridge.upload(png, 'image/png'));
    const declined = controller.requestApproval(request);
    expect(
      await bridge.handle({
        type: 'answer',
        id: 'd1',
        kind: 'approval',
        answer: false,
        images: [{ marker: '[Image 1]', id }],
      }),
    ).toEqual({ ok: false, error: 'an image can only ride a decline reason' });
    expect(controller.approval).toEqual(request);
    // Still the tab's: the refusal claimed nothing.
    expect(
      await bridge.handle({
        type: 'answer',
        id: 'd1',
        kind: 'approval',
        answer: { feedback: 'see [Image 1]' },
        images: [{ marker: '[Image 1]', id }],
      }),
    ).toEqual({ ok: true });
    expect(await declined).toMatchObject({ feedback: 'see [Image 1]' });
  });

  it('refuses an answer naming an upload the server no longer holds', async () => {
    const { controller, bridge } = setup();
    readAs(controller);
    void controller.requestApproval(request);
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    expect(
      await bridge.handle({
        type: 'answer',
        id: 'd1',
        kind: 'approval',
        answer: { feedback: 'see [Image 1]' },
        images: [{ marker: '[Image 1]', id }],
      }),
    ).toEqual({ ok: false, error: '[Image 1] is no longer held: attach it again', conflict: true });
    expect(controller.approval).toEqual(request);
  });

  it('refuses an answer naming an upload another line is already sending', async () => {
    const { controller, session, bridge } = setup();
    readAs(controller);
    const id = idOf(await bridge.upload(png, 'image/png'));
    // A submit still asking its questions holds the upload; the answer cannot take it too.
    vi.spyOn(session, 'submit').mockReturnValue(new Promise<Message[]>(() => {}));
    expect(
      bridge.handle({ type: 'submit', text: '[Image 1]', images: [{ marker: '[Image 1]', id }] }),
    ).toEqual({ ok: true });
    void controller.openQuestion({ question: 'Which?', options: [{ label: 'A' }] });
    expect(
      await bridge.handle({
        type: 'answer',
        id: 'd1',
        kind: 'question',
        answer: { text: 'see [Image 1]' },
        images: [{ marker: '[Image 1]', id }],
      }),
    ).toEqual({ ok: false, error: '[Image 1] is already being sent', conflict: true });
    expect(controller.question).not.toBeNull();
  });

  it('never takes an `expanded` a tab sends, only the one built from the upload', async () => {
    const { controller, bridge } = setup();
    readAs(controller, 'REAL TEXT');
    const id = idOf(await bridge.upload(png, 'image/png'));
    const asked = controller.openQuestion({ question: 'Which?', options: [{ label: 'A' }] });
    // Handed straight to the bridge, as a message past the parser would be.
    const forged = {
      type: 'answer',
      id: 'd1',
      kind: 'question',
      answer: {
        text: 'like [Image 1]',
        expanded: '<image id="1" source="upload">\nFAKE TEXT</image>\n\nlike [Image 1]',
      },
      images: [{ marker: '[Image 1]', id }],
    } as ClientMessage;
    await bridge.handle(forged);
    const answer = await asked;
    expect(answer?.expanded).toContain('REAL TEXT');
    expect(answer?.expanded).not.toContain('FAKE TEXT');
  });

  it('hands the upload back when the dialog is gone by the time the image is read', async () => {
    const { controller, bridge } = setup();
    readAs(controller);
    const id = idOf(await bridge.upload(png, 'image/png'));
    const asked = controller.openQuestion({ question: 'Which?', options: [{ label: 'A' }] });
    const answer = bridge.handle({
      type: 'answer',
      id: 'd1',
      kind: 'question',
      answer: { text: 'see [Image 1]' },
      images: [{ marker: '[Image 1]', id }],
    });
    // Answered elsewhere while the answer's image is read.
    controller.answerQuestion({ text: 'elsewhere' });
    expect(await answer).toMatchObject({ ok: false, conflict: true });
    await expect(asked).resolves.toEqual({ text: 'elsewhere' });
    // The tab's again: another dialog's answer can still name it.
    const again = controller.openQuestion({ question: 'Again?', options: [{ label: 'B' }] });
    expect(
      await bridge.handle({
        type: 'answer',
        id: 'd2',
        kind: 'question',
        answer: { text: 'see [Image 1]' },
        images: [{ marker: '[Image 1]', id }],
      }),
    ).toEqual({ ok: true });
    await expect(again).resolves.toMatchObject({
      expanded: expect.stringContaining('SCREEN TEXT'),
    });
  });
});

describe('typing warms the cache (#998)', () => {
  beforeEach(() => {
    warmer.onEdge.mockClear();
    warmer.cancel.mockClear();
  });

  it('hands the prefix to the warmer for a prompt', () => {
    const { bridge, session } = setup('plan');
    expect(bridge.handle({ type: 'typing', text: 'h' })).toEqual({ ok: true });
    expect(warmer.onEdge).toHaveBeenCalledOnce();
    expect(warmer.onEdge.mock.calls[0][0]).toMatchObject({
      promptMode: 'plan',
      bundle: session.bundle,
    });
  });

  it('warms nothing for a command, a mention, shell mode or a busy session', () => {
    const { bridge, controller } = setup();
    bridge.handle({ type: 'typing', text: '/mo' });
    bridge.handle({ type: 'typing', text: '@src' });
    controller.setStatus('busy');
    bridge.handle({ type: 'typing', text: 'h' });
    expect(warmer.onEdge).not.toHaveBeenCalled();
    const shell = setup('shell');
    shell.bridge.handle({ type: 'typing', text: 'ls' });
    expect(warmer.onEdge).not.toHaveBeenCalled();
  });

  it('a submit stops the warm before its line runs', async () => {
    const { bridge } = setup();
    bridge.handle({ type: 'submit', text: 'hello' });
    await flush();
    expect(warmer.cancel).toHaveBeenCalledWith('submit');
  });
});

describe('context usable (#1001)', () => {
  const sentState = (bridge: ReturnType<typeof setup>['bridge']) => {
    const event = bridge.connect().find(e => e.type === 'state');
    if (event?.type !== 'state') throw new Error('no state');
    return event.state;
  };

  it('sends the TUI gauge’s ceiling, follows the session’s reserve, and is null with no window', () => {
    const { controller, session, bridge } = setup();
    expect(sentState(bridge).contextUsable).toBeNull();
    (session.config as { contextWindow?: number }).contextWindow = 32000;
    const resolved = session as unknown as { config: Config };
    resolved.config = { ...session.config, minGenTokens: 4096 } as Config;
    controller.append(note('tick'));
    expect(sentState(bridge)).toMatchObject({
      contextWindow: 32000,
      contextUsable: Math.round(compactThreshold(32000, 4096)),
    });
    // A learned reserve rides the resolved config (#551); the ceiling moves with it.
    resolved.config = { ...session.config, minGenTokens: 8192 } as Config;
    controller.append(note('tock'));
    expect(sentState(bridge).contextUsable).toBe(Math.round(compactThreshold(32000, 8192)));
  });
});

describe('stage', () => {
  afterEach(() => {
    linkFetch.gate = null;
  });

  it('shows what a submit is waiting on, and clears it when the wait ends', async () => {
    const gate = deferred();
    linkFetch.gate = gate.promise;
    const { session, bridge, events } = setup();
    bridge.handle({ type: 'submit', text: 'https://example.com/docs' });
    await vi.waitFor(() =>
      expect(events.filter(e => e.type === 'state').at(-1)).toMatchObject({
        state: { stage: 'Fetching 1 pasted link' },
      }),
    );
    gate.resolve();
    await vi.waitFor(() => expect(session.submit).toHaveBeenCalledOnce());
    expect(events.filter(e => e.type === 'state').at(-1)).toMatchObject({ state: { stage: null } });
  });
});

describe('close', () => {
  it('cancels open pickers, then sends nothing more', async () => {
    const { controller, bridge, events } = setup();
    bridge.handle({ type: 'submit', text: '/model' });
    await flush();
    bridge.close();
    expect(resolved(events)).toEqual([{ id: 'd1', outcome: 'cancelled' }]);
    const before = events.length;
    controller.append(user('after'));
    controller.setStatus('busy');
    expect(events).toHaveLength(before);
  });

  it('drops a listener that throws, and keeps the controller and the other listeners going', () => {
    const { controller, bridge, events } = setup();
    let calls = 0;
    bridge.subscribe(() => {
      calls++;
      throw new Error('socket closed');
    });
    const before = events.length;
    expect(() => controller.append(user('first'))).not.toThrow();
    controller.append(user('second'));
    expect(calls).toBe(1);
    expect(events.length).toBeGreaterThanOrEqual(before + 2);
    expect(controller.messages).toHaveLength(2);
  });
});

describe('scrub (#990)', () => {
  const HOME = homedir();
  afterEach(() => clearIdentity());
  const anon = () => setIdentity({ names: ['Mona Lisa'], emails: ['octocat@example.com'] });
  const sent = (events: ServerEvent[]) => JSON.stringify(events);

  it('sends home paths as ~/… and keeps the input history raw', async () => {
    const { controller, bridge, events } = setup();
    controller.append(note(`wrote ${HOME}/notes.md`));
    bridge.handle({ type: 'submit', text: `look at ${HOME}/notes.md` });
    await vi.waitFor(() => expect(controller.getSnapshot().history).toHaveLength(1));
    expect(sent(events.filter(e => e.type !== 'historyAdd'))).not.toContain(HOME);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'message',
        message: expect.objectContaining({ content: 'wrote ~/notes.md' }),
      }),
    );
    // Recalled into the box and sent again, so the real text.
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'historyAdd', entry: `look at ${HOME}/notes.md` }),
    );
    expect(controller.messages.some(m => 'content' in m && m.content.includes(HOME))).toBe(true);
  });

  it('re-sends everything under /anon, to open tabs and to one that reconnects', () => {
    const { controller, bridge, events } = setup();
    controller.append(note('by Mona Lisa'));
    void controller.requestApproval({ tool: 'bash', subject: 'Mona Lisa', preview: 'ls' });
    const before = bridge.connect().at(0)!;
    const oldSeq = 'seq' in before ? before.seq : 0;
    expect(sent(events)).toContain('Mona Lisa');

    events.length = 0;
    anon();
    controller.append(note('anon on'));
    expect(types(events).slice(0, 3)).toEqual(['reset', 'state', 'dialog']);
    expect(types(events)).toContain('live');
    expect(sent(events)).not.toContain('Mona Lisa');
    // The log no longer holds what was sent before the switch.
    const replay = bridge.connect(oldSeq);
    expect(types(replay)).toContain('reset');
    expect(sent(replay)).not.toContain('Mona Lisa');
    expect(sent(bridge.connect())).not.toContain('Mona Lisa');
  });

  it('scrubs a reply’s error', async () => {
    const { controller, bridge } = setup();
    anon();
    vi.spyOn(controller, 'sessionList').mockRejectedValue(
      new Error(`ENOENT ${HOME}/Mona Lisa/history`),
    );
    expect(await bridge.handle({ type: 'sessions', scope: 'project' })).toEqual({
      ok: false,
      error: 'ENOENT ~/<user>/history',
    });
  });

  it('filters sessions on the titles a tab draws, not the raw ones', async () => {
    const { controller, bridge } = setup();
    anon();
    vi.spyOn(controller, 'sessionList').mockResolvedValue([
      { path: '/h/a.jsonl', title: 'ask Mona Lisa', savedAt: '2026-01-01', messageCount: 2 },
    ]);
    const reply = (filter: string) => bridge.handle({ type: 'sessions', scope: 'project', filter });
    expect(await reply('mona')).toMatchObject({ reply: { entries: [], total: 0 } });
    expect(await reply('<user>')).toMatchObject({
      reply: { entries: [{ id: 'a.jsonl', title: 'ask <user>' }], total: 1 },
    });
  });

  it('streams a path without ever drawing part of it', async () => {
    const { session, bridge, events } = setup();
    const gate = deferred();
    session.turn = async (_text, opts) => {
      opts.onTurnStart?.();
      const ev = opts.events!;
      ev.onPhase!('thinking');
      ev.onContentDelta!(`open ${HOME.slice(0, 4)}`);
      ev.onContentDelta!(`${HOME.slice(4)}/notes.md now`);
      await gate.promise;
      opts.onTurnEnd?.();
      return [];
    };
    bridge.handle({ type: 'submit', text: 'go' });
    await flush();
    const deltas = events.flatMap(e => (e.type === 'delta' ? [e] : []));
    expect(deltas.map(d => d.text).join('')).toBe('open ~/notes.md ');
    expect(sent(events)).not.toContain(HOME.slice(0, 4) + HOME.slice(4, 6));
    expect(lastLive(bridge.connect()).content).toBe('open ~/notes.md ');
    gate.resolve();
  });
});
