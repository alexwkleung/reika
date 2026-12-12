import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../types.js';
import type * as Tasks from '../agent/backgroundtasks.js';

vi.mock('../agent/backgroundtasks.js', async importOriginal => ({
  ...(await importOriginal<typeof Tasks>()),
  AUTO_BACKGROUND_AFTER_MS: 300,
}));

const { BackgroundTasks } = await import('../agent/backgroundtasks.js');
const { bashTool } = await import('./bash.js');

const ctx = (extra: Partial<ToolContext> = {}): ToolContext => ({
  cwd: tmpdir(),
  sandbox: false,
  toolNames: new Set(['bash']),
  ...extra,
});

describe('bash under REIKA_BACKGROUND_AUTO (#1174)', () => {
  beforeEach(() => vi.stubEnv('REIKA_BACKGROUND_AUTO', '1'));
  afterEach(() => vi.unstubAllEnvs());

  it('returns a quick command as an ordinary result, never delivered again', async () => {
    const background = new BackgroundTasks();
    const result = await bashTool.run({ command: 'echo quick' }, ctx({ background }));
    expect(result.summary).toMatch(/^Ran: echo quick/);
    expect(background.runningCount()).toBe(0);
    expect(background.hasFinished()).toBe(false);
  });

  it('moves a slow command with its output so far, then delivers the real result', async () => {
    const background = new BackgroundTasks();
    const streamed: string[] = [];
    const result = await bashTool.run(
      { command: 'echo first-line; sleep 1; echo after-move' },
      ctx({ background, onProgress: c => streamed.push(c) }),
    );
    expect(result.summary).toMatch(/^Moved to background: .* task 1\)$/);
    expect(result.payload).toContain('first-line');
    expect(result.payload).toContain('Its result is not known yet');
    expect(background.runningCount()).toBe(1);
    await background.waitAll();
    const [done] = background.takeFinished();
    expect(done.result.payload).toContain('after-move');
    expect(streamed.join('')).not.toContain('after-move');
  });

  it('runs in the foreground at the task cap', async () => {
    const background = new BackgroundTasks(undefined, 0);
    const result = await bashTool.run({ command: 'sleep 0.5; echo held' }, ctx({ background }));
    expect(result.summary).toMatch(/^Ran: /);
  });

  it('is plain bash with the flag off', async () => {
    vi.stubEnv('REIKA_BACKGROUND_AUTO', '');
    const background = new BackgroundTasks();
    const result = await bashTool.run({ command: 'sleep 0.5; echo plain' }, ctx({ background }));
    expect(result.summary).toMatch(/^Ran: /);
    expect(background.runningCount()).toBe(0);
  });
});
