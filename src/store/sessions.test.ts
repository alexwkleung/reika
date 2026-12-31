import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, Mode } from '../types.js';
import { messagesToChatParams } from '../provider/toolcall.js';
import { repoPlace } from '../context/gitdir.js';
import { runningSandboxed } from '../tools/_sandbox.js';
import { serializeJsonl, TRANSCRIPT_VERSION, type TranscriptMeta } from './transcript.js';
import {
  countRealTurns,
  forAutosave,
  listProjectSessions,
  listSessions,
  loadSession,
  modelHistoryFromScrollback,
  newSessionPath,
  projectHistoryDir,
  saveHeader,
  typedLines,
  UNFINISHED_CALL_RESULT,
  VIBE_IMPLEMENT_DISPLAY,
  writeSession,
} from './sessions.js';

const meta = (savedAt: string, messageCount = 0, mode: Mode = 'agent'): TranscriptMeta => ({
  version: TRANSCRIPT_VERSION,
  savedAt,
  model: 'test-model',
  baseURL: 'http://127.0.0.1:1/v1',
  cwd: '/repo/app',
  messageCount,
  mode,
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'reika-sessions-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('projectHistoryDir', () => {
  it('keeps the basename readable and two same-named checkouts apart', () => {
    const a = projectHistoryDir('/repo/one/app', '/h');
    const b = projectHistoryDir('/repo/two/app', '/h');
    expect(a).toMatch(/^\/h\/projects\/app-[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
    expect(projectHistoryDir('/repo/one/app', '/h')).toBe(a);
  });
});

describe('writeSession / loadSession', () => {
  it('round-trips both sides of the chat boundary, unredacted', async () => {
    const path = newSessionPath(join(dir, 'p'), new Date('2026-09-22T10:00:00Z'));
    const agent: Message[] = [
      { role: 'user', content: 'read /repo/app/src/a.ts' },
      { role: 'assistant', content: 'done' },
    ];
    const chat: Message[] = [{ role: 'user', content: 'what is a monad' }];
    await writeSession(path, { agent, chat, basic: [] }, meta('2026-09-22T10:00:00Z', 2));

    expect(await loadSession(path)).toEqual({ agent, chat, basic: [] });
    // The rename leaves no temp file behind.
    expect(await readdir(join(dir, 'p'))).toEqual([path.split('/').pop()]);
  });

  it('round-trips a basic conversation on its own side, beside chat (#1474)', async () => {
    const path = join(dir, 'basic.jsonl');
    const agent: Message[] = [{ role: 'user', content: 'fix the bug', mode: 'agent' }];
    const chat: Message[] = [{ role: 'user', content: 'what is a monad', mode: 'chat' }];
    const basic: Message[] = [
      { role: 'user', content: 'write a haiku', mode: 'basic' },
      { role: 'assistant', content: 'green leaves…' },
    ];
    await writeSession(path, { agent, chat, basic }, meta('2026-09-22T10:00:00Z', 4));
    expect(await loadSession(path)).toEqual({ agent, chat, basic });
    expect(await listSessions(dir)).toMatchObject([
      { messageCount: 4, chatTurns: 1, basicTurns: 1, chat: true, basic: true },
    ]);
  });

  it('titles a basic-only session from its own side, as chat does', async () => {
    const path = join(dir, 'basic-only.jsonl');
    await writeSession(
      path,
      {
        agent: [],
        chat: [],
        basic: [
          { role: 'user', content: 'tell me a story', mode: 'basic' },
          { role: 'assistant', content: 'once upon a time' },
        ],
      },
      meta('2026-09-22T10:00:00Z'),
    );
    expect(await listSessions(dir)).toMatchObject([
      { title: 'tell me a story', messageCount: 2, basicTurns: 1, basic: true },
    ]);
  });

  it('titles a basic session from its own side after a bare /chat left rows on the chat side', async () => {
    const path = join(dir, 'basic-after-chat.jsonl');
    await writeSession(
      path,
      {
        agent: [],
        chat: [
          { role: 'user', content: '/chat', meta: true },
          { role: 'system', content: 'Chat mode' },
        ],
        basic: [{ role: 'user', content: 'write a haiku', mode: 'basic' }],
      },
      meta('2026-09-22T10:00:00Z'),
    );
    expect(await listSessions(dir)).toMatchObject([{ title: 'write a haiku', basic: true }]);
  });

  it('reads a /save made in basic mode as the basic side, marker or not', async () => {
    const path = join(dir, 'basic-save.jsonl');
    const msgs: Message[] = [
      { role: 'user', content: 'tell me a story', mode: 'basic' },
      { role: 'assistant', content: 'once upon a time' },
    ];
    await writeFile(path, serializeJsonl(msgs, meta('2026-09-22T10:00:00Z', 2, 'basic')));
    expect(await loadSession(path)).toEqual({ agent: [], chat: [], basic: msgs });
  });

  it('titles a session spent in chat from the chat side, counting both sides', async () => {
    const path = join(dir, 'chat.jsonl');
    await writeSession(
      path,
      { agent: [], chat: [{ role: 'user', content: 'what is a monad' }], basic: [] },
      meta('2026-09-22T10:00:00Z'),
    );
    expect(await listSessions(dir)).toMatchObject([
      { title: 'what is a monad', messageCount: 1, chatTurns: 1 },
    ]);
  });

  it('counts the chat side in the header, since the mode timeline covers the agent side only', async () => {
    const path = join(dir, 'mixed.jsonl');
    await writeSession(
      path,
      {
        agent: [{ role: 'user', content: 'fix the bug', mode: 'agent' }],
        chat: [
          { role: 'user', content: '/model kimi', meta: true },
          { role: 'user', content: 'what is a monad', mode: 'chat' },
          { role: 'assistant', content: 'a monoid in…' },
          { role: 'user', content: 'and a functor', mode: 'chat' },
        ],
        basic: [],
      },
      meta('2026-09-22T10:00:00Z'),
    );
    const header = JSON.parse((await readFile(path, 'utf8')).split('\n')[0]!) as {
      title?: string;
      chatTurns?: number;
      modes?: unknown[];
    };
    expect(header).toMatchObject({
      title: 'fix the bug',
      chatTurns: 2,
      modes: [{ mode: 'agent', from: 1, to: 1 }],
    });
    expect(await listSessions(dir)).toMatchObject([{ chatTurns: 2 }]);
  });

  it('records which model ran the chat turns beside the agent side, each numbered from 1', async () => {
    const path = join(dir, 'models.jsonl');
    await writeSession(
      path,
      {
        agent: [{ role: 'user', content: 'fix the bug', mode: 'agent', model: 'qwen3.8-27b' }],
        chat: [
          { role: 'user', content: 'what is a monad', mode: 'chat', model: 'qwen3.8-27b' },
          { role: 'user', content: 'and a functor', mode: 'chat', model: 'kimi-k3' },
        ],
        basic: [],
      },
      meta('2026-09-22T10:00:00Z'),
    );
    expect(JSON.parse((await readFile(path, 'utf8')).split('\n')[0]!)).toMatchObject({
      modelRuns: [{ model: 'qwen3.8-27b', from: 1, to: 1 }],
      chatModelRuns: [
        { model: 'qwen3.8-27b', from: 1, to: 1 },
        { model: 'kimi-k3', from: 2, to: 2 },
      ],
    });
  });

  it('leaves the count out of a session with no chat side', async () => {
    const path = join(dir, 'agent.jsonl');
    await writeSession(
      path,
      { agent: [{ role: 'user', content: 'fix the bug' }], chat: [], basic: [] },
      meta('2026-09-22T10:00:00Z'),
    );
    expect((await readFile(path, 'utf8')).split('\n')[0]).not.toContain('chatTurns');
    const [entry] = await listSessions(dir);
    expect(entry).not.toHaveProperty('chatTurns');
  });

  it('reads a /save transcript as the agent side', async () => {
    const path = join(dir, 'manual.jsonl');
    const msgs: Message[] = [{ role: 'user', content: 'hi' }];
    await writeFile(path, serializeJsonl(msgs, meta('2026-09-22T10:00:00Z', 1)));
    expect(await loadSession(path)).toEqual({ agent: msgs, chat: [], basic: [] });
  });

  it('reads a /save made in chat mode as the chat side, marker or not (#880)', async () => {
    // What /save writes in chat mode before and after the fix: the chat scrollback through the
    // plain transcript serializer, no segment marker, the header's mode the only clue.
    const msgs: Message[] = [
      { role: 'user', content: 'what is a monad', mode: 'chat' },
      { role: 'assistant', content: 'a monoid in…' },
    ];
    const path = join(dir, 'chat-save.jsonl');
    await writeFile(path, serializeJsonl(msgs, meta('2026-09-22T10:00:00Z', 2, 'chat')));
    expect(await loadSession(path)).toEqual({ agent: [], chat: msgs, basic: [] });
  });

  it('keeps an unmarked agent-only auto-save on the agent side when its header says chat', async () => {
    // Shift+Tab into chat adds nothing to the chat side, so the auto-save it triggers has no
    // marker, the agent session's messages, and `mode: "chat"` from the save-time mode.
    const agent: Message[] = [
      { role: 'user', content: 'fix the bug', mode: 'agent' },
      { role: 'assistant', content: 'done' },
    ];
    const path = join(dir, 'shift-tab.jsonl');
    await writeSession(
      path,
      { agent, chat: [], basic: [] },
      meta('2026-09-22T10:00:00Z', 2, 'chat'),
    );
    expect(await loadSession(path)).toEqual({ agent, chat: [], basic: [] });
  });

  it('keeps an unmarked file whose prompts carry no mode on the agent side', async () => {
    const msgs: Message[] = [{ role: 'user', content: 'fix the bug' }];
    const path = join(dir, 'old.jsonl');
    await writeFile(path, serializeJsonl(msgs, meta('2026-09-22T10:00:00Z', 1, 'chat')));
    expect(await loadSession(path)).toEqual({ agent: msgs, chat: [], basic: [] });
  });

  it('splits on the marker even when the header says chat, since that is just the save-time mode', async () => {
    const agent: Message[] = [{ role: 'user', content: 'fix the bug' }];
    const chat: Message[] = [{ role: 'user', content: 'what is a monad' }];
    const path = join(dir, 'mixed.jsonl');
    await writeSession(path, { agent, chat, basic: [] }, meta('2026-09-22T10:00:00Z', 2, 'chat'));
    expect(await loadSession(path)).toEqual({ agent, chat, basic: [] });
  });
});

describe('listSessions', () => {
  it('lists newest first with the derived title, skipping files it cannot read', async () => {
    const older = join(dir, 'a.jsonl');
    const newer = join(dir, 'b.jsonl');
    await writeSession(
      older,
      { agent: [{ role: 'user', content: 'first' }], chat: [], basic: [] },
      meta('2026-09-20T00:00:00Z', 1),
    );
    await writeSession(
      newer,
      { agent: [{ role: 'user', content: 'second' }], chat: [], basic: [] },
      meta('2026-09-21T00:00:00Z', 1),
    );
    await writeFile(join(dir, 'junk.jsonl'), 'not json\n');
    await writeFile(join(dir, 'notes.txt'), 'ignored');

    const entries = await listSessions(dir);
    expect(entries.map(e => e.title)).toEqual(['second', 'first']);
    expect(entries[0]).toMatchObject({ path: newer, messageCount: 1, model: 'test-model' });
  });

  it('reads a header saying chat as a chat in the root only (#882)', async () => {
    // A /save made in chat mode before /save wrote the count: the header's mode is the only clue.
    const msgs: Message[] = [{ role: 'user', content: 'what is a monad', mode: 'chat' }];
    await writeFile(
      join(dir, 'c.jsonl'),
      serializeJsonl(msgs, meta('2026-09-22T10:00:00Z', 1, 'chat')),
    );
    const [root] = await listSessions(dir, true);
    expect(root).toMatchObject({ chat: true });
    expect(root).not.toHaveProperty('chatTurns');
    // In a project dir the same header is an agent-only auto-save taken after Shift+Tab (#880).
    expect(await listSessions(dir)).toEqual([expect.not.objectContaining({ chat: true })]);
  });

  it('marks a counted chat as a chat in any dir', async () => {
    await writeSession(
      join(dir, 'c.jsonl'),
      { agent: [], chat: [{ role: 'user', content: 'what is a monad' }], basic: [] },
      meta('2026-09-22T10:00:00Z'),
    );
    expect(await listSessions(dir)).toMatchObject([{ chatTurns: 1, chat: true }]);
  });

  it('skips the marker a Reika holding a session leaves beside it (#1444)', async () => {
    const path = join(dir, 'busy.jsonl');
    await writeSession(
      path,
      { agent: [{ role: 'user', content: 'first' }], chat: [], basic: [] },
      meta('2026-09-20T00:00:00Z', 1),
    );
    await writeFile(`${path}.lock`, `${process.pid}\n`);
    expect((await listSessions(dir)).map(e => e.path)).toEqual([path]);
  });

  // A listing reads a small first window of each file and widens it while the header line has no
  // newline in it yet: a header carries the whole model-run table, so it can outgrow that window.
  it('reads a header longer than the first window it reads', async () => {
    const path = join(dir, 'long.jsonl');
    const title = `long ${'x'.repeat(20_000)}`;
    await writeFile(
      path,
      `${JSON.stringify({ ...meta('2026-09-22T10:00:00Z', 1), title })}\n${JSON.stringify({ role: 'user', content: 'first' })}\n`,
    );
    expect((await listSessions(dir))[0]?.title).toBe(title);
  });

  it('is empty for a directory that does not exist', async () => {
    expect(await listSessions(join(dir, 'nope'))).toEqual([]);
  });
});

describe('modelHistoryFromScrollback', () => {
  it('keeps what the loop sends and drops what only the UI shows', () => {
    const user: Message = { role: 'user', content: 'task' };
    const nudge: Message = { role: 'user', content: 'continue', harness: true };
    const reply: Message = { role: 'assistant', content: 'ok', toolCalls: [] };
    const tool: Message = { role: 'tool', callId: 'c1', summary: 'Read a.ts', payload: 'x' };
    const scroll: Message[] = [
      { role: 'user', content: '/plan', meta: true },
      user,
      { role: 'system', content: 'notice' },
      reply,
      tool,
      { role: 'assistant', content: 'sub', nested: true },
      { role: 'tool', callId: 'c2', summary: 'sub read', nested: true },
      { role: 'assistant', content: 'note', compactionNote: true, nested: true },
      { role: 'assistant', content: '', reasoning: 'loop loop', discarded: 'stream' },
      nudge,
      { role: 'shell', command: 'ls', output: 'a' },
      { role: 'error', content: 'boom' },
    ];
    expect(modelHistoryFromScrollback(scroll)).toEqual([user, reply, tool, nudge]);
  });

  // #1452: a session saved mid-tool-call sends a call no result answers, which a strict
  // OpenAI-compatible API rejects with a 400 — on every later prompt of the session too.
  it('answers a call the session was saved before, saying its outcome is unknown', () => {
    const history = modelHistoryFromScrollback([
      { role: 'user', content: 'run the suite' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'bash', args: {} }] },
      { role: 'user', content: 'and now?' },
    ]);
    expect(history).toEqual([
      { role: 'user', content: 'run the suite' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'bash', args: {} }] },
      { role: 'tool', callId: 'c1', summary: UNFINISHED_CALL_RESULT },
      { role: 'user', content: 'and now?' },
    ]);
    expect(everyCallAnswered(history)).toBe(true);
    // The model reads the summary, not an empty result, and is told the command may have run.
    expect(UNFINISHED_CALL_RESULT).toMatch(/^No result: .*saved before this call finished/);
    expect(UNFINISHED_CALL_RESULT).toContain('unknown');
    // A call queued behind a slow one never ran, so the text must not claim it did.
    expect(UNFINISHED_CALL_RESULT).toContain('may not have started');
  });

  it('answers the missing call of a round that was partly answered', () => {
    const scroll: Message[] = [
      { role: 'user', content: 'look at both' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 'read', args: { path: 'a.ts' } },
          { id: 'c2', name: 'bash', args: { command: 'npm test' } },
        ],
      },
      { role: 'tool', callId: 'c1', summary: 'Read a.ts', payload: 'x' },
    ];
    const history = modelHistoryFromScrollback(scroll);
    expect(history.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'tool']);
    expect(history.at(-1)).toEqual({
      role: 'tool',
      callId: 'c2',
      summary: UNFINISHED_CALL_RESULT,
    });
    expect(everyCallAnswered(history)).toBe(true);
  });

  // llama.cpp/qq2 issue `call_0` for every single-call round, so a later round's result must not
  // answer an earlier round's call.
  it('matches results to their own round, not across rounds', () => {
    const history = modelHistoryFromScrollback([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_0', name: 'bash', args: {} }] },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_0', name: 'read', args: {} }] },
      { role: 'tool', callId: 'call_0', summary: 'Read b.ts', payload: 'y' },
    ]);
    expect(history.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool']);
    expect(history[2]).toEqual({
      role: 'tool',
      callId: 'call_0',
      summary: UNFINISHED_CALL_RESULT,
    });
    expect(history[4]).toMatchObject({ role: 'tool', callId: 'call_0', summary: 'Read b.ts' });
  });

  it('leaves a history whose calls are all answered untouched', () => {
    const scroll: Message[] = [
      { role: 'user', content: 'task' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read', args: {} }] },
      { role: 'tool', callId: 'c1', summary: 'Read a.ts', payload: 'x' },
      { role: 'assistant', content: 'done' },
    ];
    expect(modelHistoryFromScrollback(scroll)).toEqual(scroll);
  });

  // The request the session would send after a resume: every call id in an assistant message has
  // a `tool` message, which is what the strict APIs check before anything else.
  it('serializes every call answered after a resume mid-call', () => {
    const history = modelHistoryFromScrollback([
      { role: 'user', content: 'run the suite' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'bash', args: {} }] },
    ]);
    const sent = messagesToChatParams('system', history);
    expect(sent.map(m => [m.role, 'tool_call_id' in m ? m.tool_call_id : undefined])).toEqual([
      ['system', undefined],
      ['user', undefined],
      ['assistant', undefined],
      ['tool', 'c1'],
    ]);
    expect(JSON.stringify(sent.at(-1))).toContain(UNFINISHED_CALL_RESULT);
  });
});

