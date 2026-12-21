import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import ignore from 'ignore';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import { askUserTool } from '../tools/ask.js';
import type { Config, ContextBundle, QuestionAnswer } from '../types.js';

// The loop, not the ask tool, records which answers the per-round ledger calls settled. A unit test on
// buildQuestionLedger stays green if it stops marking the ones the user typed.
const h = vi.hoisted(() => ({ scripted: [] as ModelResponse[], requests: [] as string[] }));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async (opts: unknown) => {
    h.requests.push(JSON.stringify(opts));
    return h.scripted.shift() ?? { content: 'done', toolCalls: undefined };
  }),
}));

const { runTurn } = await import('./loop.js');

const bundle: ContextBundle = {
  projectSummary: '',
  repoMap: '',
  instructions: '',
  cwd: tmpdir(),
  hash: 'test',
  fileIndex: [],
  ignore: ignore(),
  skills: [],
};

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

async function requestAfterAnswer(answer: QuestionAnswer): Promise<string> {
  h.requests.length = 0;
  h.scripted.push({
    content: '',
    toolCalls: [
      { id: 'a', name: 'ask_user', args: { question: 'Sizes?', options: ['4 mm', '5 mm'] } },
    ],
  });
  await runTurn({
    userInput: 'add the holes',
    history: [],
    bundle,
    config,
    tools: [askUserTool],
    payloads: new PayloadStore(),
    onMessage: () => {},
    requestQuestion: async () => answer,
  });
  expect(h.requests).toHaveLength(2);
  return h.requests[1];
}

describe('the answer ledger follows how the question was answered', () => {
  it('leaves a typed answer open', async () => {
    const request = await requestAfterAnswer({ text: 'search for them' });
    expect(request).toContain('You asked the user:');
    expect(request).not.toContain('it is settled');
  });

  it('settles a picked option', async () => {
    const request = await requestAfterAnswer({ text: '4 mm', index: 0 });
    expect(request).toContain('it is settled');
    expect(request).not.toContain('You asked the user:');
  });
});
