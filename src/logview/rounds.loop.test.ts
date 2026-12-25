import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ignore from 'ignore';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import { subagentTool } from '../tools/subagent.js';
import type { Config, ContextBundle } from '../types.js';
import { createLogReader } from './rounds.js';

// The reader against the lines a real turn writes: rounds.test.ts pins its wording on typed-in
// lines, which would stay green if the loop's own lines moved.
const h = vi.hoisted(() => ({ scripted: [] as ModelResponse[] }));
vi.mock('../provider/client.js', () => ({ callModel: vi.fn(async () => h.scripted.shift()!) }));

const { runTurn } = await import('../agent/loop.js');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reika-logview-'));
  process.env.REIKA_DEBUG = '1';
  process.env.REIKA_DEBUG_FILE = join(dir, 'debug.log');
});
afterEach(() => {
  delete process.env.REIKA_DEBUG;
  delete process.env.REIKA_DEBUG_FILE;
  rmSync(dir, { recursive: true, force: true });
});

it('reads a turn with a subagent in it, nested under its parent', async () => {
  const usage = { promptTokens: 4000, completionTokens: 20, totalTokens: 4020, cachedTokens: 3000 };
  h.scripted.push(
    {
      content: '',
      toolCalls: [{ id: 's1', name: 'subagent', args: { task: 'look around' } }],
      finishReason: 'tool_calls',
      usage,
    },
    { content: 'Report: nothing here.', toolCalls: undefined, finishReason: 'stop', usage },
    { content: 'Done.', toolCalls: undefined, finishReason: 'stop', usage },
  );
  const bundle: ContextBundle = {
    projectSummary: '',
    repoMap: '',
    instructions: '',
    cwd: dir,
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
    maxTurns: 4,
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
  };
  await runTurn({
    userInput: 'go',
    history: [],
    bundle,
    config,
    tools: [subagentTool],
    payloads: new PayloadStore(),
    onMessage: () => {},
  });

  const reader = createLogReader();
  const rows = readFileSync(join(dir, 'debug.log'), 'utf8')
    .split('\n')
    .flatMap(l => reader.read(l))
    .map(r => `${r.nested ? '>' : ''}${r.level} ${r.text}`);
  expect(rows).toEqual([
    'turn turn 1 · agent mode',
    'good cache 75% reused · context 4.0k · wrote 20',
    '>turn subagent · agent mode',
    '>good cache 75% reused · context 4.0k · wrote 20',
    expect.stringMatching(/^call Subagent completed/),
    'good cache 75% reused · context 4.0k · wrote 20',
  ]);
});