// Every call id an assistant message names has a `tool` message in its own round.
function everyCallAnswered(history: Message[]): boolean {
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (m.role !== 'assistant' || !m.toolCalls?.length) continue;
    const answered = new Set<string>();
    for (let j = i + 1; j < history.length && history[j].role !== 'assistant'; j++) {
      const n = history[j];
      if (n.role === 'tool') answered.add(n.callId);
    }
    if (m.toolCalls.some(c => !answered.has(c.id))) return false;
  }
  return true;
}

describe('saveHeader', () => {
  const chat: Message[] = [
    { role: 'user', content: 'what is a monad', mode: 'chat' },
    { role: 'assistant', content: 'a monoid in…' },
    { role: 'system', content: 'a notice' },
  ];

  it('counts the chat turns of a chat-mode /save (#882)', () => {
    expect(saveHeader(meta('2026-09-22T10:00:00Z', 3, 'chat'), chat)).toMatchObject({
      chatTurns: 1,
    });
  });

  it('counts the basic turns of a basic-mode /save (#1474)', () => {
    const basic: Message[] = [
      { role: 'user', content: 'write a haiku', mode: 'basic' },
      { role: 'assistant', content: 'green leaves…' },
      { role: 'system', content: 'a notice' },
    ];
    const header = saveHeader(meta('2026-09-22T10:00:00Z', 3, 'basic'), basic);
    expect(header).toMatchObject({ basicTurns: 1 });
    expect(header).not.toHaveProperty('chatTurns');
  });

  it('leaves the count out outside chat mode and when nothing was asked', () => {
    expect(saveHeader(meta('2026-09-22T10:00:00Z', 3, 'agent'), chat)).not.toHaveProperty(
      'chatTurns',
    );
    const notices: Message[] = [{ role: 'system', content: 'a notice' }];
    expect(saveHeader(meta('2026-09-22T10:00:00Z', 1, 'chat'), notices)).not.toHaveProperty(
      'chatTurns',
    );
  });
});

