import { describe, expect, it } from 'vitest';
import { noticeRuns } from '../display/format.js';
import type { ToolResult } from '../types.js';
import {
  BACKGROUND_OUTPUT_CHARS,
  BackgroundTasks,
  backgroundReceipt,
  buildBackgroundTaskLedger,
  formatBackgroundResults,
} from './backgroundtasks.js';

function deferred(): { promise: Promise<ToolResult>; resolve: (r: ToolResult) => void } {
  let resolve!: (r: ToolResult) => void;
  const promise = new Promise<ToolResult>(r => (resolve = r));
  return { promise, resolve };
}

describe('BackgroundTasks', () => {
  it('refuses past the running cap and names what is running', () => {
    const tasks = new BackgroundTasks(undefined, 1);
    expect(tasks.refusal()).toBeUndefined();
    tasks.start('npm test', () => deferred().promise);
    expect(tasks.refusal()).toMatch(/1 already running \(task 1 \(`npm test`\)\)/);
    // Told plainly that nothing is queued and when it may be started, so the model does not spend
    // a round re-sending the command it was just refused.
    expect(tasks.refusal()).toMatch(/not queued/);
    expect(tasks.refusal()).toMatch(/Do not call background_task for it again/);
    expect(tasks.refusal()).toMatch(/wait for their results.*then start it if it is still needed/);
  });

  it('refuses once the turn is stopped', () => {
    const turn = new AbortController();
    turn.abort();
    expect(new BackgroundTasks(turn.signal).refusal()).toMatch(/turn was stopped/);
  });

  it('holds a finished task until taken, with the rounds since its launch', async () => {
    const tasks = new BackgroundTasks();
    tasks.round = 2;
    const run = deferred();
    tasks.start('npm test', () => run.promise);
    expect(tasks.runningCount()).toBe(1);
    run.resolve({ summary: 'Ran: npm test (exit 1, 3 bytes output)', payload: 'red', exitCode: 1 });
    await tasks.waitAll();
    expect(tasks.runningCount()).toBe(0);
    tasks.round = 5;
    const [done] = tasks.takeFinished();
    expect(done).toMatchObject({ id: 1, command: 'npm test', roundsAgo: 3 });
    expect(tasks.hasFinished()).toBe(false);
  });

  it('turns a throw into a result rather than losing the task', async () => {
    const tasks = new BackgroundTasks();
    tasks.start('x', () => Promise.reject(new Error('boom')));
    await tasks.waitAll();
    expect(tasks.takeFinished()[0].result.summary).toContain('boom');
  });

  it('kills what is running, and delivers nothing for it', async () => {
    const tasks = new BackgroundTasks();
    let seen: AbortSignal | undefined;
    tasks.start('sleep 100', signal => {
      seen = signal;
      return new Promise(resolve =>
        signal.addEventListener('abort', () => resolve({ summary: 'Bash aborted' })),
      );
    });
    expect(tasks.killAll()).toEqual([{ id: 1, command: 'sleep 100' }]);
    expect(seen?.aborted).toBe(true);
    await tasks.waitAll();
    expect(tasks.hasFinished()).toBe(false);
  });

  it('passes the turn abort to the task and does not list it as killed', async () => {
    const turn = new AbortController();
    const tasks = new BackgroundTasks(turn.signal);
    tasks.start(
      'sleep 100',
      signal => new Promise(() => signal.addEventListener('abort', () => {})),
    );
    turn.abort();
    expect(tasks.killAll()).toEqual([]);
  });

  // What a front end draws its standing chip from: it has to count from the launch, not from the
  // hold that only begins once the model has stopped.
  it('reports the running count as tasks start, finish and are killed', async () => {
    const tasks = new BackgroundTasks();
    const seen: number[] = [];
    tasks.onRunning = n => seen.push(n);
    const first = deferred();
    const second = deferred();
    tasks.start('npm test', () => first.promise);
    tasks.start('pnpm build', () => second.promise);
    first.resolve({ summary: 'Ran: npm test (0 bytes output)', exitCode: 0 });
    await new Promise(r => setTimeout(r, 0));
    second.resolve({ summary: 'Ran: pnpm build (0 bytes output)', exitCode: 0 });
    await tasks.waitAll();
    expect(seen).toEqual([1, 2, 1, 0]);
  });

  // #1520: what neither ctrl-c nor the turn's own exit could do — drop one task and keep the other.
  it('stops one task by id, leaving the other running and delivered', async () => {
    const tasks = new BackgroundTasks();
    const first = deferred();
    let watcherSignal: AbortSignal | undefined;
    tasks.start('pnpm build', () => first.promise);
    tasks.start('tail -f dev.log', signal => {
      watcherSignal = signal;
      return new Promise(resolve =>
        signal.addEventListener('abort', () => resolve({ summary: 'Bash aborted' })),
      );
    });
    expect(tasks.stop(2)).toEqual({ id: 2, command: 'tail -f dev.log' });
    expect(watcherSignal?.aborted).toBe(true);
    // Already stopped, and never a task at all: neither is a second stop.
    expect(tasks.stop(2)).toBeUndefined();
    expect(tasks.stop(9)).toBeUndefined();
    first.resolve({ summary: 'Ran: pnpm build (0 bytes output)', exitCode: 0 });
    await tasks.waitAll();
    expect(tasks.runningCount()).toBe(0);
    // The stopped one is not delivered and does not count as finished; the other one is both.
    expect(tasks.takeFinished().map(t => t.id)).toEqual([1]);
    expect(tasks.hasFinished()).toBe(false);
  });

  // A stopped task is registered until its stream settles, but its result never arrives, so no
  // refusal may tell the model to wait for it.
  it('holds nothing against a task that is stopped but still settling', () => {
    const tasks = new BackgroundTasks(undefined, 1);
    tasks.start('npm run dev', () => deferred().promise);
    expect(tasks.alreadyRunning('npm run dev')).toBeDefined();
    expect(tasks.sleepRefusal('sleep 5')).toBeDefined();
    expect(tasks.refusal()).toBeDefined();
    expect(tasks.canAdopt()).toBe(false);
    tasks.stop(1);
    expect(tasks.runningList()).toMatchObject([{ id: 1, stopping: true }]);
    expect(tasks.alreadyRunning('npm run dev')).toBeUndefined();
    expect(tasks.sleepRefusal('sleep 5')).toBeUndefined();
    expect(tasks.refusal()).toBeUndefined();
    expect(tasks.canAdopt()).toBe(true);
  });

  it('reports the count when a bash call is moved to the background, and again when it ends', async () => {
    const tasks = new BackgroundTasks();
    const seen: number[] = [];
    tasks.onRunning = n => seen.push(n);
    const run = deferred();
    const moved = tasks.runOrMove('npm test', () => run.promise, 1);
    await expect(moved).resolves.toEqual({ movedId: 1 });
    expect(seen).toEqual([1]);
    run.resolve({ summary: 'Ran: npm test (0 bytes output)', exitCode: 0 });
    await tasks.waitAll();
    expect(seen).toEqual([1, 0]);
  });
});

