import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ignore from 'ignore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import { bashTool } from '../tools/bash.js';
import { readTool } from '../tools/read.js';
import { writeTool } from '../tools/write.js';
import type { Config, Message } from '../types.js';
import { SUBAGENT_REPORT_DIRECTIVE } from './subagentreport.js';

// The progress-extended subagent cap (#1137) through the real runTurn: which round becomes the
// report round, and that a report still comes back wherever the cap ends up.
const h = vi.hoisted(() => ({
  scripted: [] as ModelResponse[],
  sent: [] as { toolChoice?: 'none'; text: string }[],
}));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(
    async (o: {
      system: string;
      trailingNote?: string;
      toolChoice?: 'none';
      history: Message[];
    }) => {
      h.sent.push({ toolChoice: o.toolChoice, text: o.system + (o.trailingNote ?? '') });
      // The real client freezes each payload at the bytes it sent; unfrozen, the estimate prices
      // them at whatever still fits and the context never fills.
      for (const m of o.history)
        if (m.role === 'tool' && m.payload) m.rendered ??= `${m.summary}\n\n${m.payload}`;
      return h.scripted.shift() ?? { content: 'Report: all of it', toolCalls: undefined };
    },
  ),
}));

const { runTurn } = await import('./loop.js');

const FILES = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'g.ts'];
let n = 0;
const read = (path: string): ModelResponse => ({
  content: '',
  toolCalls: [{ id: `c${n++}`, name: 'read', args: { path } }],
});
const write = (path: string): ModelResponse => ({
  content: '',
  toolCalls: [{ id: `c${n++}`, name: 'write', args: { path, content: 'export const z = 1;\n' } }],
});
// Chained, so it is not recognized as a one-file read.
const bash = (text: string): ModelResponse => ({
  content: '',
  toolCalls: [{ id: `c${n++}`, name: 'bash', args: { command: `echo ${text}; true` } }],
});

describe('progress-extended subagent cap (#1137)', () => {
  let cwd: string;
  const saved = process.env.REIKA_SUBAGENT_EXTEND;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'reika-subextend-'));
    for (const f of FILES) await writeFile(join(cwd, f), `export const x = '${f}';\n`, 'utf8');
    h.scripted.length = 0;
    h.sent.length = 0;
    process.env.REIKA_SUBAGENT_EXTEND = '1';
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.REIKA_SUBAGENT_EXTEND;
    else process.env.REIKA_SUBAGENT_EXTEND = saved;
    await rm(cwd, { recursive: true, force: true });
  });

  async function run(script: ModelResponse[], over: Partial<Config> = {}, reportAtCap = true) {
    const history: Message[] = [];
    const shown: Message[] = [];
    const shrinks: number[] = [];
    h.scripted.push(...script);
    await runTurn({
      userInput: 'trace it',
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
        baseURL: 'http://localhost',
        apiKey: 'x',
        model: 'test',
        models: ['test'],
        maxTurns: 3,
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
        ...over,
      },
      tools: [readTool, writeTool, bashTool],
      payloads: new PayloadStore(),
      onMessage: m => shown.push(m),
      onShrink: e => shrinks.push(e.round),
      reportAtCap,
    });
    const last = history.at(-1) as Message & { role: 'assistant' };
    const reportRound = h.sent.findIndex(s => s.toolChoice === 'none') + 1;
    const notices = shown.filter(m => m.role === 'system').map(m => m.content);
    return { last, reportRound, notices, shrinks };
  }

  it('moves the report round while new files are read, and stops at twice the cap', async () => {
    const { last, reportRound, notices } = await run(FILES.map(read));
    expect(reportRound).toBe(6);
    expect(h.sent).toHaveLength(6);
    expect(h.sent.filter(s => s.text.includes(SUBAGENT_REPORT_DIRECTIVE))).toHaveLength(1);
    expect(h.sent[5].text).toContain(SUBAGENT_REPORT_DIRECTIVE);
    expect(last.content).not.toContain('reached max turns');
    expect(notices).toEqual(['Subagent still making progress — extended to 6 rounds']);
  });

  it('extends on one landed edit', async () => {
    const { reportRound } = await run([write('new.ts'), ...FILES.map(read)]);
    expect(reportRound).toBe(6);
  });

  // The run this came from: six rounds of piped greps, cut off one round before the edit.
  it('extends once on new command output, then wants an edit or new lines', async () => {
    const script = Array.from({ length: 12 }, (_, i) => bash(`line${i}`));
    const { reportRound } = await run(script, { maxTurns: 4 });
    expect(reportRound).toBe(7);
  });

  it('extends again when the extra rounds land an edit', async () => {
    const script = [...['a', 'b', 'c', 'd', 'e'].map(bash), write('new.ts'), ...FILES.map(read)];
    const { reportRound } = await run(script, { maxTurns: 4 });
    expect(reportRound).toBe(8);
  });

  it('does not take the same output twice for progress', async () => {
    const { reportRound } = await run([bash('same'), bash('same'), bash('same')], { maxTurns: 4 });
    expect(reportRound).toBe(4);
  });

  it('reports at the cap when only one round read anything new', async () => {
    const { last, reportRound } = await run([read('a.ts'), read('missing.ts')]);
    expect(reportRound).toBe(3);
    expect(last.content).toBe('Report: all of it');
  });

  // On this window the fourth request is the first that would trim.
  it.each([
    ['is about to trim', 4],
    ['has trimmed', 5],
  ])('reports at the cap when the context %s, whatever the progress', async (_, maxTurns) => {
    const big = Array.from({ length: 290 }, (_, i) => `export const v${i} = '${'x'.repeat(90)}';`);
    for (const f of FILES) await writeFile(join(cwd, f), big.join('\n'), 'utf8');
    const { reportRound } = await run(FILES.map(read), { contextWindow: 16000, maxTurns });
    expect(reportRound).toBe(maxTurns);
  });

  // The small-window case #1137's gate refused outright: one shed early, then new files every round.
  it('extends after an early trim when the subagent has moved on and the rounds fit', async () => {
    const big = Array.from({ length: 290 }, (_, i) => `export const v${i} = '${'x'.repeat(90)}';`);
    const bigFiles = Array.from({ length: 9 }, (_, i) => `big${i}.ts`);
    for (const f of bigFiles) await writeFile(join(cwd, f), big.join('\n'), 'utf8');
    const { notices, shrinks } = await run([...bigFiles, ...FILES].map(read), {
      contextWindow: 64000,
      maxTurns: 14,
    });
    expect(shrinks).toEqual([8]);
    expect(notices.filter(t => t.startsWith('Subagent still making progress'))).toEqual([
      'Subagent still making progress — extended to 17 rounds',
      'Subagent still making progress — extended to 20 rounds',
    ]);
  });

  it('leaves the cap alone with the flag off', async () => {
    delete process.env.REIKA_SUBAGENT_EXTEND;
    const { reportRound, notices } = await run(FILES.map(read));
    expect(reportRound).toBe(3);
    expect(notices).toEqual([]);
  });

  it('never extends a turn that is not a subagent', async () => {
    const { last } = await run(FILES.map(read), {}, false);
    expect(h.sent).toHaveLength(3);
    expect(last.content).toContain('reached max turns of 3');
  });
});
