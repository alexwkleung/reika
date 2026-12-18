import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ignore from 'ignore';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message } from '../types.js';

// REIKA_CONTINUE_TAIL_IN=reasoning (#1214): the carried tail rides in the reasoning channel, but
// only on an endpoint whose template the note-slot probe saw render reasoning behind a user note.

const h = vi.hoisted(() => ({ scripted: [] as ModelResponse[] }));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async () => h.scripted.shift() ?? { content: 'done', toolCalls: undefined }),
}));

// Both flags are read at module load, so the env is set before loop.js is imported.
const PRIOR = { continue: process.env.REIKA_CONTINUE, tailIn: process.env.REIKA_CONTINUE_TAIL_IN };
process.env.REIKA_CONTINUE = '1';
process.env.REIKA_CONTINUE_TAIL_IN = 'reasoning';
afterAll(() => {
  if (PRIOR.continue === undefined) delete process.env.REIKA_CONTINUE;
  else process.env.REIKA_CONTINUE = PRIOR.continue;
  if (PRIOR.tailIn === undefined) delete process.env.REIKA_CONTINUE_TAIL_IN;
  else process.env.REIKA_CONTINUE_TAIL_IN = PRIOR.tailIn;
});
const { runTurn } = await import('./loop.js');
const { latchesFor, resetEndpointLatches } = await import('../provider/latches.js');

function healthy(n = 120): string {
  return Array.from(
    { length: n },
    (_, i) =>
      `step ${i}: the line at index ${i} ends at offset ${i * 7}, so the walk continues to ` +
      `candidate ${i + 1}`,
  ).join('\n');
}

const config: Config = {
  baseURL: 'http://localhost',
  apiKey: 'x',
  model: 'test',
  models: ['test'],
  maxTurns: 10,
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

async function carriedTail(cwd: string): Promise<Message | undefined> {
  h.scripted.push(
    { content: '', reasoning: healthy(), finishReason: 'length', toolCalls: undefined },
    { content: 'done', toolCalls: undefined },
  );
  const history: Message[] = [];
  const bundle: ContextBundle = {
    projectSummary: '',
    repoMap: '',
    instructions: '',
    cwd,
    hash: 'test',
    fileIndex: [],
    ignore: ignore(),
    skills: [],
  };
  await runTurn({
    userInput: 'work through the problem',
    history,
    bundle,
    config,
    tools: [],
    payloads: new PayloadStore(),
    promptMode: 'agent',
    onMessage: () => {},
  });
  return history.find(m => m.role === 'assistant' && m.continuationTail);
}

describe('carrying the tail in the reasoning channel (#1214)', () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'reika-tailin-'));
    h.scripted.length = 0;
    resetEndpointLatches();
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    resetEndpointLatches();
  });

  it('carries it as reasoning where the template renders reasoning behind the nudge', async () => {
    latchesFor(config).reasoningRendersBehindNote = true;
    const tail = await carriedTail(cwd);
    expect(tail?.role === 'assistant' && tail.reasoning).toContain('candidate 120');
    expect(tail?.role === 'assistant' && tail.content).toBe('');
  });

  it('keeps it in content where no probe said so', async () => {
    const tail = await carriedTail(cwd);
    expect(tail?.role === 'assistant' && tail.content).toContain('candidate 120');
    expect(tail?.role === 'assistant' && tail.reasoning).toBeUndefined();
  });

  it('keeps it in content once the live check moved the note to the tool result', async () => {
    latchesFor(config).reasoningRendersBehindNote = true;
    latchesFor(config).noteOnToolResult = true;
    const tail = await carriedTail(cwd);
    expect(tail?.role === 'assistant' && tail.content).toContain('candidate 120');
    expect(tail?.role === 'assistant' && tail.reasoning).toBeUndefined();
  });
});
