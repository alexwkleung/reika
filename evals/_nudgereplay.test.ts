import { describe, expect, it } from 'vitest';
import { continuationMarker } from '../src/agent/continuation.js';
import type { Message } from '../src/types.js';
import { findCarryMoments, momentHistory, readRun, readSample } from './_nudgereplay.js';

const CEIL = 'Reasoning hit the length ceiling — continuing from where it stopped.';
const WALL = 'Response cut off at the token limit — continuing from where it stopped.';
const cut = (reasoning: string, content = ''): Message => ({
  role: 'assistant',
  content,
  reasoning,
});
const notice = (content: string): Message => ({ role: 'system', tone: 'warn', content });

const session: Message[] = [
  { role: 'user', content: 'fix the bug' },
  {
    role: 'assistant',
    content: '',
    reasoning: 'look first',
    toolCalls: [{ id: 'a', name: 'read', args: { path: 'src/a.ts' } }],
  },
  { role: 'tool', callId: 'a', summary: 'Read src/a.ts', payload: 'x' },
  cut('first half of the thought'),
  notice(CEIL),
  cut('second half', 'and a bit in content'),
  notice(WALL),
  { role: 'assistant', content: 'done' },
  cut('a later, separate thought'),
  notice(CEIL),
];

describe('findCarryMoments', () => {
  it('gives one moment per carry, joining consecutive carries into a run', () => {
    const moments = findCarryMoments(session);
    expect(moments).toEqual([
      { start: 3, cuts: ['first half of the thought'] },
      { start: 3, cuts: ['first half of the thought', 'second half\nand a bit in content'] },
      { start: 8, cuts: ['a later, separate thought'] },
    ]);
  });

  it('ignores the plan write carry and a notice with nothing cut ahead of it', () => {
    const moments = findCarryMoments([
      { role: 'user', content: 'plan it' },
      cut('draft'),
      notice('Plan write hit the length ceiling — continuing from where it stopped.'),
      notice(CEIL),
    ]);
    expect(moments).toEqual([]);
  });
});

describe('momentHistory', () => {
  it('rebuilds the prefix, then a tail and the nudge per carry', () => {
    const [, second] = findCarryMoments(session);
    const h = momentHistory(session, second, 'NUDGE');
    expect(h.map(m => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
      'assistant',
      'user',
    ]);
    const lastTail = h[5];
    expect(lastTail.role === 'assistant' && lastTail.content).toBe(
      'first half of the thought\nsecond half\nand a bit in content',
    );
    expect(h.at(-1)).toMatchObject({ role: 'user', content: 'NUDGE', harness: true });
  });

  it('does not share message objects with the session', () => {
    const h = momentHistory(session, findCarryMoments(session)[0], 'N');
    expect(h[0]).not.toBe(session[0]);
  });
});

