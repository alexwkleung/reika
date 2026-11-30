import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ignore from 'ignore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message } from '../types.js';
import { writeTool } from '../tools/write.js';

// A subagent's report round is its last: a done-gate that sends it back there falls out to the
// round-cap stop, whose message then replaces the report the parent receives. Seen on 7 of 66
// saved subagent reports, every one from a subagent that edited and left type errors.

const h = vi.hoisted(() => ({ scripted: [] as ModelResponse[] }));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async () => h.scripted.shift() ?? { content: 'done', toolCalls: undefined }),
}));

const { runTurn } = await import('./loop.js');

const TSC_SHIM = `#!/bin/sh
if grep -rqI BREAKME "$PWD/src" 2>/dev/null; then
  printf 'src/app.ts(1,1): error TS2322: BREAKME sentinel present.\\n'
fi
exit 0
`;

function makeBundle(cwd: string): ContextBundle {
  return {
    projectSummary: '',
    repoMap: '',
    instructions: '',
    cwd,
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
    maxTurns: 2,
    repoMapBudget: 1000,
    autoApprove: 'bypass',
    subagentMaxTurns: 2,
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
}

async function runSubagent(cwd: string): Promise<Message[]> {
  const history: Message[] = [];
  await runTurn({
    userInput: 'implement it',
    history,
    bundle: makeBundle(cwd),
    config: makeConfig(),
    tools: [writeTool],
    payloads: new PayloadStore(),
    onMessage: () => {},
    reportAtCap: true,
  });
  return history;
}

const lastAssistant = (history: Message[]) =>
  [...history].reverse().find(m => m.role === 'assistant') as Message & { role: 'assistant' };

describe('subagent report round is never sent back', () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'reika-subgates-'));
    await writeFile(join(cwd, 'tsconfig.json'), '{}', 'utf8');
    const bin = join(cwd, 'node_modules', '.bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'tsc'), TSC_SHIM, 'utf8');
    await chmod(join(bin, 'tsc'), 0o755);
    h.scripted.length = 0;
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it('keeps the report and carries the type errors its edits introduced', async () => {
    h.scripted.push(
      {
        content: '',
        toolCalls: [
          { id: 'w1', name: 'write', args: { path: 'src/app.ts', content: 'BREAKME\n' } },
        ],
      },
      { content: 'Report: wrote src/app.ts; the export is not wired yet.', toolCalls: undefined },
    );
    const history = await runSubagent(cwd);
    const last = lastAssistant(history);
    expect(last.content).toContain('Report: wrote src/app.ts');
    expect(last.content).toContain('BREAKME sentinel present');
    expect(
      history.some(m => m.role === 'assistant' && m.content.includes('reached max turns')),
    ).toBe(false);
  });

  it('commits an empty report rather than asking again past the cap', async () => {
    h.scripted.push(
      {
        content: '',
        toolCalls: [{ id: 'w1', name: 'write', args: { path: 'src/ok.ts', content: 'ok\n' } }],
      },
      { content: '', toolCalls: undefined },
    );
    const history = await runSubagent(cwd);
    expect(
      history.some(m => m.role === 'assistant' && m.content.includes('reached max turns')),
    ).toBe(false);
  });
});
