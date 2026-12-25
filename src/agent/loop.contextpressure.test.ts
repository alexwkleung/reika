import { tmpdir } from 'node:os';
import ignore from 'ignore';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message, Tool } from '../types.js';
import type { PromptMode } from './prompt.js';
import { PRESSURE_LINE_MARKER } from './contextpressure.js';

// The context-pressure notice has to reach the model through the trailing note, and only when the
// turn is one it is for. Both facts live in the dispatch path, so this drives runTurn and reads
// what was actually sent (the loop.droppedpayload.prefixstable.test.ts pattern). PREFIX_STABLE is
// read at loop.js import time, so set it before the import; REIKA_CONTEXT_NOTICE is read per call.
const PRIOR = process.env.REIKA_PREFIX_STABLE;
process.env.REIKA_PREFIX_STABLE = '1';
const PRIOR_NOTICE = process.env.REIKA_CONTEXT_NOTICE;
afterAll(() => {
  if (PRIOR === undefined) delete process.env.REIKA_PREFIX_STABLE;
  else process.env.REIKA_PREFIX_STABLE = PRIOR;
  if (PRIOR_NOTICE === undefined) delete process.env.REIKA_CONTEXT_NOTICE;
  else process.env.REIKA_CONTEXT_NOTICE = PRIOR_NOTICE;
});

const h = vi.hoisted(() => ({
  scripted: [] as ModelResponse[],
  captured: [] as { system: string; trailingNote?: string }[],
}));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async (opts: { system: string; trailingNote?: string }) => {
    h.captured.push({ system: opts.system, trailingNote: opts.trailingNote });
    return h.scripted.shift() ?? { content: 'done', toolCalls: undefined };
  }),
}));

const { runTurn } = await import('./loop.js');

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

function makeConfig(): Config {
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
    // prefixStableActive needs a known window; 16384 - 1024 reserve => threshold 13824 tokens,
    // so the 60% band opens at 8294 and the 70% band at 9677.
    contextWindow: 16384,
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

const SUBAGENT_TOOL: Tool = {
  name: 'subagent',
  description: 'delegate',
  parameters: { type: 'object', properties: {} },
  run: async () => ({ summary: 'ok' }),
};

// A plain assistant message of `chars` characters: it counts toward the estimate and nothing ages
// it, so it is the steadiest way to place the request in a chosen band. Measured on this config
// (with the notice itself in the estimate): 30000 chars = fill 0.58, 39000 = 0.75, 40500 = 0.78,
// 44000 = 0.83.
function padded(chars: number): Message[] {
  return [
    { role: 'user', content: 'work on it' },
    { role: 'assistant', content: 'x'.repeat(chars) },
  ];
}

async function roundZero(
  history: Message[],
  opts: { promptMode?: PromptMode; tools?: Tool[]; minimalPrompt?: boolean } = {},
) {
  // Per call, not per test: a test that runs two turns and reads captured[0] otherwise reads the
  // FIRST turn's request twice.
  h.captured.length = 0;
  h.scripted.push({ content: 'final', toolCalls: undefined });
  await runTurn({
    userInput: 'do the thing',
    history,
    bundle: makeBundle(),
    config: makeConfig(),
    tools: opts.tools ?? [],
    payloads: new PayloadStore(),
    onMessage: () => {},
    promptMode: opts.promptMode ?? 'agent',
    minimalPrompt: opts.minimalPrompt,
  });
  return h.captured[0];
}

describe('context-pressure notice at dispatch', () => {
  beforeEach(() => {
    h.scripted.length = 0;
    h.captured.length = 0;
    process.env.REIKA_CONTEXT_NOTICE = '1';
  });

  it('rides the trailing note, never the system block', async () => {
    const c = await roundZero(padded(39000));
    expect(c.trailingNote ?? '').toContain(PRESSURE_LINE_MARKER);
    expect(c.system).not.toContain(PRESSURE_LINE_MARKER);
  });

  it('says the band and the horizon it was sized for', async () => {
    const c = await roundZero(padded(39000));
    const note = c.trailingNote ?? '';
    // 39000 chars is fill 0.75: band 70, horizon priced at the band top (20% of 13824 = 2765 tokens,
    // under one page, floored at 1).
    expect(note).toContain('About 70%');
    expect(note).toContain('Roughly 1 more default read page would cross it');
  });

  it('is byte-identical for two fills inside one band', async () => {
    // 0.75 and 0.78 of the threshold: same band, so the same bytes (no per-round churn), while 0.80
    // crosses into the next one.
    const a = await roundZero(padded(39000));
    const b = await roundZero(padded(40500));
    const c = await roundZero(padded(44000));
    expect(a.trailingNote).toContain(PRESSURE_LINE_MARKER);
    expect(a.trailingNote).toBe(b.trailingNote);
    expect(c.trailingNote).toContain('About 80%');
  });

  it('stays silent under the band', async () => {
    const c = await roundZero(padded(1000));
    expect(c.trailingNote ?? '').not.toContain(PRESSURE_LINE_MARKER);
  });

  it('is on without the flag set', async () => {
    delete process.env.REIKA_CONTEXT_NOTICE;
    const c = await roundZero(padded(39000));
    expect(c.trailingNote ?? '').toContain(PRESSURE_LINE_MARKER);
  });

  it('is a strict no-op when REIKA_CONTEXT_NOTICE=0', async () => {
    process.env.REIKA_CONTEXT_NOTICE = '0';
    const c = await roundZero(padded(30000));
    expect(c.trailingNote ?? '').not.toContain(PRESSURE_LINE_MARKER);
  });

  it('names subagent only when the round has that tool', async () => {
    const without = await roundZero(padded(39000));
    expect(without.trailingNote ?? '').not.toContain('subagent');
    const withTool = await roundZero(padded(39000), { tools: [SUBAGENT_TOOL] });
    expect(withTool.trailingNote ?? '').toContain('subagent');
  });

  it('is not composed for plan mode (its own fill ladder owns that number)', async () => {
    const c = await roundZero(padded(39000), { promptMode: 'plan' });
    expect(c.trailingNote ?? '').not.toContain(PRESSURE_LINE_MARKER);
  });

  it('is not composed for minimal mode (a fixed work surface)', async () => {
    const c = await roundZero(padded(39000), { minimalPrompt: true });
    expect(c.trailingNote ?? '').not.toContain(PRESSURE_LINE_MARKER);
  });
});
