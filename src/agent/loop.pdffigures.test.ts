import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import ignore from 'ignore';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, FigureReader } from '../types.js';

// #1237: the page budget is per turn, so every read in one must get the same reader, and the next
// turn a fresh one.
const h = vi.hoisted(() => ({ scripted: [] as ModelResponse[], readers: [] as FigureReader[] }));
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
  readPdfText: async () => ({ ok: true, text: 'words\n', pages: [], scan: false, note: 'a PDF' }),
}));
vi.mock('../tools/_pdfdescribe.js', () => ({
  describePdfFigures: async (_pdf: unknown, _window: unknown, reader: FigureReader) => {
    h.readers.push(reader);
    return { text: 'described here', skipped: [], note: 'described page 2', shown: '' };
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

it('gives every PDF read in a turn the same page budget, and the next turn a new one', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'reika-pdffigures-'));
  try {
    await writeFile(join(cwd, 'doc.pdf'), '%PDF-1.4\nbytes');
    const payloads: (string | undefined)[] = [];
    const rowNotes: (string | undefined)[] = [];
    const turn = async (reads: number) => {
      for (let i = 1; i <= reads; i++) {
        const args = { path: 'doc.pdf', limit: i };
        h.scripted.push({ content: '', toolCalls: [{ id: `c${i}`, name: 'read', args }] });
      }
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
          if (m.role !== 'tool') return;
          payloads.push(m.payload);
          rowNotes.push(m.rowNote);
        },
      });
    };
    await turn(2);
    await turn(1);
    const [first, second, next] = h.readers;
    expect(first.budget.max).toBe(2);
    expect(second).toBe(first);
    expect(next).not.toBe(first);
    expect(payloads[0]).toContain('described here');
    expect(rowNotes[0]).toBe('described page 2');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
