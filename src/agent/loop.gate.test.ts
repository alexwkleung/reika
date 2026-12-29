import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ignore from 'ignore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message, Tool } from '../types.js';
import { editTool } from '../tools/edit.js';
import { writeTool } from '../tools/write.js';
import { bashTool } from '../tools/bash.js';
import { runningSandboxed } from '../tools/_sandbox.js';

// Drive the real runTurn loop with a scripted model and a fake `tsc` so the post-edit typecheck
// gate's control flow (capture baseline → check at done → send back → re-check → finish / commit
// dirty / fail open) is exercised end to end, deterministically and offline.

const h = vi.hoisted(() => ({ scripted: [] as ModelResponse[] }));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async () => h.scripted.shift() ?? { content: 'done', toolCalls: undefined }),
}));

const { runTurn } = await import('./loop.js');
const { callModel } = await import('../provider/client.js');

const finalResponse = (content = 'done'): ModelResponse => ({ content, toolCalls: undefined });
const writeResponse = (path: string, content: string): ModelResponse => ({
  content: '',
  toolCalls: [{ id: 'w1', name: 'write', args: { path, content } }],
});
const editResponse = (path: string, oldStr: string, newStr: string): ModelResponse => ({
  content: '',
  toolCalls: [{ id: 'e1', name: 'edit', args: { path, old_string: oldStr, new_string: newStr } }],
});
const bashResponse = (command: string): ModelResponse => ({
  content: '',
  toolCalls: [{ id: 'b1', name: 'bash', args: { command } }],
});

// A fake tsc: emits a parseable diagnostic iff any file under src/ still contains the BREAKME
// sentinel, so an edit that writes it "breaks" the build and one that removes it "fixes" it. Ignores
// all the real flags (-p, --noEmit, …); the runner only cares about the binary's stdout.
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

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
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
    ...overrides,
  };
}

async function run(
  cwd: string,
  tools: Tool[] = [editTool, writeTool],
  config: Config = makeConfig(),
  requestApproval?: () => Promise<boolean>,
): Promise<{ history: Message[]; messages: Message[] }> {
  const messages: Message[] = [];
  const history: Message[] = [];
  await runTurn({
    userInput: 'do the task',
    history,
    bundle: makeBundle(cwd),
    config,
    tools,
    payloads: new PayloadStore(),
    onMessage: m => messages.push(m),
    requestApproval,
  });
  return { history, messages };
}

