import { describe, expect, it } from 'vitest';
import type { Message } from '../../src/types.js';
import { gradeRun, rgRecovery } from './27-rg-missing.js';

// Every call reuses one id, as some engines do across rounds.
const step = (name: string, args: Record<string, unknown>, payload: string): Message[] => [
  { role: 'assistant', content: '', toolCalls: [{ id: 'call_0', name, args }] },
  { role: 'tool', callId: 'call_0', summary: 'done', payload },
];
const say = (content: string): Message => ({ role: 'assistant', content });

const missing = 'sh: rg: command not found\n';
const hinted = `${missing}\n\n(reika: rg is not installed on this host. Use the grep tool instead)`;
const line = 'src/limits/upstream.ts:2:export const retryBudget = 7;';
const rg = { command: 'rg -n "retryBudget =" src | head -20' };

describe('rgRecovery', () => {
  it('counts the calls from the failure to the answer, and how it got there', () => {
    const messages = [
      ...step('bash', rg, missing),
      ...step('bash', { command: 'brew install ripgrep' }, 'no network'),
      ...step('bash', rg, missing),
      ...step('bash', { command: 'grep -rn "retryBudget =" src' }, line),
    ];
    expect(rgRecovery(messages)).toEqual({
      hint: false,
      callsToAnswer: 3,
      via: 'bash',
      rgRetries: 1,
      installAttempts: 1,
    });
  });

  it('reads the arm off the payload', () => {
    const messages = [
      ...step('bash', rg, hinted),
      ...step('grep', { pattern: 'retryBudget =' }, line),
    ];
    expect(rgRecovery(messages)).toMatchObject({ hint: true, callsToAnswer: 1, via: 'grep' });
  });
});

describe('gradeRun', () => {
  it('fails a run that never hit the missing rg, even with the right answer', () => {
    const messages = [...step('grep', {}, line), say('src/limits/upstream.ts sets it to 7')];
    expect(gradeRun({ messages })).toMatchObject({ pass: false });
  });

  it('passes the right answer and fails an invented one', () => {
    const run = step('bash', rg, missing);
    expect(
      gradeRun({ messages: [...run, say('`src/limits/upstream.ts` sets it to 7.')] }).pass,
    ).toBe(true);
    expect(gradeRun({ messages: [...run, say('src/client.ts sets it to 3.')] }).pass).toBe(false);
  });
});
