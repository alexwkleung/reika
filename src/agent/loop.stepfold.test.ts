import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ignore from 'ignore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message } from '../types.js';
import { readTool } from '../tools/read.js';
import { editTool } from '../tools/edit.js';
import { STEP_FOLD_MIN_CHARS, stepFoldDue } from './stepfold.js';

// Step fold (#1136), driven through the real runTurn with a scripted model: when a plan step is
// checked off on a tight window, one call-free round asks for a note, and the work since the plan
// is folded into it while the request and the plan stay.

const h = vi.hoisted(() => ({
  scripted: [] as ModelResponse[],
  captured: [] as {
    system: string;
    toolChoice?: 'none';
    trailingNote?: string;
    roles: string[];
  }[],
}));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(
    async (opts: {
      system: string;
      toolChoice?: 'none';
      trailingNote?: string;
      history: Message[];
    }) => {
      h.captured.push({
        system: opts.system,
        toolChoice: opts.toolChoice,
        trailingNote: opts.trailingNote,
        roles: opts.history.map(m => m.role),
      });
      return h.scripted.shift() ?? { content: 'done', toolCalls: undefined };
    },
  ),
}));

const { runTurn } = await import('./loop.js');

const FILLER = Array.from({ length: 120 }, (_, n) => `// filler line ${n} of the module`).join(
  '\n',
);
const PLAN = '1. Change the value in `a.ts`.\n2. Update `b.ts` to match.';
const NOTE = 'a.ts now exports a = 2; b.ts imports it on line 1 and needs the same value.';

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
    typecheck: false,
    // Two reads of these files put the prompt past half the compaction threshold, without a shed.
    contextWindow: 6000,
    ...over,
  };
}

const read = (path: string, id: string): ModelResponse => ({
  content: '',
  toolCalls: [{ id, name: 'read', args: { path } }],
});
const editA: ModelResponse = {
  content: '',
  toolCalls: [
    {
      id: 'e1',
      name: 'edit',
      args: { path: 'a.ts', old_string: 'export const a = 1;', new_string: 'export const a = 2;' },
    },
  ],
};

const saved = process.env.REIKA_STEP_FOLD;

