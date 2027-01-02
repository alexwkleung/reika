import { describe, expect, it } from 'vitest';
import type { Message } from '../types.js';
import { buildSteadySystem } from './roundzero.js';

describe('buildSteadySystem', () => {
  const explored: Message[] = [
    { role: 'user', content: 'do the thing' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'read', args: { path: 'a.ts' } }],
    },
    { role: 'tool', callId: 'c1', summary: 'read a.ts' },
  ];

  it('agent mode with no plan steps is the bare base prompt', () => {
    expect(
      buildSteadySystem({
        baseSystem: 'BASE',
        promptMode: 'agent',
        history: explored,
        round: 0,
        planSteps: null,
      }),
    ).toBe('BASE');
  });

  it('plan mode appends the exploration ledger with round-driven escalation', () => {
    const at = (round: number): string =>
      buildSteadySystem({
        baseSystem: 'BASE',
        promptMode: 'plan',
        history: explored,
        round,
        planSteps: null,
      });
    expect(at(0)).toContain('Files examined: a.ts');
    expect(at(0)).not.toContain('STOP. Call no more tools.');
    expect(at(3)).toMatch(/explored across 3 rounds/);
    expect(at(6)).toContain('STOP. Call no more tools.');
    // The ledger is a system suffix on top of the base prompt.
    expect(at(0).startsWith('BASE\n\n')).toBe(true);
  });

  it('emits the dropped-payload notice in the default config (#227, on since 2026-09-18)', () => {
    // This file sets no flags, so it is the honest default-config check. The four compositions
    // live in loop.droppedpayload*.test.ts; the `=0` no-op guard in loop.droppedpayload.off.test.ts.
    // c1 is the pinned spec (#228) and c3 is the live trailing block, so c2 is the one that was
    // actually dropped — without it the notice has nothing to fire on, on either arm.
    const dropped: Message[] = [
      ...explored.slice(0, 2),
      { role: 'tool', callId: 'c1', summary: 'Ran: gh (505 bytes output)', payload: 'ISSUE' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'read', args: {} }] },
      { role: 'tool', callId: 'c2', summary: 'Read b.ts', payload: 'BODY' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c3', name: 'read', args: {} }] },
      { role: 'tool', callId: 'c3', summary: 'Read c.ts', payload: 'FRESH' },
    ];
    for (const promptMode of ['agent', 'plan'] as const) {
      const s = buildSteadySystem({
        baseSystem: 'BASE',
        promptMode,
        history: dropped,
        round: 0,
        planSteps: null,
      });
      expect(s).toContain('dropped to make room');
    }
  });

  it('plan mode with nothing explored nudges toward a first tool call', () => {
    const s = buildSteadySystem({
      baseSystem: 'BASE',
      promptMode: 'plan',
      history: [{ role: 'user', content: 'plan it' }],
      round: 0,
      planSteps: null,
    });
    expect(s).toContain('Nothing examined yet');
  });
});
