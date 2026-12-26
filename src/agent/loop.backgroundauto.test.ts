import { tmpdir } from 'node:os';
import ignore from 'ignore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message } from '../types.js';
import type { PromptMode } from './prompt.js';
import type * as Tasks from './backgroundtasks.js';

// REIKA_BACKGROUND_AUTO (#1174) through the real runTurn: with plain `bash` and no background_task in
// the list, a slow command is moved to the turn's registry, the turn is held for it and the result
// delivered; plan mode gets no registry, so its bash is never moved.

type Sent = { system: string; history: Message[] };
const h = vi.hoisted(() => ({ scripted: [] as ModelResponse[], sent: [] as Sent[] }));
vi.mock('./backgroundtasks.js', async importOriginal => ({
  ...(await importOriginal<typeof Tasks>()),
  AUTO_BACKGROUND_AFTER_MS: 200,
}));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async (opts: { system: string; history: Message[] }) => {
    h.sent.push({ system: opts.system, history: structuredClone(opts.history) });
    return h.scripted.shift() ?? { content: 'done', finishReason: 'stop' };
  }),
}));

const { runTurn } = await import('./loop.js');
const { bashTool } = await import('../tools/bash.js');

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

function makeConfig(maxTurns = 10): Config {
  return {
    baseURL: 'http://localhost',
    apiKey: 'x',
    model: 'test',
    models: ['test'],
    maxTurns,
    repoMapBudget: 1000,
    autoApprove: 'bypass',
    subagentMaxTurns: 5,
    profiles: {},
    minGenTokens: 1024,
    reasoningRounds: 1,
    maxSearchesPerTurn: 0,
    maxFetchesPerTurn: 0,
    bashTimeoutMs: 10_000,
    bashIdleMs: 10_000,
    pasteFetch: 'off',
    skillAuto: 'off',
    anon: false,
    sandbox: false,
  };
}

async function run(promptMode: PromptMode, grindPrompt = false): Promise<Message[]> {
  const history: Message[] = [];
  await runTurn({
    userInput: 'run the tests and fix things',
    history,
    bundle: makeBundle(),
    config: makeConfig(),
    tools: [bashTool],
    payloads: new PayloadStore(),
    onMessage: () => {},
    promptMode,
    grindPrompt,
  });
  return history;
}

const slow = {
  content: '',
  toolCalls: [
    { id: 'b1', name: 'bash', args: { command: 'echo early; sleep 0.6; echo auto-done' } },
  ],
  finishReason: 'tool_calls' as const,
};
const textOf = (m: Message): string => ('content' in m ? String(m.content ?? '') : '');

describe('bash moved to the background (REIKA_BACKGROUND_AUTO)', () => {
  beforeEach(() => {
    h.scripted = [];
    h.sent = [];
    vi.stubEnv('REIKA_BACKGROUND_AUTO', '1');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('moves a slow command, holds the turn, and delivers the result', async () => {
    h.scripted = [slow, { content: 'waiting on it', finishReason: 'stop' }, { content: 'done' }];
    const history = await run('agent');
    const toolMsg = history.find(m => m.role === 'tool');
    expect(toolMsg?.summary).toMatch(/^Moved to background: /);
    const delivered = history.find(m => m.role === 'user' && m.harness);
    expect(textOf(delivered!)).toContain('auto-done');
    expect(h.sent).toHaveLength(3);
  });

  it('never moves plan mode bash', async () => {
    h.scripted = [slow, { content: 'plan', finishReason: 'stop' }];
    const history = await run('plan');
    expect(history.find(m => m.role === 'tool')?.summary).toMatch(/^Ran: /);
  });

  // Grind's step 5 runs the suite through this same `bash`, so the fixed-surface exclusion that
  // keeps minimal's runs as measured does not hold here.
  it('moves a slow command in grind, as in agent mode', async () => {
    h.scripted = [slow, { content: 'waiting on it', finishReason: 'stop' }, { content: 'done' }];
    const history = await run('agent', true);
    const toolMsg = history.find(m => m.role === 'tool');
    expect(toolMsg?.summary).toMatch(/^Moved to background: /);
    const delivered = history.find(m => m.role === 'user' && m.harness);
    expect(textOf(delivered!)).toContain('auto-done');
  });

  it('refuses a rerun of a moved command while it is still running', async () => {
    h.scripted = [
      slow,
      {
        content: '',
        toolCalls: [{ id: 'b2', name: 'bash', args: { command: slow.toolCalls[0].args.command } }],
        finishReason: 'tool_calls',
      },
      { content: 'waiting', finishReason: 'stop' },
      { content: 'done' },
    ];
    const history = await run('agent');
    const rerun = history.find(m => m.role === 'tool' && m.callId === 'b2');
    expect(rerun?.role === 'tool' ? rerun.summary : '').toMatch(
      /^Not run: task 1 is already running/,
    );
    const delivered = history.filter(m => m.role === 'user' && m.harness);
    expect(delivered).toHaveLength(1);
    expect(textOf(delivered[0])).toContain('auto-done');
  });
});
