import ignore from 'ignore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import { bashTool, readOnlyBashTool } from '../tools/bash.js';
import { defaultTools } from '../tools/index.js';
import { parallelSubagentTool, subagentTool } from '../tools/subagent.js';
import { THINKING_AFTER_MS, type SubagentRow, subagentRowDetail } from '../display/subagentrows.js';
import type { Config, Message, Tool, ToolCall } from '../types.js';
import {
  PARALLEL_READ_ONLY_FRAME,
  PARALLEL_READ_ONLY_NOTE,
  parallelSubagentCalls,
  queueApprovals,
  ROWS_COALESCE_MS,
  runSubagentsInParallel,
  readOnlySubagentTools,
} from './parallelsubagents.js';

type Request = { system: string; tools: Tool[]; history: Message[]; signal?: AbortSignal };
const h = vi.hoisted(() => ({
  respond: (async () => ({ content: 'done' })) as (r: unknown) => Promise<unknown>,
}));
vi.mock('../provider/client.js', () => ({ callModel: vi.fn((r: unknown) => h.respond(r)) }));
const { runTurn } = await import('./loop.js');

const sub = (task: string, extra: Record<string, unknown> = {}): ToolCall => ({
  id: task,
  name: 'subagent',
  args: { task, ...extra },
});
const named = (name: string): Tool => ({ ...subagentTool, name });
const text = (m: Message): string => ('content' in m ? String(m.content) : '');
const API = 'https://api.example.com/v1';

beforeEach(() => vi.stubEnv('REIKA_PARALLEL_SUBAGENTS', '1'));
afterEach(() => vi.unstubAllEnvs());

describe('parallelSubagentCalls', () => {
  const held = (c: ToolCall) => c.name === 'read';
  const pick = (calls: ToolCall[], url = API) => parallelSubagentCalls(calls, url, held);

  it('takes two or more subagents on an API endpoint', () => {
    expect(pick([sub('a'), sub('b')])).toHaveLength(2);
    expect(pick([sub('a'), { id: 'r', name: 'read', args: {} }, sub('b')])).toHaveLength(2);
    expect(pick([sub('a')])).toBeNull();
  });

  it('stays sequential on a local endpoint and with the flag off', () => {
    expect(pick([sub('a'), sub('b')], 'http://127.0.0.1:8080/v1')).toBeNull();
    vi.stubEnv('REIKA_PARALLEL_SUBAGENTS', '0');
    expect(pick([sub('a'), sub('b')])).toBeNull();
  });

  it('stays sequential when any call edits or a sibling would run', () => {
    expect(pick([sub('a'), sub('b', { edits: true })])).toBeNull();
    expect(pick([sub('a'), sub('b', { edits: 'true' })])).toBeNull();
    expect(pick([sub('a'), sub('b'), { id: 'e', name: 'edit', args: {} }])).toBeNull();
  });
});

it('gives a parallel subagent no tool that can change anything', () => {
  const tools = readOnlySubagentTools([
    ...['read', 'edit', 'write', 'subagent', 'ask_user', 'background_task', 'mcp__x__y'].map(named),
    bashTool,
  ]);
  expect(tools.map(t => t.name)).toEqual(['read', 'bash']);
  expect(tools[1]).toBe(readOnlyBashTool);
});

it('offers the edits argument only under the flag', () => {
  const offered = () => defaultTools().find(t => t.name === 'subagent');
  expect(offered()).toBe(parallelSubagentTool);
  vi.stubEnv('REIKA_PARALLEL_SUBAGENTS', '');
  expect(offered()).toBe(subagentTool);
});

it('asks one approval at a time and declines the ones waiting at an abort', async () => {
  const abort = new AbortController();
  const open: ((v: boolean) => void)[] = [];
  const ask = vi.fn((_: string) => new Promise<boolean>(resolve => open.push(resolve)));
  const queued = queueApprovals(ask, false, abort.signal);
  const answers = [queued('a'), queued('b'), queued('c')];
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
  open[0](true);
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
  abort.abort();
  open[1](false);
  expect(await Promise.all(answers)).toEqual([true, false, false]);
  expect(ask).toHaveBeenCalledTimes(2);
});

