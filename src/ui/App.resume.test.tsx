import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { render } from 'ink-testing-library';
import type { Config, ContextBundle, Message } from '../types.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LaunchResume } from '../store/launchresume.js';
import type { SessionSides } from '../store/sessions.js';
import type * as SessionsModule from '../store/sessions.js';
import type * as ConfigModule from '../config.js';
import type * as LastStateModule from '../laststate.js';

// Auto-save and /resume (#1) through the real App: a turn lands a session file, /new starts
// another, and /resume brings the first back into both the scrollback and the model's history.

const CONFIG: Config = {
  baseURL: 'http://127.0.0.1:1/v1',
  apiKey: 'test',
  model: 'test-model',
  models: ['test-model'],
  maxTurns: 10,
  repoMapBudget: 1000,
  autoApprove: 'off',
  subagentMaxTurns: 5,
  profiles: {
    default: { model: 'test-model', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test' },
  },
  minGenTokens: 512,
  reasoningRounds: 1,
  maxSearchesPerTurn: 3,
  maxFetchesPerTurn: 3,
  bashTimeoutMs: 1000,
  bashIdleMs: 1000,
  pasteFetch: 'off',
  skillAuto: 'off',
  anon: false,
  sandbox: false,
  autosave: true,
};

const BUNDLE: ContextBundle = {
  projectSummary: '',
  repoMap: '',
  instructions: '',
  cwd: '/tmp/app-resume-test',
  hash: 'deadbeef',
  fileIndex: [],
  ignore: { ignores: () => false } as unknown as ContextBundle['ignore'],
  skills: [],
};

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof ConfigModule>('../config.js');
  return { ...actual, loadConfig: () => CONFIG, resolveDefaultMode: () => 'agent' };
});

vi.mock('../context/bootstrap.js', async importActual => ({
  ...(await importActual<object>()),
  bootstrap: async () => BUNDLE,
}));

// The real module reads and writes ~/.config/reika/state.json (#365); the test must neither start
// in whoever ran it last's mode nor leave its own behind.
vi.mock('../laststate.js', async () => {
  const actual = await vi.importActual<typeof LastStateModule>('../laststate.js');
  return { ...actual, loadLastState: () => ({}), saveLastState: () => {} };
});
vi.mock('./pr.js', () => ({ resolvePr: async () => null }));

// Redirect the history root: the real one is the user's ~/.config.
const ROOT = mkdtempSync(join(tmpdir(), 'reika-resume-'));
vi.mock('../store/sessions.js', async () => {
  const actual = await vi.importActual<typeof SessionsModule>('../store/sessions.js');
  return {
    ...actual,
    ROOT_HISTORY_DIR: ROOT,
    projectHistoryDir: (cwd: string) => actual.projectHistoryDir(cwd, ROOT),
  };
});

type TurnOpts = { userInput: string; history: Message[]; onMessage: (m: Message) => void };
const historiesSeen: Message[][] = [];
const runTurn = vi.fn(async (opts: TurnOpts) => {
  historiesSeen.push([...opts.history]);
  const user: Message = { role: 'user', content: opts.userInput };
  const reply: Message = { role: 'assistant', content: `re: ${opts.userInput}` };
  // The real loop appends to the persistent history as well as the scrollback.
  opts.history.push(user, reply);
  opts.onMessage(user);
  opts.onMessage(reply);
});
vi.mock('../agent/loop.js', () => ({
  runTurn: (...a: unknown[]) => runTurn(...(a as [TurnOpts])),
}));

const { App } = await import('./App.js');
const { listSessions, projectHistoryDir, writeSession } = await import('../store/sessions.js');
const { serializeJsonl } = await import('../store/transcript.js');
const { writeFileSync } = await import('node:fs');

const tick = (ms = 60): Promise<void> => new Promise(r => setTimeout(r, ms));