describe('formatBackgroundResults', () => {
  const finished = (payload: string, roundsAgo = 0) => ({
    id: 1,
    command: 'npm test',
    result: { summary: 'Ran: npm test (exit 1, 9 bytes output)', payload, exitCode: 1 },
    durationMs: 72_000,
    roundsAgo,
  });

  it('carries the summary and the whole of a short output', async () => {
    const text = await formatBackgroundResults([finished('1 failed\n')]);
    expect(text).toContain('auto-generated — not user input');
    expect(text).toContain('Task 1 finished after 1m 12s. Ran: npm test (exit 1');
    expect(text).toContain('1 failed');
    expect(text).not.toContain('ago');
  });

  it('says which files the run saw when it predates later rounds, without claiming edits', async () => {
    const text = await formatBackgroundResults([finished('x', 3)]);
    expect(text).toContain(
      'It started 3 rounds ago, so it ran against the files as they were then.',
    );
    expect(text).not.toMatch(/edits/);
  });

  it('keeps the end of a long output, cut at a line', async () => {
    const lines = Array.from({ length: 2000 }, (_, n) => `line ${n}`).join('\n');
    const text = await formatBackgroundResults([finished(lines)]);
    expect(text).toContain('…(earlier output omitted');
    expect(text).toContain('line 1999');
    expect(text).not.toContain('line 0\n');
    const body = text.slice(text.indexOf('\n', text.indexOf('omitted')) + 1);
    expect(body.length).toBeLessThanOrEqual(BACKGROUND_OUTPUT_CHARS);
    expect(body.startsWith('line ')).toBe(true);
  });
});

