import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ignore from 'ignore';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, Message } from '../types.js';

// #1204: `read` runs OCR only if the loop hands it a reader, and must not when a vision model is set.
const h = vi.hoisted(() => ({ scripted: [] as ModelResponse[] }));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async () => h.scripted.shift() ?? { content: 'done', toolCalls: undefined }),
}));
vi.mock('../ocr/system.js', () => ({
  systemOcr: () => async () => ({ ok: true, text: 'text from system OCR' }),
}));
vi.mock('../ocr/select.js', () => ({
  imageReader: () => async () => ({ ok: true, text: 'text from the vision model' }),
  figureReader: () => undefined,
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
};

async function readShot(cfg: Config): Promise<string | undefined> {
  const cwd = await mkdtemp(join(tmpdir(), 'reika-readocr-'));
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    await writeFile(join(cwd, 'shot.png'), png);
    h.scripted.push({
      content: '',
      toolCalls: [{ id: 'c1', name: 'read', args: { path: 'shot.png' } }],
    });
    const messages: Message[] = [];
    await runTurn({
      userInput: 'what does shot.png say',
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
      config: cfg,
      tools: defaultTools(cfg),
      payloads: new PayloadStore(),
      onMessage: m => messages.push(m),
    });
    return messages.find(m => m.role === 'tool')?.payload;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

describe('read on an image through the loop (#1204)', () => {
  beforeEach(() => {
    h.scripted.length = 0;
  });

  it('uses system OCR with no vision model', async () => {
    expect(await readShot(config)).toContain('text from system OCR');
  });

  it('uses the vision model when one is set', async () => {
    const payload = await readShot({ ...config, visionModel: 'vl' });
    expect(payload).toContain('text from the vision model');
    expect(payload).not.toContain('system OCR');
  });
});
