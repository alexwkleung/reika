import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ignore from 'ignore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { CheckOutcome } from '../check/typecheck.js';
import { bashTool, readOnlyBashTool } from '../tools/bash.js';
import { editTool } from '../tools/edit.js';
import { writeTool } from '../tools/write.js';
import { defaultTools } from '../tools/index.js';
import { parallelSubagentTool, subagentTool } from '../tools/subagent.js';
import { THINKING_AFTER_MS, type SubagentRow, subagentRowDetail } from '../display/subagentrows.js';
import type { Config, Message, Tool, ToolCall } from '../types.js';
import {
  PARALLEL_FRAME,
  PARALLEL_NOTE,
  parallelSubagentCalls,
  queueApprovals,
  ROWS_COALESCE_MS,
  runSubagentsInParallel,
  parallelSubagentTools,
} from './parallelsubagents.js';
import { createFileClaims } from './fileclaims.js';

type Request = { system: string; tools: Tool[]; history: Message[]; signal?: AbortSignal };
const h = vi.hoisted(() => ({
  respond: (async () => ({ content: 'done' })) as (r: unknown) => Promise<unknown>,
}));
const checks = vi.hoisted(() => ({ outcomes: [] as unknown[], ran: 0 }));
vi.mock('../check/typecheck.js', async original => ({
  ...(await original<object>()),
  runTypecheck: vi.fn(async (): Promise<CheckOutcome> => {
    checks.ran += 1;
    return (checks.outcomes.shift() ?? { ran: true, diagnostics: [] }) as CheckOutcome;
  }),
}));
vi.mock('../provider/client.js', () => ({ callModel: vi.fn((r: unknown) => h.respond(r)) }));
const { runTurn } = await import('./loop.js');
const { seedPlanProgress } = await import('./plantrack.js');

const sub = (task: string, extra: Record<string, unknown> = {}): ToolCall => ({
  id: task,
  name: 'subagent',
  args: { task, ...extra },
});
const named = (name: string): Tool => ({ ...subagentTool, name });
const text = (m: Message): string => ('content' in m ? String(m.content) : '');
const API = 'https://api.example.com/v1';

// Unset is the default, which is on.
beforeEach(() => vi.stubEnv('REIKA_PARALLEL_SUBAGENTS', ''));
afterEach(() => vi.unstubAllEnvs());

describe('parallelSubagentCalls', () => {
  const held = (c: ToolCall) => c.name === 'read';
  const pick = (calls: ToolCall[], url = API) => parallelSubagentCalls(calls, url, held);

  it('takes two or more subagents on an API endpoint', () => {
    expect(pick([sub('a'), sub('b')])).toHaveLength(2);
    expect(pick([sub('a'), { id: 'r', name: 'read', args: {} }, sub('b')])).toHaveLength(2);
    expect(pick([sub('a')])).toBeNull();
  });

  it('stays sequential on a local endpoint and with the flag at 0', () => {
    expect(pick([sub('a'), sub('b')], 'http://127.0.0.1:8080/v1')).toBeNull();
    vi.stubEnv('REIKA_PARALLEL_SUBAGENTS', '0');
    expect(pick([sub('a'), sub('b')])).toBeNull();
  });

  it('stays sequential when a sibling would run', () => {
    expect(pick([sub('a'), sub('b'), { id: 'e', name: 'edit', args: {} }])).toBeNull();
  });
});

it('gives a parallel subagent file edits, a read-only bash and nothing opaque', () => {
  const tools = parallelSubagentTools(
    [
      ...['read', 'subagent', 'ask_user', 'background_task', 'mcp__x__y'].map(named),
      editTool,
      writeTool,
      bashTool,
    ],
    createFileClaims()(1),
    async () => {},
  );
  expect(tools.map(t => t.name)).toEqual(['read', 'edit', 'write', 'bash']);
  expect(tools[3]).toBe(readOnlyBashTool);
});