it('names the latest call without flashing the quick ones', async () => {
  vi.useFakeTimers();
  try {
    const seen: string[] = [];
    let latest: SubagentRow | undefined;
    const label = (row: SubagentRow) => subagentRowDetail(row, Date.now()).split(' · ').at(-1)!;
    const reads = (...paths: string[]): Message => ({
      role: 'assistant',
      content: '',
      toolCalls: paths.map(path => ({ id: path, name: 'read', args: { path } })),
    });
    const result: Message = { role: 'tool', callId: 'x', summary: 'Read' };
    const done = runSubagentsInParallel(
      [sub('a')],
      () => {},
      rows => {
        if (!rows) return;
        latest = rows[0];
        seen.push(label(rows[0]));
      },
      async (_, hold) => {
        hold(reads('src/a.ts', 'src/b.ts'));
        hold(result);
        hold(result);
        await new Promise(resolve => setTimeout(resolve, 20_000));
        hold(reads('src/c.ts'));
        await new Promise(resolve => setTimeout(resolve, 1000));
        hold(result);
        return { summary: 'ok' };
      },
    );
    await vi.advanceTimersByTimeAsync(ROWS_COALESCE_MS);
    // a.ts came and went inside the window; b.ts had returned by its end, and says so.
    expect(seen).toEqual(['Thinking', 'Read b.ts']);
    expect(latest!.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(THINKING_AFTER_MS);
    expect(label(latest!)).toBe('Read b.ts, thinking');
    await vi.advanceTimersByTimeAsync(21_000);
    await done;
    // c.ts is slow, so it is named while it runs.
    expect(seen).toEqual(['Thinking', 'Read b.ts', 'Reading c.ts', 'done']);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('does not show a quick call another subagent’s finish lands in the middle of', async () => {
  vi.useFakeTimers();
  try {
    const seen: string[] = [];
    const done = runSubagentsInParallel(
      [sub('a'), sub('b')],
      () => {},
      rows => rows && seen.push(subagentRowDetail(rows[1], Date.now()).split(' · ').at(-1)!),
      async (task, hold) => {
        if (task === 'b') {
          hold({
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'r', name: 'read', args: { path: 'b.ts' } }],
          });
          await new Promise(resolve => setTimeout(resolve, 20));
          hold({ role: 'tool', callId: 'r', summary: 'Read' });
          await new Promise(resolve => setTimeout(resolve, 1000));
        } else await new Promise(resolve => setTimeout(resolve, 10));
        return { summary: 'ok' };
      },
    );
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    expect([...new Set(seen)]).toEqual(['Thinking', 'Read b.ts', 'done']);
  } finally {
    vi.useRealTimers();
  }
});

describe('runTurn with several subagents in a round', () => {
  // Each subagent's model call waits until released, so a test sees which are in flight together.
  let inFlight: string[];
  let release: Record<string, (r: ModelResponse | Error) => void>;
  let subRequests: Request[];

  const run = async (calls: ToolCall[], baseURL: string, signal?: AbortSignal) => {
    inFlight = [];
    release = {};
    subRequests = [];
    let parentRounds = 0;
    h.respond = async raw => {
      const r = raw as Request;
      const user = r.history.find(m => m.role === 'user')?.content ?? '';
      if (user === 'go') {
        parentRounds += 1;
        return parentRounds === 1 ? { content: '', toolCalls: calls } : { content: 'finished' };
      }
      subRequests.push(r);
      inFlight.push(user);
      return new Promise((resolve, reject) => {
        release[user] = v => (v instanceof Error ? reject(v) : resolve(v));
        r.signal?.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        );
      });
    };
    const messages: Message[] = [];
    const history: Message[] = [];
    const config = {
      baseURL,
      apiKey: 'x',
      model: 'test',
      models: ['test'],
      maxTurns: 10,
      repoMapBudget: 1000,
      autoApprove: 'bypass',
      subagentMaxTurns: 3,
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
    } as Config;
    const rows: (SubagentRow[] | null)[] = [];
    const turn = runTurn({
      onSubagentRows: r => rows.push(r),
      userInput: 'go',
      history,
      bundle: {
        projectSummary: '',
        repoMap: '',
        instructions: '',
        cwd: '/',
        hash: 'test',
        fileIndex: [],
        ignore: ignore(),
        skills: [],
      },
      config,
      tools: [named('read'), named('edit'), parallelSubagentTool],
      payloads: new PayloadStore(),
      onMessage: m => messages.push(m),
      signal,
    });
    return { turn, messages, history, rows };
  };
  const results = (history: Message[]) =>
    history.flatMap(m => (m.role === 'tool' ? [`${m.summary} ${m.payload ?? ''}`] : []));

  it('runs them together, read-only, and returns the reports in call order', async () => {
    const { turn, messages, history, rows } = await run([sub('a'), sub('b'), sub('c')], API);
    await vi.waitFor(() => expect(inFlight).toEqual(['a', 'b', 'c']));
    for (const r of subRequests) {
      expect(r.tools.map(t => t.name)).toEqual(['read']);
      expect(r.system).toContain(PARALLEL_READ_ONLY_FRAME);
    }
    // Out of order, and one of them failing.
    release.c({ content: 'report c' } as ModelResponse);
    await vi.waitFor(() => expect(messages.some(m => text(m) === 'report c')).toBe(true));
    expect(rows.at(-1)!.map(r => r.ended?.failed)).toEqual([undefined, undefined, false]);
    release.b(new Error('rate limited'));
    release.a({ content: 'report a' } as ModelResponse);
    await turn;

    expect(rows.at(-2)!.map(r => r.ended?.failed)).toEqual([false, true, false]);
    expect(rows.at(-1)).toBeNull();
    // Said once, after the runs: while they go, the live header says it.
    const receipts = messages.filter(m => m.role === 'system' && /in parallel/.test(m.content));
    expect(receipts.map(text)).toEqual(['Ran 3 subagents in parallel (read-only)']);
    expect(messages.indexOf(receipts[0])).toBeGreaterThan(
      messages.findIndex(m => text(m) === 'report a'),
    );
    const reports = results(history);
    expect(reports[0]).toContain('report a');
    expect(reports[0]).toContain(PARALLEL_READ_ONLY_NOTE);
    expect(reports[1]).toContain('rate limited');
    expect(reports[2]).toContain('report c');
    // Each block is contiguous: c's header, then only c's rows until a's header.
    const nested = messages
      .filter(m => 'nested' in m && m.nested)
      .map(m => text(m).replace(/ · \d+s/, ''));
    const from = nested.indexOf('Subagent 3 of 3: c');
    expect(from).toBeGreaterThan(-1);
    expect(nested.slice(from, from + 3)).toEqual(['Subagent 3 of 3: c', 'c', 'report c']);
  });

  it.each([
    ['a local endpoint', 'http://127.0.0.1:8080/v1', {}],
    ['an edits call', API, { edits: true }],
  ])('runs them one after another with %s', async (_, url, extra) => {
    const { turn, messages, history, rows } = await run([sub('a', extra), sub('b')], url);
    await vi.waitFor(() => expect(inFlight).toEqual(['a']));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(inFlight).toEqual(['a']);
    expect(subRequests[0].tools.map(t => t.name)).toEqual(['read', 'edit']);
    expect(subRequests[0].system).not.toContain(PARALLEL_READ_ONLY_FRAME);
    release.a({ content: 'report a' } as ModelResponse);
    await vi.waitFor(() => expect(inFlight).toEqual(['a', 'b']));
    release.b({ content: 'report b' } as ModelResponse);
    await turn;
    expect(results(history).join()).not.toContain(PARALLEL_READ_ONLY_NOTE);
    expect(rows).toEqual([]);
    expect(messages.some(m => m.role === 'system' && /in parallel/.test(m.content))).toBe(false);
  });

  it('an abort ends every one of them', async () => {
    const abort = new AbortController();
    const { turn } = await run([sub('a'), sub('b')], API, abort.signal);
    await vi.waitFor(() => expect(inFlight).toHaveLength(2));
    abort.abort();
    await turn.catch(() => {});
    expect(inFlight).toEqual(['a', 'b']);
  });
});
