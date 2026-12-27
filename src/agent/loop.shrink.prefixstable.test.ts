import { tmpdir } from 'node:os';
import ignore from 'ignore';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message, Tool } from '../types.js';

// The prefix-stable arm of loop.shrink.test.ts, on the same seeded history. Since #181 this is
// the DEFAULT regime whenever REIKA_CONTEXT_WINDOW is set, so the env var is deleted here rather
// than set: the test locks in that an unset flag serializes prefix-stable — a batch-age shed is the
// first shrink event a full window meets, it is a counted event in its own right, and it lands
// before any fold. If the default ever regresses to per-round aging, the first event is a fold
// and this fails. `REIKA_PREFIX_STABLE=0` remains the baseline arm (loop.shrink.test.ts).
const PRIOR_STABLE = process.env.REIKA_PREFIX_STABLE;
delete process.env.REIKA_PREFIX_STABLE;
afterAll(() => {
  if (PRIOR_STABLE === undefined) delete process.env.REIKA_PREFIX_STABLE;
  else process.env.REIKA_PREFIX_STABLE = PRIOR_STABLE;
});

const h = vi.hoisted(() => ({ scripted: [] as ModelResponse[] }));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async () => h.scripted.shift() ?? { content: 'done', toolCalls: undefined }),
}));

const { runTurn } = await import('./loop.js');
const { prefixStableActive } = await import('./roundzero.js');

function makeBundle(): ContextBundle {
  return {
    projectSummary: 'proj',
    repoMap: 'map',
    instructions: '',
    cwd: tmpdir(),
    hash: 'test',
    fileIndex: [],
    ignore: ignore(),
    skills: [],
  };
}

function makeConfig(contextWindow?: number): Config {
  return {
    baseURL: 'http://localhost',
    apiKey: 'x',
    model: 'test',
    models: ['test'],
    maxTurns: 10,
    repoMapBudget: 1000,
    autoApprove: 'bypass',
    subagentMaxTurns: 5,
    profiles: {},
    // Small enough that a seeded history crosses the compaction threshold on round 0.
    contextWindow,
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

const noopTool: Tool = {
  name: 'read',
  description: 'reads',
  parameters: { type: 'object', properties: {}, required: [] },
  run: async () => ({ summary: 'ok' }),
};

function bigHistory(): Message[] {
  const out: Message[] = [];
  for (let t = 0; t < 12; t++) {
    out.push({ role: 'user', content: `task ${t}` });
    out.push({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: `c${t}`, name: 'read', args: { path: `src/file${t}.ts` } }],
    });
    out.push({
      role: 'tool',
      callId: `c${t}`,
      summary: `Read src/file${t}.ts lines 1-90 of 90`,
      payload: 'x'.repeat(3000),
    });
    out.push({ role: 'assistant', content: `finished ${t}. ${'y'.repeat(3000)}` });
  }
  return out;
}

describe('prefix-stable is the default with a context window (#181)', () => {
  it('is active with the flag unset and a window, and inactive without a window', () => {
    expect(prefixStableActive(8192)).toBe(true);
    // The precondition is unchanged: sticky liveness needs the batch-aging watermark to bound it.
    expect(prefixStableActive(undefined)).toBe(false);
  });

  it('meets a full window with a batch-age shed as the first counted event', async () => {
    h.scripted.length = 0;
    h.scripted.push({ content: 'final', toolCalls: undefined });
    const history = bigHistory();
    const events: Array<{ event: { kind: string; round: number }; counts: unknown }> = [];
    await runTurn({
      userInput: 'keep going',
      history,
      bundle: makeBundle(),
      config: makeConfig(8192),
      tools: [noopTool],
      payloads: new PayloadStore(),
      onMessage: () => {},
      onShrink: (event, counts) => events.push({ event, counts }),
    });

    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].event.kind).toBe('age');
    expect(events[0].event.round).toBe(0);
    expect(events[0].counts).toEqual({ sheds: 1, folds: 0 });
    // The shed is sticky on the shared message objects: the aged marks outlive the turn so the
    // next turn's first request stays prefix-aligned with this one.
    expect(history.some(m => m.role === 'tool' && m.aged)).toBe(true);
    // No fold ever precedes the shed.
    const firstFold = events.findIndex(e => e.event.kind === 'fold');
    if (firstFold !== -1) expect(firstFold).toBeGreaterThan(0);
  });
});

// A shed leaves the chips' output on screen while the model sees only summaries, so the
// scrollback has to say when it happened — or the re-reads that follow look redundant.
describe('the shed notice', () => {
  // Tool payloads carry the weight, so the shed alone reaches the watermark and no fold follows.
  function sheddableHistory(): Message[] {
    const out: Message[] = [];
    for (let t = 0; t < 24; t++) {
      out.push({ role: 'user', content: `task ${t}` });
      out.push({
        role: 'assistant',
        content: '',
        toolCalls: [{ id: `c${t}`, name: 'read', args: { path: `src/file${t}.ts` } }],
      });
      out.push({
        role: 'tool',
        callId: `c${t}`,
        summary: `Read src/file${t}.ts lines 1-90 of 90`,
        payload: 'x'.repeat(3000),
      });
      out.push({ role: 'assistant', content: `finished ${t}.` });
    }
    return out;
  }

  async function run(history: Message[]) {
    h.scripted.length = 0;
    h.scripted.push({ content: 'final', toolCalls: undefined });
    const notices: string[] = [];
    const kinds: string[] = [];
    await runTurn({
      userInput: 'keep going',
      history,
      bundle: makeBundle(),
      config: makeConfig(8192),
      tools: [noopTool],
      payloads: new PayloadStore(),
      onMessage: m => {
        if (m.role === 'system') notices.push(m.content);
      },
      onShrink: e => kinds.push(e.kind),
    });
    return { notices, kinds };
  }

  it('prints one line naming how many outputs went summary-only', async () => {
    const history = sheddableHistory();
    const { notices, kinds } = await run(history);
    expect(kinds).toEqual(['age']);
    const aged = history.filter(m => m.role === 'tool' && m.aged).length;
    expect(notices.filter(n => n.startsWith('Context trimmed'))).toEqual([
      `Context trimmed (shed 1) — ${aged} older tool outputs are now summary-only to the model ` +
        `(still shown here; it re-reads what it needs).`,
    ]);
  });

  it('leaves the event to the fold line when a fold lands in the same round', async () => {
    const { notices, kinds } = await run(bigHistory());
    expect(kinds).toContain('fold');
    expect(notices.some(n => n.startsWith('Context compacted'))).toBe(true);
    expect(notices.some(n => n.startsWith('Context trimmed'))).toBe(false);
  });
});