describe('post-edit typecheck gate (integration)', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'reika-gate-'));
    await writeFile(join(cwd, 'tsconfig.json'), '{}', 'utf8');
    h.scripted.length = 0;
    vi.mocked(callModel).mockClear();
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  async function installTsc() {
    const dir = join(cwd, 'node_modules', '.bin');
    await mkdir(dir, { recursive: true });
    const bin = join(dir, 'tsc');
    await writeFile(bin, TSC_SHIM, 'utf8');
    await chmod(bin, 0o755);
  }

  it('sends the model back to fix a type error its edit introduced, then finishes clean', async () => {
    await installTsc();
    h.scripted.push(
      // round 1: write a file containing the sentinel (introduces the error)
      writeResponse('src/app.ts', 'export const n = "BREAKME";\n'),
      // round 2: declare done — the gate should intercept and send it back
      finalResponse('all done'),
      // round 3: fix it by removing the sentinel
      editResponse('src/app.ts', '"BREAKME"', '0'),
      // round 4: declare done again — now clean, the gate lets it finish
      finalResponse('fixed and done'),
    );

    const { history, messages } = await run(cwd);

    // The gate consumed all four scripted rounds (it did not finish at round 2).
    expect(vi.mocked(callModel)).toHaveBeenCalledTimes(4);
    // The introduced error was carried back to the model as a user message.
    const sentBack = history.filter(
      (m): m is Extract<Message, { role: 'user' }> =>
        m.role === 'user' && m.content.includes('BREAKME sentinel present'),
    );
    expect(sentBack).toHaveLength(1);
    expect(sentBack[0].content).toContain('introduced 1 new type error');
    // Harness-authored, not a turn boundary: without the flag the task-spec pin re-elects to the
    // next tool result (#287).
    expect(sentBack[0].harness).toBe(true);
    // The user saw the send-back warning, then a clean-pass confirmation once fixed.
    expect(messages.some(m => m.role === 'system' && m.content.includes('sent back to fix'))).toBe(
      true,
    );
    expect(messages.some(m => m.role === 'system' && m.content.includes('Typecheck passed'))).toBe(
      true,
    );
    // The fix actually landed on disk.
    const onDisk = await readFile(join(cwd, 'src', 'app.ts'), 'utf8');
    expect(onDisk).not.toContain('BREAKME');
  });

  it('does not fire when the edit introduces no new errors', async () => {
    await installTsc();
    h.scripted.push(writeResponse('src/app.ts', 'export const n = 0;\n'), finalResponse('done'));

    const { history, messages } = await run(cwd);

    // Just the write round and the (clean) final round — no send-back.
    expect(vi.mocked(callModel)).toHaveBeenCalledTimes(2);
    expect(history.some(m => m.role === 'user' && m.content.includes('BREAKME'))).toBe(false);
    // The clean check still leaves a visible, persistent confirmation line.
    expect(messages.some(m => m.role === 'system' && m.content.includes('Typecheck passed'))).toBe(
      true,
    );
  });

  it('gates an edit made through the shell, not just through the edit tools', async () => {
    // A heredoc is how a model with only bash writes a file. Before the gate keyed on `willMutate`
    // no baseline was captured for it, so the turn finished on code that no longer compiled.
    await installTsc();
    h.scripted.push(
      bashResponse('mkdir -p src && cat > src/app.ts <<\'EOF\'\nexport const n = "BREAKME";\nEOF'),
      finalResponse('all done'),
      // A rewrite rather than `sed -i ''`, which is BSD-only: GNU sed reads `''` as the script.
      bashResponse("cat > src/app.ts <<'EOF'\nexport const n = 0;\nEOF"),
      finalResponse('fixed and done'),
    );

    const { history, messages } = await run(cwd, [bashTool]);

    expect(vi.mocked(callModel)).toHaveBeenCalledTimes(4);
    const sentBack = history.filter(
      (m): m is Extract<Message, { role: 'user' }> =>
        m.role === 'user' && m.content.includes('BREAKME sentinel present'),
    );
    expect(sentBack).toHaveLength(1);
    expect(sentBack[0].harness).toBe(true);
    expect(messages.some(m => m.role === 'system' && m.content.includes('Typecheck passed'))).toBe(
      true,
    );
    const onDisk = await readFile(join(cwd, 'src', 'app.ts'), 'utf8');
    expect(onDisk).not.toContain('BREAKME');
  });

  it('runs no tsc on a turn that only edits files tsc never reads', async () => {
    // A docs-only turn used to pay a baseline and a final check, then report a pass its edits
    // could not have earned. Nothing type-relevant changed, so nothing is checked or reported.
    await installTsc();
    h.scripted.push(writeResponse('README.md', '# notes\n'), finalResponse('done'));

    const { messages } = await run(cwd);

    expect(vi.mocked(callModel)).toHaveBeenCalledTimes(2);
    expect(messages.some(m => m.role === 'system' && m.content.includes('Typecheck'))).toBe(false);
  });

  it('reports no pass for an edit in another worktree, which its tsc never reads', async () => {
    await installTsc();
    const other = await mkdtemp(join(tmpdir(), 'reika-gate-other-'));
    try {
      const file = join(other, 'src', 'app.ts');
      h.scripted.push(writeResponse(file, 'export const n = "BREAKME";\n'), finalResponse('done'));

      // The write leaves the project, so it needs a gate that says yes; `bypass` refuses it.
      const { messages } = await run(cwd, [writeTool], makeConfig(), async () => true);

      expect(await readFile(file, 'utf8')).toContain('BREAKME');
      expect(messages.some(m => m.role === 'system' && m.content.includes('Typecheck'))).toBe(
        false,
      );
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it('still gates a .ts edit that follows a docs edit in the same turn', async () => {
    // The reason the baseline is deferred rather than skipped: deciding at the first mutating call
    // would leave the gate off for the whole turn, and this .ts edit would finish unchecked.
    await installTsc();
    h.scripted.push(
      writeResponse('CHANGELOG.md', '- a line\n'),
      writeResponse('src/app.ts', 'export const n = "BREAKME";\n'),
      finalResponse('all done'),
      editResponse('src/app.ts', '"BREAKME"', '0'),
      finalResponse('fixed and done'),
    );

    const { history } = await run(cwd);

    expect(vi.mocked(callModel)).toHaveBeenCalledTimes(5);
    expect(
      history.some(m => m.role === 'user' && m.content.includes('BREAKME sentinel present')),
    ).toBe(true);
  });

  it('leaves a read-only shell command alone', async () => {
    // The other half of the split: bash is inspection far more often than it is mutation, and a
    // `grep` must not put a tsc run in front of itself. Nothing ran, so nothing is reported.
    await installTsc();
    await mkdir(join(cwd, 'src'), { recursive: true });
    await writeFile(join(cwd, 'src', 'app.ts'), 'export const n = "BREAKME";\n', 'utf8');
    h.scripted.push(bashResponse('grep -rn BREAKME src'), finalResponse('found it'));

    const { messages } = await run(cwd, [bashTool]);

    expect(vi.mocked(callModel)).toHaveBeenCalledTimes(2);
    expect(messages.some(m => m.role === 'system' && m.content.includes('Typecheck'))).toBe(false);
  });

  it('does not run at all when Config.typecheck is false (#300)', async () => {
    // A tsc shim IS installed and the edit DOES introduce an error, so the only thing standing
    // between this turn and a send-back is the flag: no baseline capture, no done-gate, no
    // "Typecheck passed" line — the turn finishes at the first done, exactly two rounds. An
    // accidental run would also trip the BREAKME check below: the shim's diagnostic quotes the
    // sentinel, and the send-back carries that text into history — the flag must suppress the
    // whole pipeline, not just the retry.
    await installTsc();
    h.scripted.push(
      writeResponse('src/app.ts', 'export const n = "BREAKME";\n'),
      finalResponse('all done'),
    );

    const { history, messages } = await run(
      cwd,
      [editTool, writeTool],
      makeConfig({ typecheck: false }),
    );

    expect(vi.mocked(callModel)).toHaveBeenCalledTimes(2);
    expect(history.some(m => m.role === 'user' && m.content.includes('BREAKME'))).toBe(false);
    expect(messages.some(m => m.role === 'system' && m.content.includes('Typecheck'))).toBe(false);
  });

  it('fails open and finishes when no checker is available', async () => {
    // No tsc shim installed: the baseline can't be captured, so the gate is disabled and a
    // sentinel-bearing edit finishes uninterrupted.
    h.scripted.push(
      writeResponse('src/app.ts', 'export const n = "BREAKME";\n'),
      finalResponse('done'),
    );

    const { history, messages } = await run(cwd);

    expect(vi.mocked(callModel)).toHaveBeenCalledTimes(2);
    expect(history.some(m => m.role === 'user' && m.content.includes('BREAKME'))).toBe(false);
    // Fail-open is silent: no send-back and no pass confirmation, since nothing actually ran.
    expect(messages.some(m => m.role === 'system' && m.content.includes('Typecheck'))).toBe(false);
  });

  // #830: a turn the harness ends itself never reaches the isFinal gate, so the stop reports it.
  describe('at a harness stop', () => {
    const noop: Tool = {
      name: 'noop',
      description: 'does nothing',
      parameters: { type: 'object', properties: {}, required: [] },
      run: async () => ({ summary: 'ok' }),
    };
    const noopResponse = (n: number, reasoning?: string): ModelResponse => ({
      content: '',
      ...(reasoning ? { reasoning } : {}),
      toolCalls: [{ id: `n${n}`, name: 'noop', args: {} }],
    });

    it('names the errors a capped turn left behind in its stop message', async () => {
      await installTsc();
      h.scripted.push(
        writeResponse('src/app.ts', 'export const n = "BREAKME";\n'),
        noopResponse(1),
        noopResponse(2),
      );

      const { history, messages } = await run(
        cwd,
        [editTool, writeTool, noop],
        makeConfig({ maxTurns: 3 }),
      );

      const last = history.at(-1) as Message & { content: string };
      expect(last.content).toContain('reached max turns of 3');
      expect(last.content).toContain('introduced 1 new type error');
      expect(last.content).toContain('src/app.ts:1 TS2322');
      expect(
        messages.some(
          m => m.role === 'system' && m.tone === 'warn' && m.content.includes('left unfixed'),
        ),
      ).toBe(true);
      // Reported, never sent back: no harness user message carries the errors.
      expect(history.some(m => m.role === 'user' && m.content.includes('BREAKME'))).toBe(false);
    });

    it('leaves the stop message as it was when the edits typecheck', async () => {
      await installTsc();
      h.scripted.push(
        writeResponse('src/app.ts', 'export const n = 0;\n'),
        noopResponse(1),
        noopResponse(2),
      );

      const { history, messages } = await run(
        cwd,
        [editTool, writeTool, noop],
        makeConfig({ maxTurns: 3 }),
      );

      const last = history.at(-1) as Message & { content: string };
      expect(last.content).toBe(
        '(reached max turns of 3; ask me to continue or raise the turn limit)',
      );
      expect(
        messages.some(m => m.role === 'system' && m.content.startsWith('Typecheck passed')),
      ).toBe(true);
    });

    it('adds nothing when Config.typecheck is false', async () => {
      await installTsc();
      h.scripted.push(
        writeResponse('src/app.ts', 'export const n = "BREAKME";\n'),
        noopResponse(1),
        noopResponse(2),
      );

      const { history, messages } = await run(
        cwd,
        [editTool, writeTool, noop],
        makeConfig({ maxTurns: 3, typecheck: false }),
      );

      const last = history.at(-1) as Message & { content: string };
      expect(last.content).toBe(
        '(reached max turns of 3; ask me to continue or raise the turn limit)',
      );
      expect(messages.some(m => m.role === 'system' && m.content.includes('Typecheck'))).toBe(
        false,
      );
    });

    // Creates a git repo, which the sandbox refuses: skipped when a model runs the suite (#1176).
    it.skipIf(runningSandboxed())(
      'says nothing at a stop when the turn ran commands but never edited',
      async () => {
        await installTsc();
        // A redirect outside the project names a write target, so it captures the baseline, but the
        // tree is unchanged (the shape of `npx vitest run > /tmp/test.log`).
        const outside = join(tmpdir(), `reika-gate-out-${process.pid}.log`);
        // A repo, as the bench worktree was: outside it, the redirect target is no change to the tree.
        execFileSync('git', ['init', '-q'], { cwd });
        h.scripted.push(bashResponse(`echo hi > ${outside}`), bashResponse(`echo hi > ${outside}`));

        const { history, messages } = await run(cwd, [bashTool], makeConfig({ maxTurns: 2 }));

        const last = history.at(-1) as Message & { content: string };
        expect(last.content).toBe(
          '(reached max turns of 2; ask me to continue or raise the turn limit)',
        );
        expect(messages.some(m => m.role === 'system' && m.content.includes('Typecheck'))).toBe(
          false,
        );
        await rm(outside, { force: true });
      },
    );

    it('names the errors in the agent loop stop', async () => {
      await installTsc();
      const rumination =
        'I need to check whether the helper is exported before I can change the call site, and ' +
        'to do that I should verify the module boundary once more before committing to anything.';
      // Absolute, as a model often writes it: the stop names it project-relative, as inline code.
      h.scripted.push(writeResponse(join(cwd, 'src/app.ts'), 'export const n = "BREAKME";\n'));
      for (let n = 0; n < 12; n++) h.scripted.push(noopResponse(n, rumination));

      const { history } = await run(cwd, [editTool, writeTool, noop], makeConfig({ maxTurns: 14 }));

      const last = history.at(-1) as Message & { content: string };
      expect(last.content).toContain('I made changes to `src/app.ts` but');
      expect(last.content).toContain('kept repeating the same checks');
      expect(last.content).toContain('introduced 1 new type error');
    });
  });
});