describe('step fold (#1136)', () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'reika-stepfold-'));
    await writeFile(join(cwd, 'a.ts'), `export const a = 1;\n${FILLER}\n`, 'utf8');
    await writeFile(join(cwd, 'b.ts'), `import { a } from './a.js';\n${FILLER}\n`, 'utf8');
    h.scripted.length = 0;
    h.captured.length = 0;
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    if (saved === undefined) delete process.env.REIKA_STEP_FOLD;
    else process.env.REIKA_STEP_FOLD = saved;
  });

  async function run(scripted: ModelResponse[], over: Partial<Config> = {}): Promise<Message[]> {
    h.scripted.push(...scripted);
    const history: Message[] = [
      { role: 'user', content: 'plan the change', mode: 'plan' },
      { role: 'assistant', content: PLAN, planFinal: true },
    ];
    await runTurn({
      userInput: 'execute the plan above',
      history,
      bundle: makeBundle(cwd),
      config: makeConfig(over),
      tools: [readTool, editTool],
      payloads: new PayloadStore(),
      onMessage: () => {},
      promptMode: 'agent',
    });
    return history;
  }

  const noteRounds = () => h.captured.filter(c => c.toolChoice === 'none');

  it('asks for a note after a step is checked off and folds the work since the plan', async () => {
    process.env.REIKA_STEP_FOLD = '1';
    const history = await run([
      read('a.ts', 'r1'),
      read('b.ts', 'r2'),
      editA,
      { content: NOTE, toolCalls: undefined },
      { content: 'step 2 next', toolCalls: undefined },
    ]);
    expect(noteRounds()).toHaveLength(1);
    expect(noteRounds()[0].system + (noteRounds()[0].trailingNote ?? '')).toContain('step note');
    // The request and the plan stay; the reads and the edit are folded behind them.
    const plan = history.findIndex(m => m.role === 'assistant' && m.planFinal);
    expect(plan).toBeGreaterThanOrEqual(0);
    const fold = history[plan + 1];
    expect(fold.role).toBe('compaction');
    expect(fold.role === 'compaction' && fold.content).toContain(NOTE);
    expect(history.some(m => m.role === 'tool')).toBe(false);
    const cont = history[plan + 2];
    expect(cont.role === 'user' && cont.harness && cont.content).toContain('Continue with step 2');
    // The round after the fold sends the folded history, not the reads.
    const after = h.captured[h.captured.length - 1];
    expect(after.roles).not.toContain('tool');
  });

  // A tick means a file the step names was edited, not that the edit works. Folding a step whose
  // edit broke the build dropped the bytes the repair needed (#1146's runs), so the fold waits for
  // the edits to typecheck, and does not rerun tsc until another edit lands.
  it('holds the fold while the edits introduce type errors, and folds once they are fixed', async () => {
    process.env.REIKA_STEP_FOLD = '1';
    const runs = join(cwd, 'tsc-runs.log');
    const bin = join(cwd, 'node_modules', '.bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(cwd, 'tsconfig.json'), '{}', 'utf8');
    await writeFile(
      join(bin, 'tsc'),
      [
        '#!/bin/sh',
        `echo run >> "${runs}"`,
        `if grep -qI BREAKME "$PWD/a.ts"; then`,
        "  printf 'a.ts(1,1): error TS2322: BREAKME sentinel present.\\n'",
        'fi',
        'exit 0',
        '',
      ].join('\n'),
      'utf8',
    );
    await chmod(join(bin, 'tsc'), 0o755);
    const edit = (id: string, from: string, to: string): ModelResponse => ({
      content: '',
      toolCalls: [{ id, name: 'edit', args: { path: 'a.ts', old_string: from, new_string: to } }],
    });
    const tscRuns = async () => (await readFile(runs, 'utf8')).trim().split('\n').length;

    h.scripted.push(
      read('a.ts', 'r1'),
      read('b.ts', 'r2'),
      edit('e1', 'export const a = 1;', 'export const a = "BREAKME";'),
      read('b.ts', 'r3'),
      edit('e2', 'export const a = "BREAKME";', 'export const a = 2;'),
      { content: NOTE, toolCalls: undefined },
    );
    let runsAtNote = 0;
    const history: Message[] = [
      { role: 'user', content: 'plan the change', mode: 'plan' },
      { role: 'assistant', content: PLAN, planFinal: true },
    ];
    const { callModel } = await import('../provider/client.js');
    const real = vi.mocked(callModel).getMockImplementation()!;
    vi.mocked(callModel).mockImplementation(async o => {
      if (o.toolChoice === 'none') runsAtNote = await tscRuns();
      return real(o);
    });
    try {
      await runTurn({
        userInput: 'execute the plan above',
        history,
        bundle: makeBundle(cwd),
        config: makeConfig({ typecheck: true }),
        tools: [readTool, editTool],
        payloads: new PayloadStore(),
        onMessage: () => {},
        promptMode: 'agent',
      });
    } finally {
      vi.mocked(callModel).mockImplementation(real);
    }
    // The note round came after the fix, not after the breaking edit (calls: read, read, break,
    // read, fix, note).
    expect(h.captured.findIndex(c => c.toolChoice === 'none')).toBe(5);
    expect(noteRounds()).toHaveLength(1);
    expect(history.some(m => m.role === 'compaction')).toBe(true);
    // tsc before the note: the baseline, the check that held the fold, and the check after the fix.
    // The read between them reran nothing.
    expect(runsAtNote).toBe(3);
  });

  it('does not fold without a note', async () => {
    process.env.REIKA_STEP_FOLD = '1';
    const history = await run([
      read('a.ts', 'r1'),
      read('b.ts', 'r2'),
      editA,
      { content: '', toolCalls: undefined },
    ]);
    expect(noteRounds()).toHaveLength(1);
    expect(history.some(m => m.role === 'compaction')).toBe(false);
    expect(history.some(m => m.role === 'tool')).toBe(true);
  });

  it('does not fold on a roomy window', async () => {
    process.env.REIKA_STEP_FOLD = '1';
    const history = await run([read('a.ts', 'r1'), read('b.ts', 'r2'), editA], {
      contextWindow: 1_000_000,
    });
    expect(noteRounds()).toHaveLength(0);
    expect(history.some(m => m.role === 'compaction')).toBe(false);
  });

  it('never folds with the flag off', async () => {
    delete process.env.REIKA_STEP_FOLD;
    await run([read('a.ts', 'r1'), read('b.ts', 'r2'), editA]);
    expect(noteRounds()).toHaveLength(0);
  });
});

describe('stepFoldDue', () => {
  const base = { done: 1, doneAtLastFold: 0, total: 3, fill: 0.6, spanChars: STEP_FOLD_MIN_CHARS };
  it('folds when a new step settled under pressure with work behind it', () => {
    expect(stepFoldDue(base)).toBe(true);
  });
  it('holds off when nothing new settled, the plan is finished, the window is roomy or the span is small', () => {
    expect(stepFoldDue({ ...base, done: 0 })).toBe(false);
    expect(stepFoldDue({ ...base, done: 3 })).toBe(false);
    expect(stepFoldDue({ ...base, fill: 0.2 })).toBe(false);
    expect(stepFoldDue({ ...base, fill: undefined })).toBe(false);
    expect(stepFoldDue({ ...base, spanChars: 100 })).toBe(false);
  });
});
