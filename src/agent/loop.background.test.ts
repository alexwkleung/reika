import { tmpdir } from 'node:os';
import ignore from 'ignore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message, Tool } from '../types.js';
import { backgroundTaskTool } from '../tools/background.js';

// Background tasks (#1174) through the real runTurn: the result is appended at a round boundary
// (never written into an earlier message), a turn that finishes early is held for it, and whatever
// is still running when the turn ends is stopped with a line saying so.

type Sent = { system: string; history: Message[] };
const h = vi.hoisted(() => ({ scripted: [] as ModelResponse[], sent: [] as Sent[] }));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async (opts: { system: string; history: Message[] }) => {
    h.sent.push({ system: opts.system, history: structuredClone(opts.history) });
    return h.scripted.shift() ?? { content: 'done', finishReason: 'stop' };
  }),
}));

const { runTurn } = await import('./loop.js');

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

// A tool that takes a while, so a background task can finish during a round.
const pauseTool: Tool = {
  name: 'pause',
  description: 'wait',
  parameters: { type: 'object', properties: {} },
  run: async () => {
    await new Promise(r => setTimeout(r, 400));
    return { summary: 'paused' };
  },
};

async function run(maxTurns?: number): Promise<{ history: Message[]; emitted: Message[] }> {
  const history: Message[] = [];
  const emitted: Message[] = [];
  await runTurn({
    userInput: 'run the tests and fix things',
    history,
    bundle: makeBundle(),
    config: makeConfig(maxTurns),
    tools: [backgroundTaskTool, pauseTool],
    payloads: new PayloadStore(),
    onMessage: m => emitted.push(m),
    promptMode: 'agent',
  });
  return { history, emitted };
}

const launch = (command: string): ModelResponse => ({
  content: '',
  toolCalls: [{ id: 'bg', name: 'background_task', args: { command } }],
  finishReason: 'tool_calls',
});
const contentOf = (m: Message | undefined): string =>
  m && 'content' in m ? String(m.content ?? '') : '';
const info = (emitted: Message[]): string[] =>
  emitted.flatMap(m => (m.role === 'system' && m.tone === 'info' ? [m.content] : []));

// Each request's messages are the previous request's plus new ones at the end.
function expectAppendOnly(sent: Sent[]): void {
  for (let n = 1; n < sent.length; n++) {
    const before = sent[n - 1].history;
    expect(sent[n].history.slice(0, before.length)).toEqual(before);
  }
}

describe('background_task in a turn', () => {
  beforeEach(() => {
    h.scripted = [];
    h.sent = [];
  });

  it('holds a turn that finishes early, then hands the result over for one more round', async () => {
    h.scripted = [
      launch('sleep 0.3; echo bg-done'),
      { content: 'started the tests', finishReason: 'stop' },
      { content: 'tests passed', finishReason: 'stop' },
    ];
    const { history, emitted } = await run();
    expect(h.sent).toHaveLength(3);
    // While it ran, the model was told what is running.
    expect(h.sent[1].system).toContain('- task 1: `sleep 0.3; echo bg-done`');
    const delivered = h.sent[2].history.at(-1)!;
    expect(delivered).toMatchObject({ role: 'user', harness: true });
    expect(contentOf(delivered)).toContain('Task 1 finished');
    expect(contentOf(delivered)).toContain('bg-done');
    expect(h.sent[2].system).not.toContain('Background tasks still running');
    expect(info(emitted).some(l => l.startsWith('Waiting for a background task'))).toBe(true);
    expect(info(emitted)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Background task 1 finished: sleep 0.3; echo bg-done \(exit 0/),
      ]),
    );
    expect(history.at(-1)).toMatchObject({ role: 'assistant', content: 'tests passed' });
    expectAppendOnly(h.sent);
  });

  it('delivers a task that finished during a round at the next boundary, without a hold', async () => {
    h.scripted = [
      launch('echo quick'),
      {
        content: '',
        toolCalls: [{ id: 'p', name: 'pause', args: {} }],
        finishReason: 'tool_calls',
      },
      { content: 'done', finishReason: 'stop' },
    ];
    const { emitted } = await run();
    expect(h.sent).toHaveLength(3);
    expect(contentOf(h.sent[2].history.at(-1))).toContain('quick');
    expect(info(emitted).some(l => l.startsWith('Waiting'))).toBe(false);
    expectAppendOnly(h.sent);
  });

  it('stops a task the turn ends without, and says so', async () => {
    h.scripted = [launch('sleep 30')];
    const { emitted } = await run(1);
    const warns = emitted.flatMap(m =>
      m.role === 'system' && m.tone === 'warn' ? [m.content] : [],
    );
    expect(warns).toContain(
      'Background task 1 stopped: the turn ended before it finished (sleep 30).',
    );
  });
});