describe('countRealTurns', () => {
  it('counts prompts and shell commands, not notices or command echoes', () => {
    expect(
      countRealTurns([
        { role: 'system', content: 'x' },
        { role: 'user', content: '/help', meta: true },
      ]),
    ).toBe(0);
    expect(
      countRealTurns([
        { role: 'user', content: 'hello' },
        { role: 'shell', command: 'ls', output: '' },
      ]),
    ).toBe(2);
  });
});

describe('forAutosave', () => {
  it('drops launch notices and keeps the conversation', () => {
    const kept: Message[] = [
      { role: 'system', content: 'Resumed "x"' },
      { role: 'user', content: 'hello' },
    ];
    const launch: Message = { role: 'system', content: 'Session summary', skipAutosave: true };
    expect(forAutosave([launch, ...kept])).toEqual(kept);
  });
});

describe('typedLines', () => {
  it('reads what was typed: the display over an expanded prompt, and command and shell echoes', () => {
    const rows: Message[] = [
      { role: 'system', content: 'splash' },
      { role: 'user', content: 'fix it\n<file path="a.ts">…</file>', display: 'fix it @a.ts' },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: '/stats', meta: true },
      { role: 'user', content: 'ls -la', meta: true },
      { role: 'shell', command: 'ls -la', output: '' } as Message,
      { role: 'user', content: 'plain prompt' },
    ];
    expect(typedLines(rows)).toEqual(['fix it @a.ts', '/stats', 'ls -la', 'plain prompt']);
  });

  it('leaves out what nobody typed: harness nudges, subagent rows, vibe’s implement phase', () => {
    const rows: Message[] = [
      { role: 'user', content: 'build it' },
      { role: 'user', content: 'execute the plan', display: VIBE_IMPLEMENT_DISPLAY },
      { role: 'user', content: 'continue from your reasoning', harness: true },
      { role: 'user', content: 'subagent task', nested: true },
    ];
    expect(typedLines(rows)).toEqual(['build it']);
  });
});