describe('readSample', () => {
  const history = momentHistory(session, findCarryMoments(session)[0], 'N');
  const think = 'r'.repeat(300);

  it('reads reasoning first as thinking, whatever follows', () => {
    expect(readSample({ reasoning: think, content: '' }, history).kind).toBe('thought');
    expect(readSample({ reasoning: think, content: 'x'.repeat(900) }, history).kind).toBe(
      'thought',
    );
  });

  it('reads long content with little reasoning, or a copied marker, as a leak', () => {
    expect(readSample({ content: 'x'.repeat(500) }, history).kind).toBe('leak');
    expect(
      readSample({ reasoning: think, content: `${continuationMarker(9)}\n\nso` }, history).kind,
    ).toBe('leak');
  });

  it('splits a call with no thinking into gathering and committing', () => {
    const call = (name: string, args: Record<string, unknown>) => ({ id: 'x', name, args });
    const kind = (c: ReturnType<typeof call>) =>
      readSample({ content: '', toolCalls: [c] }, history).kind;
    expect(kind(call('read', { path: 'src/a.ts' }))).toBe('acted-gather');
    expect(kind(call('bash', { command: 'grep -rn "per line" src | head' }))).toBe('acted-gather');
    expect(kind(call('edit', { path: 'src/a.ts' }))).toBe('acted-commit');
    expect(kind(call('bash', { command: 'git checkout -b fix/x' }))).toBe('acted-commit');
    expect(kind(call('bash', { command: "cat > a.ts <<'EOF'\nx\nEOF" }))).toBe('acted-commit');
    // Misfiled as changes on the first run: a probe script, a cd-prefixed status, a question.
    expect(kind(call('bash', { command: 'cd /repo && node -e "console.log(1)"' }))).toBe(
      'acted-gather',
    );
    expect(kind(call('bash', { command: 'cd /repo && git status --short && git log -3' }))).toBe(
      'acted-gather',
    );
    expect(kind(call('ask_user', { question: 'Which?' }))).toBe('acted-gather');
    // One change among inspections is still a commit.
    expect(
      readSample(
        { content: '', toolCalls: [call('read', { path: 'b' }), call('write', { path: 'c' })] },
        history,
      ).kind,
    ).toBe('acted-commit');
  });

  it('separates a short reply from an empty one', () => {
    expect(readSample({ content: 'ok' }, history).kind).toBe('short-reply');
    expect(readSample({ content: '' }, history).kind).toBe('empty');
  });

  it('flags a call identical to one already made', () => {
    const again = { id: 'c', name: 'read', args: { path: 'src/a.ts' } };
    const other = { id: 'd', name: 'read', args: { path: 'src/b.ts' } };
    expect(readSample({ content: '', toolCalls: [again] }, history).restart).toBe(true);
    expect(readSample({ content: '', toolCalls: [other] }, history).restart).toBe(false);
  });
});

describe('readRun', () => {
  const read = { id: 'r', name: 'read', args: { path: 'src/a.ts' } };
  const edit = {
    id: 'e',
    name: 'edit',
    args: { path: 'src/a.ts', old_string: 'a', new_string: 'b' },
  };
  const thinking = 'weighing the two designs '.repeat(20);
  const prose = 'The design is settled: add a span API, then thread it through the rows. '.repeat(
    10,
  );

  it('counts design prose beside a call as a leak, even with reasoning ahead of it', () => {
    const run = readRun(
      [
        { afterCarry: true, reasoning: thinking, content: '', toolCalls: [read] },
        { afterCarry: false, reasoning: thinking, content: prose, toolCalls: [read] },
      ],
      [],
    );
    expect(run.leaks).toBe(1);
  });

  it('counts a leak on any round, not only the one after a carry', () => {
    const run = readRun([{ afterCarry: false, reasoning: '', content: prose }], []);
    expect(run.leaks).toBe(1);
  });

  it('does not count a long final answer that followed thinking', () => {
    const run = readRun([{ afterCarry: false, reasoning: thinking, content: prose }], []);
    expect(run.leaks).toBe(0);
  });

  it('counts a change made right after a carry with no thinking as a cold commit', () => {
    const run = readRun(
      [
        { afterCarry: true, reasoning: '', content: 'writing code now', toolCalls: [edit] },
        { afterCarry: true, reasoning: '', content: '', toolCalls: [read] },
        { afterCarry: false, reasoning: '', content: '', toolCalls: [edit] },
      ],
      [],
    );
    expect(run.coldCommits).toBe(1);
  });
});

describe('momentHistory with the tail in reasoning', () => {
  it('carries each tail in the reasoning channel with an empty reply, then the nudge', () => {
    const moment = findCarryMoments(session)[1];
    const history = momentHistory(session, moment, 'NUDGE', 'reasoning');
    const tails = history.filter(m => m.role === 'assistant' && m.continuationTail);
    expect(tails).toEqual([
      {
        role: 'assistant',
        content: '',
        reasoning: 'first half of the thought',
        continuationTail: true,
      },
      {
        role: 'assistant',
        content: '',
        reasoning: 'first half of the thought\nsecond half\nand a bit in content',
        continuationTail: true,
      },
    ]);
    expect(history.at(-1)).toEqual({ role: 'user', content: 'NUDGE', harness: true });
  });
});
