import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ignore from 'ignore';
import { describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import { globTool } from '../tools/glob.js';
import { grepTool } from '../tools/grep.js';
import type { Config } from '../types.js';

// #1299 through the real tools: the repeat key leans on what their summaries leave out, which a
// hand-written summary in repeatedcall.test.ts cannot show.

const h = vi.hoisted(() => ({ scripted: [] as ModelResponse[] }));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async () => h.scripted.shift() ?? { content: 'done', toolCalls: undefined }),
}));

const { runTurn } = await import('./loop.js');

const cwd = mkdtempSync(join(tmpdir(), 'reika-searchrepeat-'));
for (const dir of ['a', 'b']) {
  mkdirSync(join(cwd, 'src', dir), { recursive: true });
  writeFileSync(join(cwd, 'src', dir, 'x.ts'), 'export const findMe = 1;\n');
}

const config: Config = {
  baseURL: 'http://localhost',
  apiKey: 'x',
  model: 'test',
  models: ['test'],
  maxTurns: 12,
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

async function payloadsOf(name: string, pattern: string, paths: string[]): Promise<string[]> {
  h.scripted = paths.map((path, n) => ({
    content: '',
    toolCalls: [{ id: `c${n}`, name, args: { pattern, path } }],
  }));
  const stored: string[] = [];
  const payloads = new PayloadStore();
  const put = payloads.put.bind(payloads);
  vi.spyOn(payloads, 'put').mockImplementation((...args) => {
    stored.push(String(args[0]));
    return put(...args);
  });
  await runTurn({
    userInput: 'where is findMe',
    history: [],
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
    config,
    tools: [grepTool, globTool],
    payloads,
    promptMode: 'agent',
    onMessage: () => {},
  });
  return stored;
}

describe.each([
  ['grep', 'findMe'],
  ['glob', '*.ts'],
])('repeat note on %s (#1299)', (name, pattern) => {
  it('stays off a search of another folder that finds the same number', async () => {
    const [first, second] = await payloadsOf(name, pattern, ['src/a', 'src/b']);
    expect(first).toContain('src/a/x.ts');
    expect(second).toContain('src/b/x.ts');
    expect(second).not.toContain('times this turn');
  });

  it('marks the same folder searched again under another spelling', async () => {
    const [, second] = await payloadsOf(name, pattern, ['src/a', join(cwd, 'src/a')]);
    expect(second).toContain('2 times this turn');
  });
});