describe('buildBackgroundTaskLedger', () => {
  it('is absent with nothing running', () => {
    expect(buildBackgroundTaskLedger([])).toBeUndefined();
  });

  it('names each running task and says not to wait or restart', () => {
    const text = buildBackgroundTaskLedger([{ id: 2, command: 'pnpm build', elapsedMs: 42_000 }]);
    expect(text).toContain('- task 2: `pnpm build` (running 42s)');
    expect(text).toContain('do not start them again or wait for them');
  });

  // The ledger says results will arrive, which is false for a task already stopped.
  it('leaves out a stopped task that is still settling', () => {
    const stopped = { id: 1, command: 'npm run dev', elapsedMs: 1000, stopping: true };
    const live = { id: 2, command: 'npm test', elapsedMs: 1000, stopping: false };
    expect(buildBackgroundTaskLedger([stopped])).toBeUndefined();
    expect(buildBackgroundTaskLedger([stopped, live])).not.toContain('npm run dev');
  });

  // The stop tool is named only where the turn has it: the registry also exists for the auto route
  // with REIKA_BACKGROUND_TASK=0, where naming a tool the model cannot call costs it a round.
  it('names the stop tool only when the turn offers it', () => {
    const running = [{ id: 1, command: 'npm test', elapsedMs: 1000 }];
    expect(buildBackgroundTaskLedger(running)).not.toContain('stop_background_task');
    expect(buildBackgroundTaskLedger(running, true)).toContain(
      'call stop_background_task with its task id',
    );
  });
});