// Real git repos and worktrees (#1426), skipped where the sandbox refuses to create a repo.
describe.skipIf(runningSandboxed())('listProjectSessions', () => {
  let base: string;
  let root: string;
  let main: string;
  let stamp = 0;
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  const save = async (
    cwd: string,
    title: string,
    opts: { legacy?: boolean } = {},
  ): Promise<string> => {
    const dir = projectHistoryDir(cwd, root);
    const path = join(dir, `s${++stamp}.jsonl`);
    const place = await repoPlace(cwd);
    await writeSession(
      path,
      { agent: [{ role: 'user', content: title }], chat: [], basic: [] },
      {
        version: TRANSCRIPT_VERSION,
        savedAt: `2026-09-22T00:00:${String(stamp).padStart(2, '0')}Z`,
        model: 'm',
        baseURL: 'http://127.0.0.1:1/v1',
        cwd,
        ...(place && !opts.legacy ? { repo: place.repo, rel: place.rel } : {}),
        messageCount: 1,
        mode: 'agent',
      },
    );
    return path;
  };

  beforeEach(async () => {
    stamp = 0;
    base = await mkdtemp(join(tmpdir(), 'reika-repo-sessions-'));
    root = join(base, 'history');
    main = join(base, 'app');
    await mkdir(main, { recursive: true });
    git(main, 'init', '-q', '-b', 'main');
    await writeFile(join(main, 'README.md'), 'base\n');
    await mkdir(join(main, 'packages/a'), { recursive: true });
    await mkdir(join(main, 'packages/b'), { recursive: true });
    await writeFile(join(main, 'packages/a/a.txt'), 'a\n');
    await writeFile(join(main, 'packages/b/b.txt'), 'b\n');
    git(main, 'add', '.');
    git(main, 'commit', '-q', '-m', 'base');
    git(main, 'worktree', 'add', '-q', '-b', 'one', join(base, 'app-one'));
  });
  afterEach(async () => {
    rmSync(base, { recursive: true, force: true });
  });

  it('lists a session from any worktree of the repo and says which folder it was in', async () => {
    const one = join(base, 'app-one');
    const path = await save(one, 'in worktree one');
    const fromMain = await listProjectSessions(main, root);
    expect(fromMain.map(e => e.path)).toEqual([path]);
    expect(fromMain[0]).toMatchObject({ cwd: one });
    expect((await listProjectSessions(one, root)).map(e => e.path)).toEqual([path]);
  });

  it('keeps a deleted worktree’s session listed, while an old header with only that cwd drops out', async () => {
    const one = join(base, 'app-one');
    const kept = await save(one, 'recorded repo');
    const legacy = await save(one, 'only cwd', { legacy: true });
    expect((await listProjectSessions(main, root)).map(e => e.path).sort()).toEqual(
      [kept, legacy].sort(),
    );

    rmSync(one, { recursive: true, force: true });
    // The old file has no repo in its header and its folder is gone: it is left out rather than
    // guessed at from the folder's name.
    expect((await listProjectSessions(main, root)).map(e => e.path)).toEqual([kept]);
  });

  it('joins one monorepo package across worktrees and keeps two packages apart', async () => {
    const one = join(base, 'app-one');
    const a = await save(join(one, 'packages/a'), 'package a');
    const b = await save(join(main, 'packages/b'), 'package b');

    expect((await listProjectSessions(join(one, 'packages/a'), root)).map(e => e.path)).toEqual([
      a,
    ]);
    expect((await listProjectSessions(join(main, 'packages/a'), root)).map(e => e.path)).toEqual([
      a,
    ]);
    expect((await listProjectSessions(join(main, 'packages/b'), root)).map(e => e.path)).toEqual([
      b,
    ]);
    expect((await listProjectSessions(main, root)).map(e => e.path)).toEqual([]);
  });

  it('keeps listing a session in its own folder after it moved to another repo with /cd', async () => {
    const other = join(base, 'other');
    await mkdir(other);
    git(other, 'init', '-q', '-b', 'main');
    const path = await save(main, 'moved');
    const place = (await repoPlace(other))!;
    const [header, ...rest] = (await readFile(path, 'utf8')).split('\n');
    const moved = { ...JSON.parse(header), cwd: other, repo: place.repo, rel: place.rel };
    await writeFile(path, [JSON.stringify(moved), ...rest].join('\n'));
    expect((await listProjectSessions(main, root)).map(e => e.path)).toEqual([path]);
    expect((await listProjectSessions(other, root)).map(e => e.path)).toEqual([path]);
    expect(await listProjectSessions(join(base, 'app-one'), root)).toEqual([]);
  });

  it('leaves a folder outside a git repo listing just its own history dir', async () => {
    const plain = join(base, 'plain');
    await mkdir(plain, { recursive: true });
    const mine = await save(plain, 'mine');
    const elsewhere = join(base, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    await save(elsewhere, 'not mine');
    await save(main, 'in the repo');

    expect((await listProjectSessions(plain, root)).map(e => e.path)).toEqual([mine]);
  });
});