it('changes only the tool description, on an API and not with the flag at 0', () => {
  const offered = (subagentBaseURL?: string) =>
    defaultTools(undefined, { subagentBaseURL }).find(t => t.name === 'subagent');
  expect(offered(API)).toBe(parallelSubagentTool);
  expect(offered('http://127.0.0.1:8080/v1')).toBe(subagentTool);
  expect(offered()).toBe(subagentTool);
  expect(parallelSubagentTool.parameters).toBe(subagentTool.parameters);
  vi.stubEnv('REIKA_PARALLEL_SUBAGENTS', '0');
  expect(offered(API)).toBe(subagentTool);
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

  it('runs them together and returns the reports in call order', async () => {
    const { turn, messages, history, rows } = await run([sub('a'), sub('b'), sub('c')], API);
    await vi.waitFor(() => expect(inFlight).toEqual(['a', 'b', 'c']));
    for (const r of subRequests) {
      expect(r.tools.map(t => t.name)).toEqual(['read', 'edit']);
      expect(r.system).toContain(PARALLEL_FRAME);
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
    expect(receipts.map(text)).toEqual(['Ran 3 subagents in parallel (no tests or builds)']);
    expect(messages.indexOf(receipts[0])).toBeGreaterThan(
      messages.findIndex(m => text(m) === 'report a'),
    );
    const reports = results(history);
    expect(reports[0]).toContain('report a');
    expect(reports[0]).toContain(PARALLEL_NOTE);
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

  it('runs them one after another on a local endpoint', async () => {
    const local = 'http://127.0.0.1:8080/v1';
    const { turn, messages, history, rows } = await run([sub('a'), sub('b')], local);
    await vi.waitFor(() => expect(inFlight).toEqual(['a']));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(inFlight).toEqual(['a']);
    expect(subRequests[0].tools.map(t => t.name)).toEqual(['read', 'edit']);
    expect(subRequests[0].system).not.toContain(PARALLEL_FRAME);
    release.a({ content: 'report a' } as ModelResponse);
    await vi.waitFor(() => expect(inFlight).toEqual(['a', 'b']));
    release.b({ content: 'report b' } as ModelResponse);
    await turn;
    expect(results(history).join()).not.toContain(PARALLEL_NOTE);
    expect(rows).toEqual([]);
    expect(messages.some(m => m.role === 'system' && /in parallel/.test(m.content))).toBe(false);
  });

  it('an abort ends every one of them', async () => {
    const abort = new AbortController();
    const { turn, history } = await run([sub('a'), sub('b')], API, abort.signal);
    await vi.waitFor(() => expect(inFlight).toHaveLength(2));
    abort.abort();
    await turn.catch(() => {});
    expect(inFlight).toEqual(['a', 'b']);
    // They ran, so neither may be answered as a call that never started.
    expect(results(history)).toHaveLength(2);
    expect(results(history).join()).not.toContain('not run');
  });
});

describe('parallel subagents editing one tree (#1329)', () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'reika-parallel-'));
    checks.outcomes = [];
    checks.ran = 0;
  });
  afterEach(() => rm(cwd, { recursive: true, force: true }));

  const write = (path: string, content: string): ToolCall => ({
    id: path,
    name: 'write',
    args: { path, content },
  });
  const edit = (path: string, old_string: string, new_string: string): ToolCall => ({
    id: `${path}-${new_string}`,
    name: 'edit',
    args: { path, old_string, new_string },
  });

  // Each script is one subagent's replies in order; the parent answers 'finished' after the round.
  const run = async (
    scripts: Record<string, (ToolCall | string | Error)[]>,
    history: Message[] = [],
  ) => {
    const parentSaw: Message[][] = [];
    h.respond = async raw => {
      const r = raw as Request;
      const users = r.history.filter(m => m.role === 'user').map(text);
      const user = users.includes('go') ? 'go' : users[0];
      if (user === 'go') {
        parentSaw.push([...r.history]);
        return parentSaw.length === 1
          ? { content: '', toolCalls: Object.keys(scripts).map(t => sub(t)) }
          : { content: 'finished' };
      }
      const next = scripts[user].shift() ?? 'report';
      if (next instanceof Error) throw next;
      return typeof next === 'string' ? { content: next } : { content: '', toolCalls: [next] };
    };
    let plan: boolean[] = [];
    await runTurn({
      userInput: 'go',
      history,
      bundle: {
        projectSummary: '',
        repoMap: '',
        instructions: '',
        cwd,
        hash: 'test',
        fileIndex: [],
        ignore: ignore(),
        skills: [],
      },
      config: {
        baseURL: API,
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
      } as Config,
      tools: [named('read'), editTool, writeTool, parallelSubagentTool],
      payloads: new PayloadStore(),
      promptMode: 'agent',
      onMessage: () => {},
      onPlanProgress: steps => (plan = steps.map(s => s.done)),
    });
    const reports = history.flatMap(m =>
      m.role === 'tool' ? [`${m.summary}\n${m.payload ?? ''}`] : [],
    );
    return { reports, parentSaw, plan };
  };

  it('lands edits to different files and credits each to its own subagent', async () => {
    const { reports } = await run({
      a: [write('a.txt', 'one')],
      b: [write('b.txt', 'two')],
    });
    expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('one');
    expect(await readFile(join(cwd, 'b.txt'), 'utf8')).toBe('two');
    expect(reports[0]).toContain('changed 1 file: a.txt');
    expect(reports[0]).not.toContain('b.txt');
    expect(reports[1]).toContain('changed 1 file: b.txt');
  });

  it('refuses the second subagent on one file and tells the parent', async () => {
    const line = 'const value = compute(first, second);';
    await writeFile(join(cwd, 'same.txt'), `${line}\n`);
    const { reports } = await run({
      a: [edit('same.txt', line, `${line} // a`)],
      b: [edit(join(cwd, 'same.txt'), line, `${line} // b`)],
    });
    const after = await readFile(join(cwd, 'same.txt'), 'utf8');
    expect([`${line} // a\n`, `${line} // b\n`]).toContain(after);
    const loser = after.includes('// a') ? 1 : 0;
    expect(reports[loser]).toContain("this subagent's edits to same.txt were refused");
    expect(reports[loser]).not.toContain('changed 1 file');
    expect(reports[1 - loser]).toContain('changed 1 file: same.txt');
    expect(reports[1 - loser]).not.toContain('were refused');
  });

  it('checks a plan step off for each file they changed, live and on the next turn', async () => {
    const history: Message[] = [
      { role: 'user', content: 'plan it' },
      {
        role: 'assistant',
        content: '1. Create `a.txt`\n2. Create `b.txt`\n3. Create `c.txt`',
        planFinal: true,
      },
    ];
    const { plan } = await run({ a: [write('a.txt', 'one')], b: [write('b.txt', 'two')] }, history);
    expect(plan).toEqual([true, true, false]);
    expect(seedPlanProgress(history)?.map(s => s.done)).toEqual([true, true, false]);
  });

  it('names what a failed subagent had already changed', async () => {
    const { reports } = await run({
      a: [write('a.txt', 'one'), new Error('rate limited')],
      b: ['nothing to do'],
    });
    expect(reports[0]).toContain('rate limited (it had already changed a.txt)');
  });

  it('typechecks once around all of them and sends the parent the errors', async () => {
    await writeFile(join(cwd, 'tsconfig.json'), '{}');
    const diagnostic = { file: 'a.ts', line: 1, col: 1, code: 'TS2322', message: 'not a string' };
    checks.outcomes = [
      { ran: true, diagnostics: [] },
      { ran: true, diagnostics: [diagnostic] },
    ];
    const { parentSaw } = await run({
      a: [write('a.ts', 'export const a = 1;')],
      b: [write('b.ts', 'export const b = 2;')],
    });
    // The baseline, the check that found the error, and the one after the parent's next reply.
    expect(checks.ran).toBe(3);
    expect(text(parentSaw[2].at(-1)!)).toContain('not a string');
  });
});
