import { describe, expect, it } from 'vitest';
import type { ToolContext, ToolResult } from '../types.js';
import { BackgroundTasks, SLOW_BASH_HINT_MS } from '../agent/backgroundtasks.js';
import { withSlowRunFooter } from './bash.js';

const ran: ToolResult = {
  summary: 'Ran: sh test.sh (exit 1, 900 bytes output)',
  payload: 'FAIL 23',
};
const offered = {
  cwd: '/repo',
  background: new BackgroundTasks(),
  toolNames: new Set(['bash', 'background_task']),
} as unknown as ToolContext;
const notOffered = { cwd: '/repo' } as unknown as ToolContext;

describe('withSlowRunFooter', () => {
  it('points a slow finished run at background_task, in the payload only', () => {
    const out = withSlowRunFooter(ran, 56_000, offered);
    expect(out.payload).toMatch(/^FAIL 23\n\[This command took 56s\..*background_task/);
    expect(out.summary).toBe(ran.summary);
  });

  it('leaves a run under the threshold alone', () => {
    expect(withSlowRunFooter(ran, SLOW_BASH_HINT_MS - 1, offered)).toBe(ran);
  });

  it('says nothing where background_task is not offered', () => {
    expect(withSlowRunFooter(ran, 56_000, notOffered)).toBe(ran);
  });

  it('says nothing where only auto-background made the registry (no tool to point at)', () => {
    const autoOnly = { ...offered, toolNames: new Set(['bash']) } as unknown as ToolContext;
    expect(withSlowRunFooter(ran, 56_000, autoOnly)).toBe(ran);
  });

  it('says nothing for a killed run', () => {
    const killed: ToolResult = {
      summary: 'Bash timeout: npm run dev (no output for 300s, killed)',
      payload: 'x',
    };
    expect(withSlowRunFooter(killed, 300_000, offered)).toBe(killed);
  });
});
