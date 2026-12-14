import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ignore from 'ignore';
import { describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, Tool } from '../types.js';

// A region read twice and then edited is not a loop on the round after the edit: the repeats were of
// bytes the edit replaced. Observed: an edit landed on DiffView.tsx 255-304 and the next round's read
// of 270 was refused as a loop on that same region.

const h = vi.hoisted(() => {
  delete process.env.REIKA_WITHDRAW_KEEP_TOOLS;
  return { scripted: [] as ModelResponse[] };
});
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async () => h.scripted.shift() ?? { content: 'done', toolCalls: undefined }),
}));

const { runTurn } = await import('./loop.js');

const cwd = mkdtempSync(join(tmpdir(), 'reika-readafteredit-'));
writeFileSync(join(cwd, 'app.ts'), 'export const a = 1;\n');
writeFileSync(join(cwd, 'other.ts'), 'export const b = 1;\n');

let version = 0;
const stubRead: Tool = {
  name: 'read',
  description: 'read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  run: async args => ({
    summary: `Read ${String(args.path)}`,
    payload: `export const a = ${version};`,
    contentHash: `${String(args.path)}:${version}`,
  }),
};
const stubEdit: Tool = {
  name: 'edit',
  description: 'edit a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  run: async args => {
    version++;
    return { summary: `Edited ${String(args.path)} at line 1 (+1 -1)` };
  },
};

const config: Config = {
  baseURL: 'http://localhost',
  apiKey: 'x',
  model: 'test',
  models: ['test'],
  maxTurns: 30,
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

async function readTwiceEditThenRead(edited: string): Promise<string | undefined> {
  version = 0;
  h.scripted.length = 0;
  const call = (id: string, name: string, args: Record<string, unknown>) =>
    h.scripted.push({ content: '', toolCalls: [{ id, name, args }] });
  call('r0', 'read', { path: 'app.ts', offset: 1 });
  call('r1', 'read', { path: 'app.ts', offset: 1 });
  call('e', 'edit', { path: edited });
  call('r2', 'read', { path: 'app.ts', offset: 5 });
  h.scripted.push({ content: 'done', toolCalls: undefined });
  const summaries: string[] = [];
  await runTurn({
    userInput: 'fix the bug',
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
    tools: [stubRead, stubEdit],
    payloads: new PayloadStore(),
    promptMode: 'agent',
    onMessage: m => {
      if (m.role === 'tool') summaries.push(m.summary);
    },
  });
  return summaries.at(-1);
}

describe('a landed edit clears the read repeats on its file', () => {
  it('does not pause reading of the file it just edited', async () => {
    expect(await readTwiceEditThenRead('app.ts')).toBe('Read app.ts');
  });

  it('still pauses when the edit was to another file', async () => {
    expect(await readTwiceEditThenRead('other.ts')).toMatch(/^read paused/);
  });
});
