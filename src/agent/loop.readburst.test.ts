import { tmpdir } from 'node:os';
import ignore from 'ignore';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message, Tool } from '../types.js';

// REIKA_READ_BURST=1: withdrawal pauses only the region that repeated, lets the read burst's fresh
// reads through with an edit-steering note, and the per-payload repeat nudge tells the model a live
// copy is still in context. Scripted through runTurn so the wiring (dispatch gate + payload notes)
// is what is pinned; wording is pinned beside it.

const h = vi.hoisted(() => ({ scripted: [] as ModelResponse[] }));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async () => h.scripted.shift() ?? { content: 'done', toolCalls: undefined }),
}));

const { runTurn, buildAgentLoopLedger, buildWithdrawalDirective, flagRepeatedCall } =
  await import('./loop.js');
const { READ_BURST_EDIT_NOTE } = await import('./readburst.js');

const AGENT_TOOLS = new Set(['read', 'grep', 'glob', 'list', 'bash', 'edit', 'write', 'ask_user']);
const saved = process.env.REIKA_READ_BURST;
afterEach(() => {
  if (saved === undefined) delete process.env.REIKA_READ_BURST;
  else process.env.REIKA_READ_BURST = saved;
});

const stubRead: Tool = {
  name: 'read',
  description: 'read a file',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      offset: { type: 'number' },
      limit: { type: 'number' },
    },
    required: ['path'],
  },
  run: async args => ({
    summary: `Read ${String(args.path)} lines ${Number(args.offset ?? 1)}-${Number(args.offset ?? 1) + 9}`,
    payload: `${String(args.path)} bytes`,
    contentHash: `h-${String(args.path)}`,
  }),
};

const stubWrite: Tool = {
  name: 'write',
  description: 'write a file',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string' } },
    required: ['path', 'content'],
  },
  run: async args => ({ summary: `Wrote ${String(args.path)} (+1)` }),
};

function makeBundle(): ContextBundle {
  return {
    projectSummary: '',
    repoMap: '',
    instructions: '',
    cwd: tmpdir(),
    hash: 'test',
    fileIndex: [],
    ignore: ignore(),
    skills: [],
  };
}

function makeConfig(): Config {
  return {
    baseURL: 'http://localhost',
    apiKey: 'x',
    model: 'test',
    models: ['test'],
    maxTurns: 12,
    repoMapBudget: 1000,
    autoApprove: 'bypass',
    subagentMaxTurns: 5,
    profiles: {},
    minGenTokens: 1024,
    reasoningRounds: 1,
    maxSearchesPerTurn: 0,
    maxFetchesPerTurn: 0,
    bashTimeoutMs: 5000,
    bashIdleMs: 5000,
    pasteFetch: 'off',
    skillAuto: 'off',
    anon: false,
    sandbox: false,
  };
}

const call = (id: number, name: string, args: Record<string, unknown>): ModelResponse => ({
  content: '',
  toolCalls: [{ id: `c${id}`, name, args }],
});

async function run(rounds: ModelResponse[], tools: Tool[]): Promise<Message[]> {
  h.scripted.length = 0;
  h.scripted.push(...rounds, { content: 'done', toolCalls: undefined });
  const messages: Message[] = [];
  await runTurn({
    userInput: 'fix the bug',
    history: [],
    bundle: makeBundle(),
    config: makeConfig(),
    tools,
    payloads: new PayloadStore(),
    promptMode: 'agent',
    onMessage: m => messages.push(m),
  });
  return messages;
}

type ToolMessage = Extract<Message, { role: 'tool' }>;
const toolMessages = (messages: Message[]): ToolMessage[] =>
  messages.filter((m): m is ToolMessage => m.role === 'tool');
const refused = (messages: Message[]): ToolMessage[] =>
  toolMessages(messages).filter(m => (m.summary ?? '').startsWith('read paused'));

