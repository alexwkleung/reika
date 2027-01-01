import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { BackgroundTasks } from '../agent/backgroundtasks.js';
import type { ToolContext } from '../types.js';
import { backgroundTaskTool, stopBackgroundTaskTool } from './background.js';
import { bashTool } from './bash.js';

const ctx = (extra: Partial<ToolContext> = {}): ToolContext => ({
  cwd: tmpdir(),
  sandbox: false,
  ...extra,
});

describe('background_task', () => {
  it('refuses where the turn has no task registry', async () => {
    const result = await backgroundTaskTool.run({ command: 'echo hi' }, ctx());
    expect(result.summary).toMatch(/not available here; use bash/);
  });

  it('runs the command after returning, and the registry holds its output', async () => {
    const background = new BackgroundTasks();
    const result = await backgroundTaskTool.run(
      { command: 'sleep 0.1; echo bg-done' },
      ctx({ background }),
    );
    expect(result.summary).toBe('Started background task 1: sleep 0.1; echo bg-done');
    expect(background.runningCount()).toBe(1);
    await background.waitAll();
    const [done] = background.takeFinished();
    expect(done.result.payload).toContain('bg-done');
    expect(done.result.exitCode).toBe(0);
  });

  it('asks for approval with the command, as bash does, and starts nothing on a decline', async () => {
    const background = new BackgroundTasks();
    const asked: string[] = [];
    const result = await backgroundTaskTool.run(
      { command: 'echo hi' },
      ctx({
        background,
        requestApproval: async req => {
          asked.push(`${req.tool}:${req.preview}`);
          return false;
        },
      }),
    );
    expect(asked).toEqual(['bash:echo hi']);
    expect(result.summary).toMatch(/declined/i);
    expect(background.runningCount()).toBe(0);
  });

  it('does not ask for approval when the cap refuses the launch', async () => {
    const background = new BackgroundTasks(undefined, 0);
    let asked = false;
    const result = await backgroundTaskTool.run(
      { command: 'echo hi' },
      ctx({
        background,
        requestApproval: async () => {
          asked = true;
          return true;
        },
      }),
    );
    expect(asked).toBe(false);
    expect(result.summary).toMatch(/not started/);
  });
});

// #1520: the model's half of a per-task stop. No approval prompt — it kills a command the model was
// already allowed to start — and a result that says killed, not failed, so it is not read as a red
// run and started again.
describe('stop_background_task', () => {
  it('stops one task by id and keeps the other running', async () => {
    const background = new BackgroundTasks();
    // Not a bare `sleep`: a command of nothing but sleeps is refused while a task runs.
    await backgroundTaskTool.run({ command: 'echo one; sleep 5' }, ctx({ background }));
    await backgroundTaskTool.run({ command: 'echo two; sleep 6' }, ctx({ background }));
    expect(background.runningList().map(t => t.id)).toEqual([1, 2]);
    const result = await stopBackgroundTaskTool.run({ id: 1 }, ctx({ background }));
    expect(result.summary).toMatch(
      /^Stopped background task 1: echo one; sleep 5 — killed, not failed/,
    );
    expect(result.summary).toMatch(/do not start it again unless you still need it/);
    // The user sees what the model dropped; the model's copy is the summary above.
    expect(result.notice?.content).toBe(
      'Background task 1 stopped: echo one; sleep 5 (the model stopped it).',
    );
    // The task leaves the running set when its own stream settles, a moment after the abort.
    await new Promise(r => setTimeout(r, 50));
    expect(background.runningList().map(t => t.id)).toEqual([2]);
    expect(background.hasFinished()).toBe(false);
    background.killAll();
    await background.waitAll();
  });

  it('refuses an id that is not running, and names what is', async () => {
    const background = new BackgroundTasks();
    await backgroundTaskTool.run({ command: 'sleep 5' }, ctx({ background }));
    const wrong = await stopBackgroundTaskTool.run({ id: 4 }, ctx({ background }));
    expect(wrong.summary).toMatch(/^Not stopped: no background task 4 is running\./);
    expect(wrong.summary).toContain('Still running: task 1 (`sleep 5`)');
    expect(wrong.notice).toBeUndefined();
    const notANumber = await stopBackgroundTaskTool.run({ id: 'first' }, ctx({ background }));
    expect(notANumber.summary).toMatch(/must be a whole number/);
    expect(background.runningCount()).toBe(1);
    background.killAll();
    await background.waitAll();
  });

  // Two stops in one round: the first task has not settled when the second call runs.
  it('calls a task it just stopped already stopped, and never lists it as running', async () => {
    const background = new BackgroundTasks();
    background.start('npm test', () => new Promise(() => {}));
    await stopBackgroundTaskTool.run({ id: 1 }, ctx({ background }));
    const again = await stopBackgroundTaskTool.run({ id: 1 }, ctx({ background }));
    expect(again.summary).toMatch(/^Background task 1 was already stopped: its result will not/);
    expect(again.notice).toBeUndefined();
    const other = await stopBackgroundTaskTool.run({ id: 4 }, ctx({ background }));
    expect(other.summary).toBe(
      'Not stopped: no background task 4 is running. No background tasks are running.',
    );
  });

  it('says so where the turn has no registry at all', async () => {
    const result = await stopBackgroundTaskTool.run({ id: 1 }, ctx());
    expect(result.summary).toMatch(/^Not stopped: no background tasks run in this turn/);
  });

  it('does not ask for approval, since it only kills what was already allowed to start', async () => {
    const background = new BackgroundTasks();
    await backgroundTaskTool.run({ command: 'sleep 5' }, ctx({ background }));
    let asked = false;
    await stopBackgroundTaskTool.run(
      { id: 1 },
      ctx({
        background,
        requestApproval: async () => {
          asked = true;
          return true;
        },
      }),
    );
    expect(asked).toBe(false);
    await background.waitAll();
  });

  it('passes the task signal an abort, which the registry turns into no delivery', async () => {
    const background = new BackgroundTasks();
    let seen: AbortSignal | undefined;
    background.start('sleep 5', signal => {
      seen = signal;
      return new Promise(resolve =>
        signal.addEventListener('abort', () => resolve({ summary: 'Bash aborted: sleep 5' })),
      );
    });
    await stopBackgroundTaskTool.run({ id: 1 }, ctx({ background }));
    expect(seen?.aborted).toBe(true);
    await background.waitAll();
    expect(background.hasFinished()).toBe(false);
  });
});

describe('the same command twice (#1174)', () => {
  it('refuses a second background_task and a bash call of a command already running', async () => {
    const background = new BackgroundTasks();
    await backgroundTaskTool.run({ command: 'sleep 0.3; echo once' }, ctx({ background }));
    const again = await backgroundTaskTool.run(
      { command: 'sleep 0.3; echo once' },
      ctx({ background }),
    );
    expect(again.summary).toMatch(/^Not run: task 1 is already running/);
    const viaBash = await bashTool.run({ command: 'sleep 0.3;  echo once' }, ctx({ background }));
    expect(viaBash.summary).toMatch(/^Not run: task 1 is already running/);
    expect(background.runningCount()).toBe(1);
    await background.waitAll();
  });
});
