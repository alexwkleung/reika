import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { BackgroundTasks } from '../agent/backgroundtasks.js';
import type { ToolContext } from '../types.js';
import { backgroundTaskTool } from './background.js';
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