describe('REIKA_READ_BURST: region-scoped pause', () => {
  // Three identical reads arm withdrawal at round 3 (repeat confirmed at round 2, loopActiveRounds=2
  // on the next round). Then a fresh file, then the repeated region.
  const rounds = (): ModelResponse[] => [
    call(0, 'read', { path: 'app.ts', offset: 1 }),
    call(1, 'read', { path: 'app.ts', offset: 1 }),
    call(2, 'read', { path: 'app.ts', offset: 1 }),
    call(3, 'read', { path: 'other.ts', offset: 1 }),
    call(4, 'read', { path: 'app.ts', offset: 1 }),
  ];

  it('lets a fresh-region read through with an edit note and refuses only the repeated region', async () => {
    process.env.REIKA_READ_BURST = '1';
    const messages = await run(rounds(), [stubRead]);

    const fresh = toolMessages(messages).find(m => m.summary?.startsWith('Read other.ts'));
    expect(fresh).toBeDefined();
    expect(fresh?.payload).toContain(READ_BURST_EDIT_NOTE);

    const refusedReads = refused(messages);
    expect(refusedReads).toHaveLength(1);
    expect(refusedReads[0].summary).toBe(
      'read paused only for app.ts — make its edit or read a new region once',
    );
    expect(refusedReads[0].payload).toContain(
      'Reading is paused only for the region(s) that repeated: app.ts',
    );
    expect(refusedReads[0].payload).toContain('read it once');
    // The live duplicate gets the state-aware nudge instead of the generic "page elsewhere".
    const liveNudge = toolMessages(messages).find(m =>
      m.payload?.includes('you have re-read this same range 2 times'),
    );
    expect(liveNudge?.payload).toContain('they were not dropped');
  });

  it('leaves the old global pause and old wording when the flag is off', async () => {
    delete process.env.REIKA_READ_BURST;
    const messages = await run(rounds(), [stubRead]);
    // Both the fresh-file read at round 3 and the repeat at round 4 are refused.
    expect(refused(messages)).toHaveLength(2);
    expect(toolMessages(messages).some(m => m.summary?.startsWith('Read other.ts'))).toBe(false);
    expect(refused(messages)[0].payload).toContain('inspection tools (read)');
    expect(refused(messages)[0].payload).not.toContain(READ_BURST_EDIT_NOTE);
    const nudge = toolMessages(messages).find(m =>
      m.payload?.includes('you have re-read this same range 2 times'),
    );
    expect(nudge?.payload).not.toContain('they were not dropped');
    expect(nudge?.payload).toContain('act on what you already have');
  });

  it('keeps the pause on the remembered region while the hold outlives the loop', async () => {
    process.env.REIKA_READ_BURST = '1';
    // Rounds 3-4 are refused reads (not recorded), so by round 5 the repeat has aged out of
    // LOOP_RECENT_ROUNDS and the carry-over hold (WITHDRAW_HOLD_ROUNDS) is what keeps the pause in
    // force. It must remember the region, not fall back to refusing every file.
    const messages = await run(
      [
        call(0, 'read', { path: 'app.ts', offset: 1 }),
        call(1, 'read', { path: 'app.ts', offset: 1 }),
        call(2, 'read', { path: 'app.ts', offset: 1 }),
        call(3, 'read', { path: 'app.ts', offset: 1 }),
        call(4, 'read', { path: 'app.ts', offset: 1 }),
        call(5, 'read', { path: 'other.ts', offset: 1 }),
      ],
      [stubRead],
    );
    expect(refused(messages)).toHaveLength(2);
    expect(toolMessages(messages).some(m => m.summary?.startsWith('Read other.ts'))).toBe(true);
    expect(toolMessages(messages).filter(m => m.summary?.startsWith('Read app.ts'))).toHaveLength(
      3,
    );
  });
});

describe('REIKA_READ_BURST: a landed change restarts the loop ladder', () => {
  // Round 2 is a landed write to another file: with the flag off, the repeat stays active and round
  // 3 is the second loop round (withdrawal); with the flag on the landed change resets the count, so
  // the read at round 3 is allowed (one more chance to make the edit it exists for).
  const rounds = (): ModelResponse[] => [
    call(0, 'read', { path: 'app.ts', offset: 1 }),
    call(1, 'read', { path: 'app.ts', offset: 1 }),
    call(2, 'write', { path: 'new.ts', content: 'x' }),
    call(3, 'read', { path: 'app.ts', offset: 1 }),
  ];

  it('does not arm the pause on the round after a landed change', async () => {
    process.env.REIKA_READ_BURST = '1';
    const messages = await run(rounds(), [stubRead, stubWrite]);
    expect(refused(messages)).toHaveLength(0);
    expect(toolMessages(messages).some(m => m.summary?.startsWith('Wrote new.ts'))).toBe(true);
    // Both reads before the write and the read after it ran (no refusal).
    expect(toolMessages(messages).filter(m => m.summary?.startsWith('Read app.ts'))).toHaveLength(
      3,
    );
  });

  it('arms it the same round with the flag off', async () => {
    delete process.env.REIKA_READ_BURST;
    const messages = await run(rounds(), [stubRead, stubWrite]);
    expect(refused(messages)).toHaveLength(1);
  });
});