describe('backgroundReceipt', () => {
  const base = { id: 1, command: 'npm test', durationMs: 5000, roundsAgo: 0 };
  // A changed file as `bash` reports it: only the path reaches the receipt.
  const file = (path: string) => ({
    path,
    kind: 'modified' as const,
    hunks: [],
    added: 1,
    removed: 1,
  });

  it('states how the run ended', () => {
    expect(backgroundReceipt({ ...base, result: { summary: '', exitCode: 1 } })).toBe(
      'Background task 1 finished: npm test (exit 1, 5s)',
    );
    expect(backgroundReceipt({ ...base, result: { summary: '' } })).toBe(
      'Background task 1 finished: npm test (5s)',
    );
  });

  // The front ends color the status by the receipt's shape, so rewording it here must fail there.
  it('has its failed status colored as a bash row has, and exit 0 left plain', () => {
    const toned = (result: Partial<ToolResult>, durationMs = 5000) =>
      noticeRuns(
        backgroundReceipt({ ...base, durationMs, result: { summary: '', ...result } }),
      ).filter(r => r.tone);
    const changes = { files: [file('src/foo (1).js')], more: 0 };
    expect(toned({ exitCode: 1 })).toEqual([{ text: 'exit 1', tone: 'warn' }]);
    expect(toned({ exitCode: 127, changes }, 3_723_000)).toEqual([
      { text: 'exit 127', tone: 'warn' },
    ]);
    expect(toned({ exitCode: null })).toEqual([{ text: 'killed', tone: 'error' }]);
    expect(toned({ exitCode: 0 })).toEqual([]);
    expect(toned({})).toEqual([]);
  });

  // A pipeline's status is its last command's, so `exit 0` there is `tail`'s, not the run's
  // (#1447). The receipt leaves it off rather than claim a success nobody checked.
  it('leaves exit 0 off for a piped run that did not set pipefail', () => {
    const receipt = (command: string, exitCode: number | null | undefined) =>
      backgroundReceipt({
        ...base,
        command,
        result: { summary: '', ...(exitCode === undefined ? {} : { exitCode }) },
      });
    const finish = (command: string, status: string) =>
      `Background task 1 finished: ${command} (${status}5s)`;

    expect(receipt('npx vitest run src/web 2>&1 | tail -20', 0)).toBe(
      finish('npx vitest run src/web 2>&1 | tail -20', ''),
    );
    expect(receipt('set -o pipefail; npx vitest run src/web | tail -20', 0)).toBe(
      finish('set -o pipefail; npx vitest run src/web | tail -20', 'exit 0, '),
    );
    expect(receipt('set -euo pipefail && npm test | tail -20', 0)).toBe(
      finish('set -euo pipefail && npm test | tail -20', 'exit 0, '),
    );
    // A `|` inside quotes is data, and `||` is not a pipe at all.
    expect(receipt('echo "a | b"', 0)).toBe(finish('echo "a | b"', 'exit 0, '));
    expect(receipt('npm test || true', 0)).toBe(finish('npm test || true', 'exit 0, '));
    // The last pipeline is the plain one, so its status is the whole run's.
    expect(receipt('npm test | tail; true', 0)).toBe(finish('npm test | tail; true', 'exit 0, '));
    expect(receipt('cat a | wc -l && npm test', 0)).toBe(
      finish('cat a | wc -l && npm test', 'exit 0, '),
    );
    // A subshell's pipe comes after its `)`; one inside it that is not last hides nothing.
    expect(receipt('(cd web && npm test) | tail -20', 0)).toBe(
      finish('(cd web && npm test) | tail -20', ''),
    );
    expect(receipt('(npm test | tail; true)', 0)).toBe(
      finish('(npm test | tail; true)', 'exit 0, '),
    );
    // A piped run that failed still reports it, and keeps its color.
    expect(receipt('npm test | tail -20', 1)).toBe(finish('npm test | tail -20', 'exit 1, '));
    expect(receipt('npm test | tail -20', null)).toBe(finish('npm test | tail -20', 'killed, '));
    expect(noticeRuns(receipt('npm test | tail -20', 1)).filter(r => r.tone)).toEqual([
      { text: 'exit 1', tone: 'warn' },
    ]);
  });

  it('names one changed file, and says nothing about files when none changed', () => {
    expect(
      backgroundReceipt({
        ...base,
        result: { summary: '', exitCode: 1, changes: { files: [file('src/foo.js')], more: 0 } },
      }),
    ).toBe('Background task 1 finished: npm test (exit 1, 5s; changed src/foo.js)');
    // A change the UI never drew still gets its own segment, not a bare `; changed `.
    expect(
      backgroundReceipt({
        ...base,
        result: { summary: '', exitCode: 1, changes: { files: [], more: 0 } },
      }),
    ).toBe('Background task 1 finished: npm test (exit 1, 5s)');
  });

  it('lists three files and counts the rest as "and N more"', () => {
    const receipt = (files: ReturnType<typeof file>[], more: number) =>
      backgroundReceipt({
        ...base,
        result: { summary: '', exitCode: 1, changes: { files, more } },
      });
    const head = 'Background task 1 finished: npm test (exit 1, 5s; changed ';
    const three = [file('src/a.js'), file('src/b.js'), file('src/c.js')];

    // Five listed, none past the cap: the fourth and fifth are the count, not the names.
    expect(receipt([...three, file('src/d.js'), file('src/e.js')], 0)).toBe(
      `${head}src/a.js, src/b.js, src/c.js and 2 more)`,
    );
    // Three listed and two past the cap. This is the case that exercises the `more` term being
    // added on top of what the list shows, which the five-listed case would not on its own.
    expect(receipt(three, 2)).toBe(`${head}src/a.js, src/b.js, src/c.js and 2 more)`);
    // Exactly three, the whole of what is drawn, so there is nothing to count.
    expect(receipt(three, 0)).toBe(`${head}src/a.js, src/b.js, src/c.js)`);
    expect(receipt(three, 0)).not.toMatch(/more/);
    // Fewer than three listed: the unlisted count is `more` alone, never reduced by the gap.
    expect(receipt([file('src/a.js')], 5)).toBe(`${head}src/a.js and 5 more)`);
  });
});

