import { describe, expect, it } from 'vitest';
import type { Message } from '../types.js';
import { buildPlanWritePrompt, buildPlanTransformInput } from './planprompts.js';

describe('buildPlanWritePrompt', () => {
  it('omits the steer by default (normal force-write)', () => {
    const p = buildPlanWritePrompt();
    expect(p).toContain('PLAN MODE');
    expect(p).not.toMatch(/overcomplicate|re-questioning|second-guess/i);
  });

  it('appends the converge-retry steer when asked, on top of the base prompt', () => {
    const p = buildPlanWritePrompt(true);
    expect(p).toContain('PLAN MODE'); // base instruction still present
    expect(p).toMatch(/overcomplicate/i); // the proven phrasing
    expect(p).toMatch(/looped and kept re-questioning/i);
    expect(p).toMatch(/commit to one analysis/i);
  });
});

describe('buildPlanTransformInput', () => {
  const history: Message[] = [
    { role: 'user', content: 'add web search to the composer' },
    {
      role: 'assistant',
      content: '',
      reasoning: 'CIRCULAR REASONING that kept spiraling on the same point over and over',
      toolCalls: [{ id: 'c1', name: 'read', args: { path: 'a.ts' } }],
    },
    { role: 'tool', callId: 'c1', summary: 'Read a.ts', payload: 'FILE CONTENTS HERE' },
  ];

  it('keeps the analysis on a normal (converged) force-write', () => {
    const out = buildPlanTransformInput(history, 100000, false);
    expect(out).toContain('Your analysis:');
    expect(out).toContain('CIRCULAR REASONING');
    expect(out).toContain('FILE CONTENTS HERE'); // findings present
    expect(out).toContain('add web search to the composer'); // task present
  });

  it('drops the analysis on a loop-triggered force-write — no spiral fed back', () => {
    const out = buildPlanTransformInput(history, 100000, true);
    expect(out).not.toContain('Your analysis:');
    expect(out).not.toContain('CIRCULAR REASONING');
    // but the clean grounding (findings + task) is still there to rebuild from
    expect(out).toContain('FILE CONTENTS HERE');
    expect(out).toContain('add web search to the composer');
  });
});
