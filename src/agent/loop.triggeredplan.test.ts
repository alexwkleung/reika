import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ignore from 'ignore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message } from '../types.js';
import { readTool } from '../tools/read.js';
import { writeTool } from '../tools/write.js';
import {
  TRIGGER_MIN_FILES,
  TRIGGERED_PLAN_CONTINUE,
  triggeredPlanFrom,
  triggeredPlanReason,
} from './triggeredplan.js';

// Triggered plan (#1136), driven through the real runTurn with a scripted model: after enough
// distinct reads with no change the turn gets one call-free round asking for a plan, and a reply
// that parses as one becomes the turn's checklist.

const h = vi.hoisted(() => ({
  scripted: [] as ModelResponse[],
  captured: [] as { system: string; toolChoice?: 'none'; trailingNote?: string }[],
}));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async (opts: { system: string; toolChoice?: 'none'; trailingNote?: string }) => {
    h.captured.push({
      system: opts.system,
      toolChoice: opts.toolChoice,
      trailingNote: opts.trailingNote,
    });
    return h.scripted.shift() ?? { content: 'done', toolCalls: undefined };
  }),
}));

const { runTurn } = await import('./loop.js');

const read = (path: string, id: string): ModelResponse => ({
  content: '',
  toolCalls: [{ id, name: 'read', args: { path } }],
});
const PLAN = '1. Change `f0.ts` to export b.\n2. Update `f1.ts` to import it.';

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

function makeConfig(over: Partial<Config> = {}): Config {
  return {
    baseURL: 'http://localhost',
    apiKey: 'x',
    model: 'test',
    models: ['test'],
    maxTurns: 20,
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
    // Small enough that six short reads pass half the compaction threshold, which the file count
    // needs, and large enough that nothing is shed or folded.
    contextWindow: 3000,
    ...over,
  };
}

const saved = process.env.REIKA_TRIGGERED_PLAN;

describe('triggered plan (#1136)', () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'reika-trigplan-'));
    for (let n = 0; n < TRIGGER_MIN_FILES; n++) {
      await writeFile(join(cwd, `f${n}.ts`), `export const a${n} = ${n};\n`, 'utf8');
    }
    h.scripted.length = 0;
    h.captured.length = 0;
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    if (saved === undefined) delete process.env.REIKA_TRIGGERED_PLAN;
    else process.env.REIKA_TRIGGERED_PLAN = saved;
  });

  async function run(scripted: ModelResponse[], over: Partial<Config> = {}): Promise<Message[]> {
    h.scripted.push(...scripted);
    const history: Message[] = [];
    await runTurn({
      userInput: 'refactor the f files',
      history,
      bundle: makeBundle(cwd),
      config: makeConfig(over),
      tools: [readTool, writeTool],
      payloads: new PayloadStore(),
      onMessage: () => {},
    });
    return history;
  }

  const reads = () =>
    Array.from({ length: TRIGGER_MIN_FILES }, (_, n) => read(`f${n}.ts`, `r${n}`));

  it('asks for a plan after enough distinct reads and tracks the reply as the checklist', async () => {
    process.env.REIKA_TRIGGERED_PLAN = '1';
    const history = await run([...reads(), { content: PLAN, toolCalls: undefined }]);
    const planRound = h.captured[TRIGGER_MIN_FILES];
    expect(planRound.toolChoice).toBe('none');
    expect(planRound.system + (planRound.trailingNote ?? '')).toContain('plan request (reika');
    const plan = history.find(m => m.role === 'assistant' && m.planFinal) as
      | (Message & { role: 'assistant' })
      | undefined;
    expect(plan?.content).toBe(PLAN);
    expect(history.some(m => m.role === 'user' && m.content === TRIGGERED_PLAN_CONTINUE)).toBe(
      true,
    );
    // The round after the plan carries its checklist.
    const next = h.captured[TRIGGER_MIN_FILES + 1];
    expect(next.system + (next.trailingNote ?? '')).toContain('plan progress');
  });

  it('drops a reply that is not a plan and runs the round as before', async () => {
    process.env.REIKA_TRIGGERED_PLAN = '1';
    const history = await run([
      ...reads(),
      { content: 'I will keep reading.', toolCalls: undefined },
    ]);
    expect(history.some(m => m.role === 'assistant' && m.planFinal)).toBe(false);
    const next = h.captured[TRIGGER_MIN_FILES + 1];
    expect(next.system + (next.trailingNote ?? '')).not.toContain('plan progress');
  });

  it('asks only once per turn', async () => {
    process.env.REIKA_TRIGGERED_PLAN = '1';
    await run([...reads(), { content: 'no', toolCalls: undefined }, read('f0.ts', 'again')]);
    expect(h.captured.filter(c => c.toolChoice === 'none')).toHaveLength(1);
  });

  it('never asks on a roomy window, where six reads are ordinary exploration', async () => {
    process.env.REIKA_TRIGGERED_PLAN = '1';
    await run(reads(), { contextWindow: 1_000_000 });
    expect(h.captured.some(c => c.toolChoice === 'none')).toBe(false);
  });

  it('never asks with the flag off', async () => {
    delete process.env.REIKA_TRIGGERED_PLAN;
    await run(reads());
    expect(h.captured.some(c => c.toolChoice === 'none')).toBe(false);
  });

  it('never asks once the turn has made a change', async () => {
    process.env.REIKA_TRIGGERED_PLAN = '1';
    await run([
      {
        content: '',
        toolCalls: [{ id: 'w', name: 'write', args: { path: 'new.ts', content: 'x\n' } }],
      },
      ...reads(),
    ]);
    expect(h.captured.some(c => c.toolChoice === 'none')).toBe(false);
  });
});

