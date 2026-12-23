import { tmpdir } from 'node:os';
import ignore from 'ignore';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message, Tool } from '../types.js';

// REIKA_READ_BURST=1: withdrawal pauses only the region that repeated. Scripted through runTurn, with
// each request's trailing note kept, since most of what can go wrong is what the model is told.

type Request = { system: string; trailingNote?: string; history: Message[]; toolChoice?: string };
const h = vi.hoisted(() => ({
  scripted: [] as ModelResponse[],
  notes: [] as string[],
  onRequest: undefined as undefined | ((round: number, history: Message[]) => void),
}));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async (o: Request) => {
    // The real call path freezes each payload it sends; these are always sent whole.
    for (const m of o.history) if (m.role === 'tool' && m.payload) m.rendered ??= m.payload;
    h.notes.push(`${o.system}\n${o.trailingNote ?? ''}`);
    h.onRequest?.(h.notes.length - 1, o.history);
    return h.scripted.shift() ?? { content: 'done', toolCalls: undefined };
  }),
}));

const { runTurn, buildAgentLoopLedger, buildReadBurstLedger, buildWithdrawalDirective } =
  await import('./loop.js');

const AGENT_TOOLS = new Set(['read', 'grep', 'glob', 'list', 'bash', 'edit', 'write', 'ask_user']);
const saved = process.env.REIKA_READ_BURST;
afterEach(() => {
  if (saved === undefined) delete process.env.REIKA_READ_BURST;
  else process.env.REIKA_READ_BURST = saved;
  h.onRequest = undefined;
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

const stubEdit: Tool = {
  ...stubWrite,
  name: 'edit',
  run: async args => ({ summary: `Edited ${String(args.path)} (+1 -1)` }),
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

function makeConfig(contextWindow = 100_000): Config {
  return {
    baseURL: 'http://localhost',
    apiKey: 'x',
    model: 'test',
    models: ['test'],
    maxTurns: 20,
    repoMapBudget: 1000,
    autoApprove: 'bypass',
    subagentMaxTurns: 5,
    profiles: {},
    minGenTokens: 1024,
    contextWindow,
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

async function run(rounds: ModelResponse[], tools: Tool[], window?: number): Promise<Message[]> {
  h.scripted.length = 0;
  h.notes.length = 0;
  h.scripted.push(...rounds, { content: 'done', toolCalls: undefined });
  const messages: Message[] = [];
  await runTurn({
    userInput: 'fix the bug',
    history: [],
    bundle: makeBundle(),
    config: makeConfig(window),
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

const APP = { path: 'app.ts', offset: 1 };
// Three identical reads: the repeat confirms on round 2 and the pause is in force from round 3.
const loopOnApp = (): ModelResponse[] => [0, 1, 2].map(i => call(i, 'read', APP));
const ran = (messages: Message[], prefix: string): number =>
  toolMessages(messages).filter(m => m.summary.startsWith(prefix)).length;

describe('REIKA_READ_BURST: region-scoped pause', () => {
  const rounds = () => [
    ...loopOnApp(),
    call(3, 'read', { path: 'other.ts' }),
    call(4, 'read', APP),
  ];

  it('allows other reads, unannotated, and refuses the repeated region', async () => {
    process.env.REIKA_READ_BURST = '1';
    const messages = await run(rounds(), [stubRead]);
    const fresh = toolMessages(messages).find(m => m.summary.startsWith('Read other.ts'));
    expect(fresh?.payload).toBe('other.ts bytes');
    expect(refused(messages)).toHaveLength(1);
    expect(refused(messages)[0].payload).toContain('paused only for: app.ts from line 1.');
  });

  it('keeps the global pause with the flag off', async () => {
    delete process.env.REIKA_READ_BURST;
    const messages = await run(rounds(), [stubRead]);
    expect(refused(messages)).toHaveLength(2);
    expect(refused(messages)[0].payload).toContain('inspection tools (read)');
  });

  it('keeps the scope while the hold outlives the loop', async () => {
    process.env.REIKA_READ_BURST = '1';
    const messages = await run(
      [
        ...loopOnApp(),
        call(3, 'read', APP),
        call(4, 'read', APP),
        call(5, 'read', { path: 'other.ts' }),
      ],
      [stubRead],
    );
    expect(refused(messages)).toHaveLength(2);
    expect(ran(messages, 'Read other.ts')).toBe(1);
  });

  it('shrinks the status to one line once the model moves on, and restores it on a refusal', async () => {
    process.env.REIKA_READ_BURST = '1';
    await run([...rounds()], [stubRead]);
    expect(h.notes[3]).toContain('Do this next, in order:');
    expect(h.notes[4]).toContain('Still paused: app.ts from line 1.');
    expect(h.notes[4]).not.toContain('Do this next, in order:');
    expect(h.notes[5]).toContain('Do this next, in order:');
  });

  it('says every range is paused for an overlap loop, and refuses an unread one', async () => {
    process.env.REIKA_READ_BURST = '1';
    const messages = await run(
      [
        ...[1, 2, 3, 4].map((offset, i) => call(i, 'read', { path: 'big.ts', offset })),
        call(4, 'read', { path: 'x.ts' }),
        call(5, 'read', { path: 'big.ts', offset: 900 }),
      ],
      [stubRead],
    );
    expect(refused(messages)).toHaveLength(1);
    expect(refused(messages)[0].payload).toContain('big.ts (every range). Other files are still');
    expect(refused(messages)[0].payload).not.toContain('other ranges');
  });
});

describe('REIKA_READ_BURST: the read limit', () => {
  const others = (n: number, from = 3) =>
    Array.from({ length: n }, (_, i) => call(from + i, 'read', { path: `f${i}.ts` }));

  it('pauses everything after five other reads, one per round', async () => {
    process.env.REIKA_READ_BURST = '1';
    const messages = await run([...loopOnApp(), ...others(6)], [stubRead]);
    expect(ran(messages, 'Read f')).toBe(5);
    expect(refused(messages)).toHaveLength(1);
    expect(refused(messages)[0].payload).toContain('after 5 more reads without a change');
    expect(h.notes[4]).toContain('Reads left before all reading pauses: 4.');
    expect(h.notes[8]).toContain('made 5 more reads since the pause began');
    expect(h.notes[8]).toContain('now PAUSED');
  });

  it('holds inside one parallel batch', async () => {
    process.env.REIKA_READ_BURST = '1';
    const batch = others(8).flatMap(r => r.toolCalls ?? []);
    const messages = await run([...loopOnApp(), { content: '', toolCalls: batch }], [stubRead]);
    expect(ran(messages, 'Read f')).toBe(5);
    expect(refused(messages)).toHaveLength(3);
  });

  it('does not count a failed read', async () => {
    process.env.REIKA_READ_BURST = '1';
    const missing: Tool = {
      ...stubRead,
      run: async (args, ctx) =>
        args.path === 'nope.ts'
          ? { summary: 'Read failed: nope.ts not found' }
          : stubRead.run(args, ctx),
    };
    await run([...loopOnApp(), call(3, 'read', { path: 'nope.ts' })], [missing]);
    expect(h.notes[4]).toContain('Reads left before all reading pauses: 5.');
  });

  it('gives reads back after the full pause, and at once after an edit', async () => {
    process.env.REIKA_READ_BURST = '1';
    const spent = [...loopOnApp(), ...others(5)];
    const waited = await run([...spent, ...others(5, 8)], [stubRead]);
    expect(refused(waited)).toHaveLength(4);
    const edited = await run(
      [...spent, call(8, 'edit', { path: 'f0.ts' }), ...others(1, 9)],
      [stubRead, stubEdit],
    );
    expect(ran(edited, 'Edited f0.ts')).toBe(1);
    expect(refused(edited)).toHaveLength(0);
  });
});

describe('REIKA_READ_BURST: trimmed copies', () => {
  const trimAppAt = (round: number) => {
    h.onRequest = (n, history) => {
      if (n !== round) return;
      for (const m of history) if (m.role === 'tool' && m.summary.includes('app.ts')) m.aged = true;
    };
  };

  it('allows one re-read of a paused region whose copies are gone, then pauses it again', async () => {
    process.env.REIKA_READ_BURST = '1';
    trimAppAt(3);
    const messages = await run(
      [...loopOnApp(), call(3, 'read', APP), call(4, 'read', APP)],
      [stubRead],
    );
    expect(ran(messages, 'Read app.ts')).toBe(4);
    expect(refused(messages)).toHaveLength(1);
  });

  it('never says a region is paused while the dropped notice says to re-run it', async () => {
    process.env.REIKA_READ_BURST = '1';
    trimAppAt(3);
    await run([...loopOnApp(), call(3, 'read', { path: 'other.ts' })], [stubRead]);
    expect(h.notes[4]).toContain('re-run that call');
    expect(h.notes[4]).not.toContain('paused');
  });
});

describe('REIKA_READ_BURST: recovering trimmed lines', () => {
  const others = (n: number) =>
    Array.from({ length: n }, (_, i) => call(3 + i, 'read', { path: `f${i}.ts` }));
  const trimAt = (round: number, path: string) => {
    h.onRequest = (n, history) => {
      if (n !== round) return;
      for (const m of history) if (m.role === 'tool' && m.summary.includes(path)) m.aged = true;
    };
  };

  it('does not count against the five reads', async () => {
    process.env.REIKA_READ_BURST = '1';
    trimAt(4, 'f0.ts');
    await run([...loopOnApp(), ...others(1), call(4, 'read', { path: 'f0.ts' })], [stubRead]);
    expect(h.notes[5]).toContain('Reads left before all reading pauses: 4.');
  });

  it('stays open once in the full pause, while new and live files stay paused', async () => {
    process.env.REIKA_READ_BURST = '1';
    trimAt(8, 'f0.ts');
    const last = ['f0.ts', 'f0.ts', 'f1.ts', 'new.ts'].map((path, i) => ({
      id: `r${i}`,
      name: 'read',
      args: { path },
    }));
    const messages = await run(
      [...loopOnApp(), ...others(5), { content: '', toolCalls: last }],
      [stubRead],
    );
    expect(ran(messages, 'Read f0.ts')).toBe(2);
    expect(ran(messages, 'Read f1.ts')).toBe(1);
    expect(ran(messages, 'Read new.ts')).toBe(0);
    expect(refused(messages)).toHaveLength(3);
    expect(h.notes[9]).toContain('now PAUSED');
  });

  it('tells the model so in the full pause, only when something was trimmed', async () => {
    process.env.REIKA_READ_BURST = '1';
    const spent = [...loopOnApp(), ...others(5), call(8, 'glob', {})];
    await run(spent, [stubRead]);
    expect(h.notes[9]).not.toContain('can still be read once more');
    trimAt(8, 'f0.ts');
    await run(spent, [stubRead]);
    expect(h.notes[9]).toContain('can still be read once more');
  });
});

describe('REIKA_READ_BURST: a trim in the round the status is written', () => {
  it('drops the pause text in the same request that first shows the region trimmed', async () => {
    process.env.REIKA_READ_BURST = '1';
    // Sized so the read of other.ts is what crosses the threshold, shedding every copy of app.ts.
    const sized: Tool = {
      ...stubRead,
      run: async (args, ctx) => ({
        ...(await stubRead.run(args, ctx)),
        payload: 'word '.repeat(args.path === 'app.ts' ? 2000 : 4000),
      }),
    };
    await run([...loopOnApp(), call(3, 'read', { path: 'other.ts' })], [sized], 9_000);
    expect(h.notes[3]).toContain('paused only for: app.ts');
    expect(h.notes[4]).toContain('Their output was dropped');
    expect(h.notes[4]).not.toContain('paused');
  });
});

describe('REIKA_READ_BURST: a landed change restarts the ladder', () => {
  // b.ts is read first, or the read-first gate bounces the edit and nothing lands.
  const readB = { id: 'b', name: 'read', args: { path: 'b.ts' } };
  const rounds = (tool: string): ModelResponse[] => [
    { content: '', toolCalls: [{ id: 'c0', name: 'read', args: APP }, readB] },
    call(1, 'read', APP),
    call(2, tool, { path: 'b.ts', content: 'x' }),
    call(3, 'read', APP),
  ];

  it('does not pause on the round after an edit', async () => {
    process.env.REIKA_READ_BURST = '1';
    expect(refused(await run(rounds('edit'), [stubRead, stubEdit]))).toHaveLength(0);
  });

  it('is not bought by writing a new file', async () => {
    process.env.REIKA_READ_BURST = '1';
    expect(refused(await run(rounds('write'), [stubRead, stubWrite]))).toHaveLength(1);
  });

  // The same thinking every round, with an edit landing in each.
  const thinking = Array.from({ length: 120 }, (_, i) => `step${i}`).join(' ');
  it('still stops a reasoning loop whose edits keep landing', async () => {
    process.env.REIKA_READ_BURST = '1';
    const messages = await run(
      [
        { content: '', toolCalls: [readB] },
        ...Array.from({ length: 18 }, (_, i) => ({
          ...call(i, 'edit', { path: 'b.ts' }),
          reasoning: thinking,
        })),
      ],
      [stubRead, stubEdit],
    );
    expect(ran(messages, 'Edited b.ts')).toBeGreaterThan(2);
    expect(messages.some(m => m.role === 'assistant' && m.harnessStop)).toBe(true);
    expect(messages.some(m => m.role === 'assistant' && m.harnessStop === 'max-turns')).toBe(false);
  });

  it('pauses all inspection when reasoning loops too', async () => {
    process.env.REIKA_READ_BURST = '1';
    const messages = await run(
      [...loopOnApp(), call(3, 'read', { path: 'other.ts' })].map(r => ({
        ...r,
        reasoning: thinking,
      })),
      [stubRead],
    );
    expect(refused(messages)[0]?.payload).toContain('inspection tools (read) are paused');
  });
});

describe('REIKA_READ_BURST: the repeat nudge', () => {
  const nudge = async (first: object, second: object) =>
    toolMessages(
      await run(
        [call(0, 'read', { ...APP, ...first }), call(1, 'read', { ...APP, ...second })],
        [stubRead],
      ),
    )[1].payload;

  it('says the earlier copy was there only when it covered this read', async () => {
    process.env.REIKA_READ_BURST = '1';
    expect(await nudge({ limit: 10 }, { limit: 10 })).toContain('still in your context, whole');
    expect(await nudge({ limit: 10 }, { limit: 300 })).not.toContain('still in your context');
  });
});

describe('REIKA_READ_BURST: wording', () => {
  const region = { path: 'a.ts', offset: 40, wholeFile: false };
  const texts = (tools: ReadonlySet<string>) => [
    buildReadBurstLedger([region], false, tools),
    buildWithdrawalDirective(tools, [region]),
    buildWithdrawalDirective(tools),
    buildAgentLoopLedger([], true, tools),
    buildAgentLoopLedger([], false, tools),
    buildAgentLoopLedger([{ path: 'a.ts', offset: 40, repeats: 2 }], false, tools),
  ];

  it('always offers a way out that is not an edit, naming ask_user only when it exists', () => {
    process.env.REIKA_READ_BURST = '1';
    for (const t of texts(AGENT_TOOLS)) expect(t).toContain('call ask_user');
    for (const t of texts(new Set(['read', 'edit', 'bash']))) {
      expect(t).toContain('say what is missing and stop');
      expect(t).not.toContain('ask_user');
    }
  });

  it('keeps only the countdown when every region has reopened', () => {
    const text = buildReadBurstLedger([], false, AGENT_TOOLS, 2);
    expect(text).toContain('Reads left before all reading pauses: 2.');
    expect(text).not.toContain('paused');
  });
});
