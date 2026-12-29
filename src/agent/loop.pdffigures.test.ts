import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ignore from 'ignore';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, FigureReader, Message } from '../types.js';

// #1237: the page budget is per turn, so every read in one must get the same reader, and the next
// turn a fresh one.
const h = vi.hoisted(() => ({
  scripted: [] as ModelResponse[],
  readers: [] as FigureReader[],
  fresh: false,
}));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async () => h.scripted.shift() ?? { content: 'done', toolCalls: undefined }),
}));
vi.mock('../ocr/select.js', () => ({
  imageReader: () => async () => ({ ok: true, text: '' }),
  figureReader: (config: Config) => ({
    describe: async () => ({ ok: true, text: '' }),
    local: true,
    budget: { used: 0, max: config.pdfVisionPages },
  }),
}));
vi.mock('../tools/_pdfread.js', () => ({
  readPdfText: async () => ({
    ok: true,
    text: 'words\n'.repeat(700),
    pages: [],
    scan: false,
    note: 'a PDF',
  }),
}));
vi.mock('../tools/_pdfdescribe.js', () => ({
  describePdfFigures: async (_pdf: unknown, _window: unknown, reader: FigureReader) => {
    h.readers.push(reader);
    return {
      text: 'described here',
      skipped: [],
      note: 'described page 2',
      shown: '',
      // #1363: what the vision model said, which rides the result to the row's preview.
      notes: [{ label: 'Page 2', text: 'chart on page 2' }],
      fresh: h.fresh,
    };
  },
}));

const { runTurn } = await import('./loop.js');
const { defaultTools } = await import('../tools/index.js');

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
  visionModel: 'vl',
  pdfVisionPages: 2,
};

type ToolMessage = Extract<Message, { role: 'tool' }>;

async function turn(cwd: string, reads: object[]): Promise<ToolMessage[]> {
  const results: ToolMessage[] = [];
  reads.forEach((args, i) => {
    const call = { id: `c${i}`, name: 'read', args: { path: 'doc.pdf', ...args } };
    h.scripted.push({ content: '', toolCalls: [call] });
  });
  await runTurn({
    userInput: 'read doc.pdf',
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
    tools: defaultTools(config),
    payloads: new PayloadStore(),
    onMessage: m => {
      if (m.role === 'tool') results.push(m);
    },
  });
  h.scripted.length = 0;
  return results;
}

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'reika-pdffigures-'));
  await writeFile(join(cwd, 'doc.pdf'), '%PDF-1.4\nbytes');
  h.readers.length = 0;
  h.fresh = false;
});
afterEach(() => rm(cwd, { recursive: true, force: true }));

it('gives every PDF read in a turn the same page budget, and the next turn a new one', async () => {
  const [result] = await turn(cwd, [{ limit: 1 }, { limit: 2 }]);
  await turn(cwd, [{ limit: 1 }]);
  const [first, second, next] = h.readers;
  expect(first.budget.max).toBe(2);
  expect(second).toBe(first);
  expect(next).not.toBe(first);
  expect(result.payload).toContain('described here');
  expect(result.rowNote).toBe('described page 2');
  expect(result.visionNotes).toEqual([{ label: 'Page 2', text: 'chart on page 2' }]);
});

// Each read moves on by three pages but returns the default 300 lines, so the same lines come back
// five times; the loop breaker paused reading at the sixth.
it('does not take paging through a PDF for its figures as a loop', async () => {
  const paging = Array.from({ length: 8 }, (_, i) => ({ offset: 1 + 40 * i }));
  h.fresh = true;
  const paged = await turn(cwd, paging);
  expect(paged.map(r => r.summary).filter(s => s.includes('paused'))).toEqual([]);
  h.fresh = false;
  const circling = await turn(cwd, paging);
  expect(circling.some(r => r.summary.includes('paused'))).toBe(true);
});
