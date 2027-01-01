import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ignore from 'ignore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message, Tool } from '../types.js';
import { backgroundTaskTool, stopBackgroundTaskTool } from '../tools/background.js';
import { bashTool } from '../tools/bash.js';
import { writeTool } from '../tools/write.js';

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

// Every onBackgroundWait value the turn reported, in order.
let waits: number[] = [];

async function run(maxTurns?: number): Promise<{ history: Message[]; emitted: Message[] }> {
  const history: Message[] = [];
  const emitted: Message[] = [];
  await runTurn({
    userInput: 'run the tests and fix things',
    history,
    bundle: makeBundle(),
    config: makeConfig(maxTurns),
    tools: [backgroundTaskTool, stopBackgroundTaskTool, pauseTool, bashTool],
    payloads: new PayloadStore(),
    onMessage: m => emitted.push(m),
    onBackgroundWait: n => waits.push(n),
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
    waits = [];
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
    // The hold is a busy label, set and cleared, never a scrollback line.
    expect(waits).toEqual([1, 0]);
    expect(info(emitted).some(l => l.startsWith('Waiting'))).toBe(false);
    expect(info(emitted)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Background task 1 finished: sleep 0.3; echo bg-done \(exit 0/),
      ]),
    );
    expect(emitted).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'system', tone: 'info', emphasis: 'lead' }),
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
    await run();
    expect(h.sent).toHaveLength(3);
    expect(contentOf(h.sent[2].history.at(-1))).toContain('quick');
    expect(waits).toEqual([]);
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

  // #1520: the model dropping a task it no longer needs. The kill is the tool's own result — there
  // is nothing to deliver for a task that was stopped — and the turn is not held for it.
  it('lets the model stop a running task by id, without being held for it', async () => {
    h.scripted = [
      launch('echo alive; sleep 30'),
      {
        content: '',
        toolCalls: [{ id: 'stop', name: 'stop_background_task', args: { id: 1 } }],
        finishReason: 'tool_calls',
      },
      { content: 'dropped it', finishReason: 'stop' },
    ];
    const t0 = Date.now();
    const { history, emitted } = await run();
    expect(Date.now() - t0).toBeLessThan(5000);
    const row = history.find(m => m.role === 'tool' && m.callId === 'stop');
    expect(row?.role === 'tool' && row.summary).toMatch(
      /^Stopped background task 1: echo alive; sleep 30 — killed, not failed/,
    );
    // The model's copy is the tool result; the user gets a line saying what the model dropped.
    expect(info(emitted)).toContain(
      'Background task 1 stopped: echo alive; sleep 30 (the model stopped it).',
    );
    // Nothing was delivered for it. The hold, if it opens at all, is only waiting out the kill's own
    // settle — the task leaves the running set a moment after the abort, not at the command's end.
    expect(history.some(m => m.role === 'user' && m.harness)).toBe(false);
    expect(waits.at(-1) ?? 0).toBe(0);
    expect(history.at(-1)).toMatchObject({ role: 'assistant', content: 'dropped it' });
    expectAppendOnly(h.sent);
  });

  // #1520: the user's `/bg` reaches the registry the loop builds, and the hold ends on the stop
  // rather than on the command's own exit (here 30s away) or bash's ceiling (30 minutes).
  it('ends the hold when the running task is stopped, and keeps the turn', async () => {
    h.scripted = [
      launch('echo alive; sleep 30'),
      { content: 'waiting on the tests', finishReason: 'stop' },
    ];
    const history: Message[] = [];
    const emitted: Message[] = [];
    let stopped: { id: number; command: string }[] = [];
    let registry: Parameters<NonNullable<Parameters<typeof runTurn>[0]['onBackground']>>[0];
    const t0 = Date.now();
    await runTurn({
      userInput: 'run the tests and fix things',
      history,
      bundle: makeBundle(),
      config: makeConfig(),
      tools: [backgroundTaskTool, stopBackgroundTaskTool, bashTool],
      payloads: new PayloadStore(),
      onMessage: m => emitted.push(m),
      onBackground: background => {
        registry = background;
      },
      // Fired as the hold starts: what the user's /bg does from the other end of the keyboard.
      onBackgroundWait: n => {
        if (n > 0) stopped = registry?.killAll() ?? [];
      },
      promptMode: 'agent',
    });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(stopped).toEqual([{ id: 1, command: 'echo alive; sleep 30' }]);
    expect(registry).toBeUndefined();
    // No result arrived, so no round about one: the turn ends on the model's own reply.
    expect(h.sent).toHaveLength(2);
    expect(history.at(-1)).toMatchObject({ role: 'assistant', content: 'waiting on the tests' });
    expect(info(emitted).filter(l => l.startsWith('Background task'))).toEqual([]);
  });

  it('recounts the hold when one of two tasks is stopped', async () => {
    h.scripted = [
      {
        content: '',
        toolCalls: ['echo a; sleep 30', 'echo b; sleep 31'].map((command, n) => ({
          id: `bg${n}`,
          name: 'background_task',
          args: { command },
        })),
        finishReason: 'tool_calls',
      },
      { content: 'waiting', finishReason: 'stop' },
    ];
    let registry: Parameters<NonNullable<Parameters<typeof runTurn>[0]['onBackground']>>[0];
    const counts: number[] = [];
    await runTurn({
      userInput: 'run both',
      history: [],
      bundle: makeBundle(),
      config: makeConfig(),
      tools: [backgroundTaskTool, stopBackgroundTaskTool, pauseTool, bashTool],
      payloads: new PayloadStore(),
      onMessage: () => {},
      onBackground: background => {
        registry = background ?? registry;
      },
      onBackgroundWait: n => {
        counts.push(n);
        if (n > 0) registry?.stop(n);
      },
      promptMode: 'agent',
    });
    expect(counts).toEqual([2, 1, 0]);
  });

  it('refuses the same command while it runs, by either route, and still delivers the one copy', async () => {
    const command = 'sleep 0.4; echo only-once';
    h.scripted = [
      launch(command),
      {
        content: '',
        toolCalls: [
          { id: 'again', name: 'background_task', args: { command } },
          { id: 'sh', name: 'bash', args: { command: `  ${command} ` } },
        ],
        finishReason: 'tool_calls',
      },
      { content: 'waiting on the tests', finishReason: 'stop' },
      { content: 'done', finishReason: 'stop' },
    ];
    const { history, emitted } = await run();
    const refused = history.flatMap(m =>
      m.role === 'tool' && m.summary.startsWith('Not run: task 1 is already running')
        ? [m.callId]
        : [],
    );
    expect(refused).toEqual(['again', 'sh']);
    const finished = info(emitted).filter(l => l.startsWith('Background task'));
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatch(/^Background task 1 finished/);
    const delivered = history.find(m => m.role === 'user' && m.harness);
    expect(contentOf(delivered)).toContain('only-once');
    expectAppendOnly(h.sent);
  });

  it('refuses the same run written through a pipe or a cwd cd, and keeps the receipt command', async () => {
    const command = 'sleep 0.4; echo only-once';
    h.scripted = [
      launch(command),
      {
        content: '',
        toolCalls: [
          { id: 'pipe', name: 'bash', args: { command: `${command} 2>&1 | tail -20` } },
          { id: 'cd', name: 'background_task', args: { command: `cd ${tmpdir()} && ${command}` } },
        ],
        finishReason: 'tool_calls',
      },
      { content: 'waiting on the tests', finishReason: 'stop' },
      { content: 'done', finishReason: 'stop' },
    ];
    const { history, emitted } = await run();
    const refused = history.flatMap(m =>
      m.role === 'tool' && m.summary.startsWith('Not run: task 1 is already running')
        ? [m.callId]
        : [],
    );
    expect(refused).toEqual(['pipe', 'cd']);
    const finished = info(emitted).filter(l => l.startsWith('Background task'));
    expect(finished).toHaveLength(1);
    expect(finished[0]).toContain(command);
    expectAppendOnly(h.sent);
  });
});

