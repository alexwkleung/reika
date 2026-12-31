import { describe, expect, it } from 'vitest';
import { isBloomName } from './bloom.js';

describe('isBloomName', () => {
  it('takes the name alone, in a conversation that has not begun', () => {
    expect(isBloomName('reika', 'agent', [])).toBe(true);
    expect(isBloomName('  Reika ', 'chat', [])).toBe(true);
    // Launch notices and command echoes are not a conversation.
    const notices = [{ role: 'system' }, { role: 'user', meta: true }];
    expect(isBloomName('reika', 'plan', notices)).toBe(true);
  });

  it('leaves anything that says more than the name', () => {
    for (const line of ['hey reika', 'reika?', 'reika --help', '!reika', '']) {
      expect(isBloomName(line, 'agent', [])).toBe(false);
    }
  });

  it('leaves the command in shell mode, and a mode it does not know yet', () => {
    expect(isBloomName('reika', 'shell', [])).toBe(false);
    expect(isBloomName('reika', undefined, [])).toBe(false);
  });

  it('leaves what may be an answer to the model', () => {
    expect(isBloomName('reika', 'agent', [{ role: 'user' }, { role: 'assistant' }])).toBe(false);
    expect(isBloomName('reika', 'agent', [{ role: 'user' }])).toBe(false);
  });
});