describe('triggeredPlanReason', () => {
  const base = {
    round: 3,
    lastRound: false,
    editingStarted: false,
    hasPlan: false,
    filesRead: 0,
    shrinksThisTurn: 0,
    fill: 0.6,
  };
  it('counts files only past the fill share, and never with no known window', () => {
    const many = { ...base, filesRead: TRIGGER_MIN_FILES };
    expect(triggeredPlanReason({ ...many, fill: 0.2 })).toBeNull();
    expect(triggeredPlanReason({ ...many, fill: undefined })).toBeNull();
    expect(triggeredPlanReason({ ...base, fill: undefined, shrinksThisTurn: 1 })).toBe('trim');
  });
  it('fires on files read or a trim, and not otherwise', () => {
    expect(triggeredPlanReason({ ...base, filesRead: TRIGGER_MIN_FILES })).toBe('files');
    expect(triggeredPlanReason({ ...base, shrinksThisTurn: 1 })).toBe('trim');
    expect(triggeredPlanReason(base)).toBeNull();
  });
  it('never fires on round 0, the last round, after a change or with a plan already', () => {
    const due = { ...base, filesRead: TRIGGER_MIN_FILES };
    expect(triggeredPlanReason({ ...due, round: 0 })).toBeNull();
    expect(triggeredPlanReason({ ...due, lastRound: true })).toBeNull();
    expect(triggeredPlanReason({ ...due, editingStarted: true })).toBeNull();
    expect(triggeredPlanReason({ ...due, hasPlan: true })).toBeNull();
  });
});

describe('triggeredPlanFrom', () => {
  it('needs two steps and a named file', () => {
    expect(triggeredPlanFrom({ content: PLAN })?.steps).toHaveLength(2);
    expect(triggeredPlanFrom({ content: '1. Look around.\n2. Think more.' })).toBeNull();
    expect(triggeredPlanFrom({ content: '1. Change `a.ts`.' })).toBeNull();
  });
  it('falls back to the reasoning when the content is empty', () => {
    expect(triggeredPlanFrom({ content: '', reasoning: PLAN })?.text).toBe(PLAN);
  });
});