function plain(frame: string | undefined): string {
  return (frame ?? '').replace(/\x1b\[[0-9;]*m/g, '');
}

async function mountApp(
  launchResume?: LaunchResume,
  onLeave?: (work: Promise<unknown>, resume: string | null) => void,
) {
  const app = render(<App launchResume={launchResume} onLeave={onLeave} />);
  for (let i = 0; i < 400 && !plain(app.lastFrame()).includes('╭'); i++) await tick(25);
  if (!plain(app.lastFrame()).includes('╭')) throw new Error('App never finished loading');
  return app;
}

function inputLine(app: { lastFrame: () => string | undefined }): string {
  const rows = plain(app.lastFrame())
    .split('\n')
    // Chat mode's prompt is `? `.
    .filter(l => l.includes('│') && (l.includes('> ') || l.includes('? ')));
  return rows[rows.length - 1] ?? '';
}

// Retried until echoed: see App.save.test.tsx for why the first write can be dropped.
async function submit(
  app: { stdin: { write: (s: string) => void }; lastFrame: () => string | undefined },
  text: string,
) {
  for (let i = 0; i < 200 && !inputLine(app).includes(text); i++) {
    app.stdin.write(text);
    await tick(20);
  }
  if (!inputLine(app).includes(text)) throw new Error(`input never echoed: ${text}`);
  app.stdin.write('\r');
  await tick(150);
}

async function waitFor(check: () => Promise<boolean> | boolean, what: string) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await tick(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const projectDir = projectHistoryDir(BUNDLE.cwd);

describe('session auto-save and /resume', () => {
  afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
  beforeEach(() => {
    rmSync(ROOT, { recursive: true, force: true });
    runTurn.mockClear();
    historiesSeen.length = 0;
  });

  it('saves a session per conversation and resumes one into the model history', async () => {
    const app = await mountApp();
    await submit(app, 'fix the parser');
    await waitFor(async () => (await listSessions(projectDir)).length === 1, 'the first save');

    await submit(app, '/new');
    await submit(app, 'something else');
    await waitFor(async () => (await listSessions(projectDir)).length === 2, 'the second save');

    await submit(app, '/resume');
    await waitFor(() => plain(app.lastFrame()).includes('• Resume'), 'the picker');
    // Newest first and the current session left out, so the only entry is the first conversation.
    expect(plain(app.lastFrame())).toContain('fix the parser');
    expect(plain(app.lastFrame())).toContain('msgs · test-model');
    expect(plain(app.lastFrame())).not.toMatch(/› .*something else/);
    app.stdin.write('\r');
    await waitFor(() => plain(app.lastFrame()).includes('Resumed "fix the parser"'), 'the resume');

    await submit(app, 'carry on');
    const history = historiesSeen.at(-1)!;
    expect(history.map(m => ('content' in m ? m.content : m.role))).toEqual([
      'fix the parser',
      're: fix the parser',
    ]);

    // Continuing a project session rewrites its own file rather than starting a third.
    await waitFor(async () => {
      const entries = await listSessions(projectDir);
      return entries.length === 2 && entries[0].title === 'fix the parser';
    }, 'the resumed session to be re-saved in place');
    app.unmount();
  });

  it('asks where to open a session from another folder, and ctrl-c cancels (#1426)', async () => {
    const other = mkdtempSync(join(tmpdir(), 'reika-resume-other-'));
    await writeSession(
      join(projectDir, 'other.jsonl'),
      { agent: [{ role: 'user', content: 'from elsewhere' }], chat: [], basic: [] },
      {
        version: 1,
        savedAt: '2026-09-02T00:00:00.000Z',
        model: 'test-model',
        baseURL: CONFIG.baseURL,
        cwd: other,
        messageCount: 1,
        mode: 'agent',
      },
    );
    const app = await mountApp();
    await submit(app, '/resume');
    await waitFor(() => plain(app.lastFrame()).includes('• Resume'), 'the picker');
    app.stdin.write('\r');
    await waitFor(() => plain(app.lastFrame()).includes('Stay in'), 'the folder question');
    const frame = plain(app.lastFrame());
    expect(frame).toMatch(/Go to /);
    expect(frame).toContain(other);
    app.stdin.write('\x03');
    await waitFor(() => !plain(app.lastFrame()).includes('Stay in'), 'the question closed');
    await tick();
    // Waiting on the user, not working: no frame has the spinner, before the question or after it.
    const labelled = () => app.frames.some(f => plain(f).includes('Resuming "'));
    expect(labelled()).toBe(false);
    expect(plain(app.lastFrame())).not.toContain('Resumed "from elsewhere"');

    await submit(app, '/resume');
    await waitFor(() => plain(app.lastFrame()).includes('• Resume'), 'the picker again');
    app.stdin.write('\r');
    await waitFor(() => plain(app.lastFrame()).includes('Stay in'), 'the question again');
    app.stdin.write('2');
    await tick();
    app.stdin.write('\r');
    await waitFor(() => plain(app.lastFrame()).includes('Resumed "'), 'the resume');
    expect(labelled()).toBe(true);
    app.unmount();
    rmSync(other, { recursive: true, force: true });
  });

  it('opens on the session --continue found, and names it on exit', async () => {
    const first = await mountApp();
    await submit(first, 'fix the parser');
    await waitFor(async () => (await listSessions(projectDir)).length === 1, 'the first save');
    first.unmount();
    const [entry] = await listSessions(projectDir);

    const onLeave = vi.fn();
    const app = await mountApp({ kind: 'entry', entry }, onLeave);
    await waitFor(() => plain(app.lastFrame()).includes('Resumed "fix the parser"'), 'the resume');
    await submit(app, 'carry on');
    expect(historiesSeen.at(-1)!.map(m => ('content' in m ? m.content : m.role))).toEqual([
      'fix the parser',
      're: fix the parser',
    ]);
    const id = entry.path.match(/([0-9a-f]{6})\.jsonl$/)![1];
    app.unmount();
    await waitFor(() => onLeave.mock.calls.length === 1, 'the leave');
    // The save it hands over, or it could land in the next test's directory.
    await onLeave.mock.calls[0][0];
    expect(onLeave).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining(`reika --resume ${id}`),
    );
  });

  it('opens the picker for a bare --resume, and says so when there is nothing', async () => {
    const untouched = vi.fn();
    (await mountApp(undefined, untouched)).unmount();
    await waitFor(() => untouched.mock.calls.length === 1, 'the leave');
    expect(untouched).toHaveBeenCalledWith(expect.anything(), null);

    const empty = await mountApp({ kind: 'pick' });
    await waitFor(() => plain(empty.lastFrame()).includes('No saved sessions'), 'the notice');
    await submit(empty, 'fix the parser');
    await waitFor(async () => (await listSessions(projectDir)).length === 1, 'the first save');
    empty.unmount();

    const app = render(<App launchResume={{ kind: 'pick' }} />);
    await waitFor(() => plain(app.lastFrame()).includes('• Resume'), 'the picker');
    app.stdin.write('\r');
    await waitFor(() => plain(app.lastFrame()).includes('Resumed "fix the parser"'), 'the resume');
    app.unmount();
  });

  it('leaves a resumed project session untouched until something new happens', async () => {
    const app = await mountApp();
    await submit(app, 'fix the parser');
    await waitFor(async () => (await listSessions(projectDir)).length === 1, 'the first save');
    await submit(app, '/new');
    await tick(200);
    const [entry] = await listSessions(projectDir);
    const before = readFileSync(entry.path, 'utf8');

    await submit(app, '/resume');
    await waitFor(() => plain(app.lastFrame()).includes('• Resume'), 'the picker');
    app.stdin.write('\r');
    await waitFor(() => plain(app.lastFrame()).includes('Resumed "fix the parser"'), 'the resume');
    await submit(app, '/help');
    await tick(300);
    expect(readFileSync(entry.path, 'utf8')).toBe(before);
    app.unmount();
  });

  it('shows the resuming label while the resumed scrollback is built', async () => {
    const app = await mountApp();
    await submit(app, 'fix the parser');
    await waitFor(async () => (await listSessions(projectDir)).length === 1, 'the first save');
    // A second conversation, so the picker has something the current session isn't.
    await submit(app, '/new');
    await submit(app, 'something else');
    await waitFor(async () => (await listSessions(projectDir)).length === 2, 'the second save');
    await submit(app, '/resume');
    await waitFor(() => plain(app.lastFrame()).includes('• Resume'), 'the picker');
    // Only frames from the selection on: the label is its own frame, and the picker's must not
    // count as one.
    app.frames.length = 0;
    app.stdin.write('\r');
    await waitFor(() => plain(app.lastFrame()).includes('Resumed "fix the parser"'), 'the resume');

    // Reading the file is async and drawing the resumed scrollback is not, so the label is
    // committed and written before the whole session lands in one synchronous pass — which is the
    // entire reason it exists: nothing after that commit can paint until it finishes.
    const label = app.frames.map(plain).find(f => f.includes('Resuming "fix the parser"'));
    expect(label).toBeDefined();
    expect(label).not.toContain('• Resume');
    expect(label).toContain('Resuming "fix the parser"…');
    app.unmount();
  });

  it('draws a long session a slice at a time, with the label up between slices (#854)', async () => {
    const agent: Message[] = [];
    for (let i = 0; i < 60; i++) {
      agent.push(
        { role: 'user', content: `question ${i}` },
        { role: 'assistant', content: `answer ${i}` },
      );
    }
    await writeSession(
      join(projectHistoryDir(BUNDLE.cwd), 'long.jsonl'),
      { agent, chat: [], basic: [] },
      {
        version: 1,
        savedAt: '2026-09-01T00:00:00.000Z',
        model: 'test-model',
        baseURL: CONFIG.baseURL,
        cwd: BUNDLE.cwd,
        messageCount: agent.length,
        mode: 'agent',
      },
    );
    const app = await mountApp();
    await submit(app, '/resume');
    await waitFor(() => plain(app.lastFrame()).includes('• Resume'), 'the picker');
    app.frames.length = 0;
    app.stdin.write('\r');
    await waitFor(() => plain(app.lastFrame()).includes('Resumed "question 0"'), 'the resume');

    // One commit for the whole session would go straight from the bare label to every message
    // with no label; a frame holding both the first rows and the label is a slice the spinner
    // outlived.
    const partial = app.frames
      .map(plain)
      .find(f => f.includes('Resuming "question 0"') && f.includes('answer 0'));
    expect(partial).toBeDefined();
    expect(partial).not.toContain('answer 59');
    expect(plain(app.lastFrame())).not.toContain('Resuming "question 0"');
    app.unmount();
  });

  it('says when there is nothing to resume', async () => {
    const app = await mountApp();
    await submit(app, '/resume');
    await waitFor(
      () => plain(app.lastFrame()).includes('No saved sessions for this project yet.'),
      'the empty notice',
    );
    app.unmount();
  });

  const saveFixture = (name: string, sides: SessionSides, at: string) =>
    writeSession(join(projectDir, name), sides, {
      version: 1,
      savedAt: at,
      model: 'test-model',
      baseURL: CONFIG.baseURL,
      cwd: BUNDLE.cwd,
      messageCount: 0,
      mode: 'agent',
    });

  it('lists only chats in chat mode, tagged, and every session under /resume all', async () => {
    await saveFixture(
      'a.jsonl',
      { agent: [{ role: 'user', content: 'fix the parser' }], chat: [], basic: [] },
      '2026-09-01T00:00:00.000Z',
    );
    await saveFixture(
      'c.jsonl',
      { agent: [], chat: [{ role: 'user', content: 'what is a monad' }], basic: [] },
      '2026-09-02T00:00:00.000Z',
    );
    const app = await mountApp();
    await submit(app, '/chat');
    await submit(app, '/resume');
    await waitFor(() => plain(app.lastFrame()).includes('chats in this project · 1'), 'chats');
    const frame = plain(app.lastFrame());
    expect(frame).toContain('what is a monad');
    expect(frame).toMatch(/what is a monad\s+1 msg · chat/);
    expect(frame).not.toContain('fix the parser');
    app.stdin.write('\x1b');
    await tick(150);

    await submit(app, '/resume all');
    await waitFor(() => plain(app.lastFrame()).includes('this project · 2'), 'every session');
    expect(plain(app.lastFrame())).toContain('fix the parser');
    app.unmount();
  });

  it('opens a chat-only session in chat mode, and says so', async () => {
    await saveFixture(
      'c.jsonl',
      {
        agent: [],
        chat: [
          { role: 'user', content: 'what is a monad', mode: 'chat' },
          { role: 'assistant', content: 'a monoid in…' },
        ],
        basic: [],
      },
      '2026-09-02T00:00:00.000Z',
    );
    const app = await mountApp();
    await submit(app, '/resume');
    await waitFor(() => plain(app.lastFrame()).includes('• Resume'), 'the picker');
    app.stdin.write('\r');
    await waitFor(() => plain(app.lastFrame()).includes('switched to chat mode'), 'the switch');
    const frame = plain(app.lastFrame());
    expect(frame).toContain('2 chat messages');
    expect(frame).toContain('a monoid in…');
    // The prompt is chat mode's.
    expect(inputLine(app)).toContain('? ');

    // The model history moved with the mode: the next prompt continues the chat.
    await submit(app, 'and a functor');
    await waitFor(() => runTurn.mock.calls.length === 1, 'the turn');
    expect(historiesSeen[0]?.map(m => ('content' in m ? m.content : ''))).toEqual([
      'what is a monad',
      'a monoid in…',
    ]);
    app.unmount();
  });

  it('opens a /save made in chat mode on the chat side (#880)', async () => {
    // What a chat-mode /save writes: the chat scrollback, no segment marker, `mode: "chat"` in the
    // header. Before #880 this opened as an agent session with the chat in agent history.
    await writeSession(
      join(ROOT, 'chat-save.jsonl'),
      {
        agent: [
          { role: 'user', content: 'what is a monad', mode: 'chat' },
          { role: 'assistant', content: 'a monoid in…' },
        ],
        chat: [],
        basic: [],
      },
      {
        version: 1,
        savedAt: '2026-09-02T00:00:00.000Z',
        model: 'test-model',
        baseURL: CONFIG.baseURL,
        cwd: BUNDLE.cwd,
        messageCount: 2,
        mode: 'chat',
      },
    );
    const app = await mountApp();
    await submit(app, '/resume root');
    await waitFor(() => plain(app.lastFrame()).includes('• Resume'), 'the picker');
    app.stdin.write('\r');
    await waitFor(() => plain(app.lastFrame()).includes('switched to chat mode'), 'the switch');
    expect(plain(app.lastFrame())).toContain('2 chat messages');
    expect(inputLine(app)).toContain('? ');

    // The chat is what the next prompt continues from.
    await submit(app, 'and a functor');
    await waitFor(() => runTurn.mock.calls.length === 1, 'the turn');
    expect(historiesSeen[0]?.map(m => ('content' in m ? m.content : ''))).toEqual([
      'what is a monad',
      'a monoid in…',
    ]);
    app.unmount();
  });

  it('keeps a session with agent history in agent mode', async () => {
    await saveFixture(
      'm.jsonl',
      {
        agent: [
          { role: 'user', content: 'fix the parser', mode: 'agent' },
          { role: 'assistant', content: 'fixed' },
        ],
        chat: [{ role: 'user', content: 'what is a monad', mode: 'chat' }],
        basic: [],
      },
      '2026-09-02T00:00:00.000Z',
    );
    const app = await mountApp();
    await submit(app, '/resume');
    await waitFor(() => plain(app.lastFrame()).includes('• Resume'), 'the picker');
    app.stdin.write('\r');
    await waitFor(() => plain(app.lastFrame()).includes('Resumed "fix the parser"'), 'the resume');
    const frame = plain(app.lastFrame());
    expect(frame).toContain('2 agent messages (+ 1 on the chat side)');
    expect(frame).not.toContain('switched to chat mode');
    expect(inputLine(app)).toContain('> ');
    app.unmount();
  });

  it('opens an agent-only session from chat mode in agent mode, and says so', async () => {
    await saveFixture(
      'a.jsonl',
      {
        agent: [
          { role: 'user', content: 'fix the parser', mode: 'plan' },
          { role: 'assistant', content: 'fixed' },
        ],
        chat: [],
        basic: [],
      },
      '2026-09-02T00:00:00.000Z',
    );
    const app = await mountApp();
    await submit(app, '/chat');
    await submit(app, '/resume all');
    await waitFor(() => plain(app.lastFrame()).includes('• Resume'), 'the picker');
    app.stdin.write('\r');
    await waitFor(() => plain(app.lastFrame()).includes('switched to agent mode'), 'the switch');
    expect(plain(app.lastFrame())).toContain('2 agent messages');
    // Agent, not the plan mode the session last ran in.
    expect(inputLine(app)).toContain('> ');
    expect(plain(app.lastFrame())).toMatch(/^\s*agent · /m);

    await submit(app, 'keep going');
    await waitFor(() => runTurn.mock.calls.length === 1, 'the turn');
    expect(historiesSeen[0]?.map(m => ('content' in m ? m.content : ''))).toEqual([
      'fix the parser',
      'fixed',
    ]);
    app.unmount();
  });

  it('says so in chat mode when the project has sessions but no chats', async () => {
    await saveFixture(
      'a.jsonl',
      { agent: [{ role: 'user', content: 'fix the parser' }], chat: [], basic: [] },
      '2026-09-01T00:00:00.000Z',
    );
    const app = await mountApp();
    await submit(app, '/chat');
    await submit(app, '/resume');
    await waitFor(
      () => plain(app.lastFrame()).includes('No saved chats for this project.'),
      'the no-chats notice',
    );
    app.unmount();
  });

  it('writes the chat count into a chat-mode /save header (#882)', async () => {
    const app = await mountApp();
    await submit(app, '/chat');
    await submit(app, 'what is a monad');
    await waitFor(() => runTurn.mock.calls.length === 1, 'the turn');
    await submit(app, '/save');
    await waitFor(() => plain(app.lastFrame()).includes('saved '), 'the receipt');
    const [entry] = await listSessions(ROOT);
    expect(entry).toMatchObject({ chatTurns: 1, chat: true });
    app.unmount();
  });

  it('lists chat-mode /save files in chat mode when the project has no chats (#882)', async () => {
    await saveFixture(
      'a.jsonl',
      { agent: [{ role: 'user', content: 'fix the parser' }], chat: [], basic: [] },
      '2026-09-01T00:00:00.000Z',
    );
    const header = (savedAt: string, mode: 'agent' | 'chat', chatTurns?: number) => ({
      version: 1,
      savedAt,
      model: 'test-model',
      baseURL: CONFIG.baseURL,
      cwd: BUNDLE.cwd,
      messageCount: 1,
      mode,
      ...(chatTurns ? { chatTurns } : {}),
    });
    const save = (name: string, content: string, h: ReturnType<typeof header>) =>
      writeFileSync(join(ROOT, name), serializeJsonl([{ role: 'user', content }], h));
    save('counted.jsonl', 'what is a monad', header('2026-09-03T00:00:00.000Z', 'chat', 1));
    // Saved in chat mode before /save wrote the count.
    save('legacy.jsonl', 'what is a functor', header('2026-09-02T00:00:00.000Z', 'chat'));
    save('agent.jsonl', 'an old manual save', header('2026-09-04T00:00:00.000Z', 'agent'));

    const app = await mountApp();
    await submit(app, '/chat');
    await submit(app, '/resume');
    await waitFor(
      () => plain(app.lastFrame()).includes('no chats for this project — saved with /save · 2'),
      'the root chats',
    );
    const frame = plain(app.lastFrame());
    expect(frame).toMatch(/what is a monad\s+1 msg · chat/);
    expect(frame).toMatch(/what is a functor\s+1 msg · chat/);
    expect(frame).not.toContain('an old manual save');
    expect(frame).not.toContain('fix the parser');
    app.unmount();
  });

  it('falls back to the /save files when the project has none, and leaves them as they were', async () => {
    const manual = join(ROOT, 'manual.jsonl');
    await writeSession(
      manual,
      { agent: [{ role: 'user', content: 'an old manual save' }], chat: [], basic: [] },
      {
        version: 1,
        savedAt: '2026-09-01T00:00:00.000Z',
        model: 'test-model',
        baseURL: CONFIG.baseURL,
        cwd: BUNDLE.cwd,
        messageCount: 1,
        mode: 'agent',
      },
    );
    const before = readFileSync(manual, 'utf8');
    const app = await mountApp();
    await submit(app, '/resume');
    await waitFor(() => plain(app.lastFrame()).includes('none for this project'), 'the fallback');
    app.stdin.write('\r');
    await waitFor(() => plain(app.lastFrame()).includes('Resumed "an old manual save"'), 'resume');

    // Opened and left alone, it writes nothing — no project copy of the manual save.
    await tick(300);
    expect(await listSessions(projectDir)).toEqual([]);

    // The continuation is saved as a project session; the manual file is untouched.
    await submit(app, 'keep going');
    await waitFor(async () => (await listSessions(projectDir)).length === 1, 'the project save');
    expect(readFileSync(manual, 'utf8')).toBe(before);
    app.unmount();
  });
});
