import { describe, expect, it } from 'vitest';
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
});

describe('backgroundReceipt', () => {
  it('states how the run ended', () => {
    const base = { id: 1, command: 'npm test', durationMs: 5000, roundsAgo: 0 };
    expect(backgroundReceipt({ ...base, result: { summary: '', exitCode: 1 } })).toBe(
      'Background task 1 finished: npm test (exit 1, 5s)',
    );
    expect(backgroundReceipt({ ...base, result: { summary: '' } })).toBe(
      'Background task 1 finished: npm test (5s)',
    );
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
  it('names a running task with the same command, ignoring whitespace only', async () => {
    const tasks = new BackgroundTasks();
    let finish!: () => void;
    tasks.start('sh  test.sh', () => new Promise(r => (finish = () => r({ summary: 'ok' }))));
    expect(tasks.alreadyRunning('sh test.sh ')).toMatch(/^Not run: task 1 is already running/);
    expect(tasks.alreadyRunning('sh test.sh 2>&1 | tail')).toBeUndefined();
    finish();
    await tasks.waitAll();
    expect(tasks.alreadyRunning('sh test.sh')).toBeUndefined();
  });
});