describe('REIKA_READ_BURST: wording', () => {
  it('makes the withdrawn ledger a numbered read-burst → edit procedure', () => {
    process.env.REIKA_READ_BURST = '1';
    const hard = buildAgentLoopLedger(
      [{ path: 'a.ts', offset: 40, repeats: 2 }],
      true,
      AGENT_TOOLS,
    );
    expect(hard).toContain('Reading is paused only for the region(s) that repeated: a.ts:L40');
    expect(hard).toContain('Other files and ranges you have not read are still allowed');
    expect(hard).toContain('1. Make the edit the task needs for the region you have already read');
    expect(hard).toContain('2. If you still need another region, read it once');
    expect(hard).toContain('3. If the change is already complete, say so and stop.');
    expect(hard).toContain('4. If something is genuinely missing, call ask_user');
  });

  it('gives a reasoning-only loop the numbered steps too, with the whole pause kept', () => {
    process.env.REIKA_READ_BURST = '1';
    const hard = buildAgentLoopLedger([], true, AGENT_TOOLS);
    expect(hard).toContain('Reading and searching are now PAUSED');
    expect(hard).toContain('Do this next, in order:');
    expect(hard).toContain('1. Make the edit the task needs from what you already have');
    expect(hard).toContain('2. If the change is already complete, say so and stop.');
    expect(hard).toContain('3. If something is genuinely missing, call ask_user');
    // No named region means no promise that "other files" are allowed — the whole set stays paused.
    expect(hard).not.toContain('Other files and ranges you have not read are still allowed');
    // Soft tier names the actionable blocker tool instead of the open-ended question.
    const soft = buildAgentLoopLedger([], false, AGENT_TOOLS);
    expect(soft).toContain('call ask_user and name it');
    expect(soft).not.toContain('state specifically what is blocking you');
  });

  it('omits the ask_user step when the turn has no ask_user', () => {
    process.env.REIKA_READ_BURST = '1';
    const hard = buildAgentLoopLedger(
      [{ path: 'a.ts', offset: 1, repeats: 2 }],
      true,
      new Set(['read', 'edit', 'bash']),
    );
    expect(hard).not.toContain('ask_user');
    expect(hard).toContain('1. Make the edit');
  });

  it('names only the repeated regions in the refusal directive', () => {
    process.env.REIKA_READ_BURST = '1';
    const looping = [{ path: 'src/DiffView.tsx', offset: 255, repeats: 2 }];
    const dir = buildWithdrawalDirective(AGENT_TOOLS, looping);
    expect(dir).toContain('Reading is paused only for the region(s) that repeated');
    expect(dir).toContain('src/DiffView.tsx:L255');
    expect(dir).toContain('other files and ranges you have not read are still allowed');
    expect(dir).toContain('read it once');
    expect(dir).toContain('ask_user');
    // No named region (a reasoning loop): the whole inspection set stays paused, and the directive
    // carries the same ordered next steps instead of the old "state what is blocking you" question.
    const reasoning = buildWithdrawalDirective(AGENT_TOOLS);
    expect(reasoning).toContain(
      'inspection tools (read/grep/glob/list, and read-only shell commands like grep/cat/tail) are paused',
    );
    expect(reasoning).toContain('Do this next:');
    expect(reasoning).not.toContain('state what is specifically blocking you');
  });

  it('keeps the per-payload nudge byte-identical when the flag is off', () => {
    const seen = new Map<string, { count: number; window: number; narrowings: number }>();
    const args = { path: 'a.ts', offset: 1 };
    flagRepeatedCall(seen, 'read', args, 'Read a.ts', 'bytes', '/tmp');
    const old = flagRepeatedCall(seen, 'read', args, 'Read a.ts', 'bytes', '/tmp');
    expect(old).toContain('act on what you already have');
    const seen2 = new Map<string, { count: number; window: number; narrowings: number }>();
    flagRepeatedCall(seen2, 'read', args, 'Read a.ts', 'bytes', '/tmp');
    const live = flagRepeatedCall(seen2, 'read', args, 'Read a.ts', 'bytes', '/tmp', true);
    expect(live).toContain('still in your context');
    expect(live).not.toContain('page to a different part');
  });

  it('keeps the soft ledger byte-identical when the flag is off', () => {
    delete process.env.REIKA_READ_BURST;
    const soft = buildAgentLoopLedger(
      [{ path: 'a.ts', offset: 1, repeats: 2 }],
      false,
      AGENT_TOOLS,
    );
    expect(soft).toContain('Stop gathering and');
    const on = (() => {
      process.env.REIKA_READ_BURST = '1';
      return buildAgentLoopLedger([{ path: 'a.ts', offset: 1, repeats: 2 }], false, AGENT_TOOLS);
    })();
    expect(on).toContain('Make the edit the task needs with the text you already have');
  });
});