describe('BackgroundTasks.runOrMove', () => {
  const result = (summary: string) => ({ summary });

  it('a stop by the turn before the move is the call result, not a delivery', async () => {
    const turn = new AbortController();
    const tasks = new BackgroundTasks(turn.signal);
    const outcome = tasks.runOrMove(
      'x',
      signal => new Promise(r => signal.addEventListener('abort', () => r(result('stopped')))),
      10_000,
    );
    turn.abort();
    expect(await outcome).toEqual({ result: { summary: 'stopped' } });
    expect(tasks.hasFinished()).toBe(false);
  });

  it('a moved task killed at turn end is not delivered', async () => {
    const tasks = new BackgroundTasks();
    const outcome = await tasks.runOrMove(
      'x',
      signal => new Promise(r => signal.addEventListener('abort', () => r(result('killed')))),
      5,
    );
    expect(outcome).toEqual({ movedId: 1 });
    expect(tasks.killAll()).toEqual([{ id: 1, command: 'x' }]);
    await tasks.waitAll();
    expect(tasks.hasFinished()).toBe(false);
  });
});

describe('BackgroundTasks.sleepRefusal', () => {
  it('refuses a command that only sleeps while a task runs, and nothing else', async () => {
    const tasks = new BackgroundTasks();
    expect(tasks.sleepRefusal('sleep 45')).toBeUndefined();
    let finish!: () => void;
    tasks.start('sh test.sh', () => new Promise(r => (finish = () => r({ summary: 'ok' }))));
    for (const c of [
      'sleep 45',
      ' sleep 20 ',
      'sleep 1.5s',
      'sleep 10; sleep 10',
      'sleep 5 &&sleep 5',
    ]) {
      expect(tasks.sleepRefusal(c)).toMatch(/^Not run: nothing to wait for\. Task 1 is running/);
    }
    for (const c of ['sleep 5 && gh pr view 1', 'sleep $N', 'sleep 5 | cat', 'echo sleep 5']) {
      expect(tasks.sleepRefusal(c)).toBeUndefined();
    }
    finish();
    await tasks.waitAll();
    expect(tasks.sleepRefusal('sleep 45')).toBeUndefined();
  });
});

describe('BackgroundTasks.alreadyRunning', () => {
  // #1519: the same suite written another way is the same run and is refused; a different run that
  // only looks alike (`-- src/a.test.ts`, `npx vitest run` — what `npm test` runs is in
  // package.json) is not.
  it('refuses the same run by another spelling, and never a different one', async () => {
    const tasks = new BackgroundTasks();
    let finish!: () => void;
    tasks.start('npm test', () => new Promise(r => (finish = () => r({ summary: 'ok' }))));
    for (const c of [
      'npm test',
      'npm  test ',
      'npm test 2>&1 | tail -20',
      'cd /repo && npm test',
      'pnpm test',
      'npm run test',
      'yarn test',
    ]) {
      expect(tasks.alreadyRunning(c, '/repo')).toMatch(/^Not run: task 1 is already running/);
    }
    for (const c of ['npm test -- src/a.test.ts', 'pnpm test -- src/a.test.ts', 'npx vitest run']) {
      expect(tasks.alreadyRunning(c, '/repo')).toBeUndefined();
    }
    finish();
    await tasks.waitAll();
    expect(tasks.alreadyRunning('npm test', '/repo')).toBeUndefined();
  });

  it('quotes the command it was given in the refusal, not the key', async () => {
    const tasks = new BackgroundTasks();
    let finish!: () => void;
    tasks.start('sh  test.sh', () => new Promise(r => (finish = () => r({ summary: 'ok' }))));
    expect(tasks.alreadyRunning('sh test.sh ')).toMatch(/task 1 is already running `sh  test.sh`/);
    expect(tasks.alreadyRunning('sh test.sh 2>&1 | tail')).toMatch(/already running/);
    finish();
    await tasks.waitAll();
    expect(tasks.alreadyRunning('sh test.sh')).toBeUndefined();
  });
});