// A run delivered from the background counts as a foreground one would (#1174): the files it wrote
// and its command check plan steps off, and a file the model wrote itself meanwhile is left out of
// the task's changes, so one edit cannot check off two steps.
describe('background results and the plan checklist', () => {
  beforeEach(() => {
    h.scripted = [];
    h.sent = [];
  });

  it('checks steps off from a delivered run, leaving out the files the model wrote', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reika-bgplan-'));
    h.scripted = [
      launch('sleep 0.6; echo a > gen.ts; echo b > shared.ts; : npm test'),
      {
        content: '',
        toolCalls: [{ id: 'w', name: 'write', args: { path: 'shared.ts', content: 'x\n' } }],
        finishReason: 'tool_calls',
      },
      { content: 'waiting on the task', finishReason: 'stop' },
      { content: 'all three done', finishReason: 'stop' },
    ];
    const history: Message[] = [
      { role: 'user', content: 'plan it' },
      {
        role: 'assistant',
        content: '1. Create `gen.ts`\n2. Update `shared.ts`\n3. Run `npm test`',
        planFinal: true,
      },
    ];
    const emitted: Message[] = [];
    await runTurn({
      userInput: 'execute the plan above',
      history,
      bundle: { ...makeBundle(), cwd: dir },
      config: makeConfig(),
      tools: [backgroundTaskTool, writeTool, bashTool],
      payloads: new PayloadStore(),
      onMessage: m => emitted.push(m),
      promptMode: 'agent',
    });
    const lines = info(emitted);
    const receipt = lines.find(l => l.startsWith('Background task 1 finished'));
    expect(receipt).toMatch(/; changed gen\.ts\)$/);
    expect(lines).toContain('Plan: all 3 steps have observed evidence (checklist complete).');
    const delivered = history.find(m => m.role === 'user' && m.harness);
    expect(delivered?.role === 'user' && delivered.background?.[0]).toMatchObject({
      id: 1,
      exitCode: 0,
      changes: { files: [expect.objectContaining({ path: 'gen.ts' })] },
    });
    await rm(dir, { recursive: true, force: true });
  });
});

describe('a bare sleep while a task runs', () => {
  beforeEach(() => {
    h.scripted = [];
    h.sent = [];
    waits = [];
  });

  it('is refused without running, and the task is still delivered once', async () => {
    h.scripted = [
      launch('sleep 0.4; echo suite-done'),
      {
        content: 'Waiting for the test run to finish.',
        toolCalls: [{ id: 'nap', name: 'bash', args: { command: 'sleep 45' } }],
        finishReason: 'tool_calls',
      },
      { content: 'waiting on the task', finishReason: 'stop' },
      { content: 'done', finishReason: 'stop' },
    ];
    const started = Date.now();
    const { history } = await run();
    expect(Date.now() - started).toBeLessThan(10_000);
    const nap = history.find(m => m.role === 'tool' && m.callId === 'nap');
    expect(nap?.role === 'tool' && nap.summary).toMatch(/^Not run: nothing to wait for/);
    const deliveries = history.filter(m => m.role === 'user' && m.harness);
    expect(deliveries).toHaveLength(1);
    expect(contentOf(deliveries[0])).toContain('suite-done');
  });
});
