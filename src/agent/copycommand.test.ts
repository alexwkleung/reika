import { describe, expect, it } from 'vitest';
import type { Message } from '../types.js';
import { codeBlocks, copyReceipt, pickCopyText } from './copycommand.js';

const user = (content: string): Message => ({ role: 'user', content });
const reply = (content: string, extra: Partial<Message> = {}): Message =>
  ({ role: 'assistant', content, ...extra }) as Message;

describe('pickCopyText', () => {
  const messages: Message[] = [
    user('first'),
    reply('First answer.'),
    user('second'),
    reply('Let me read the file.', {
      toolCalls: [{ id: '1', name: 'read', arguments: '{}' }],
    } as Partial<Message>),
    reply('Second answer with code:\n\n```ts\nconst a = 1;\n```\n\nand more:\n\n~~~\nls -la\n~~~'),
    reply('Compaction note 1', { compactionNote: true } as Partial<Message>),
  ];

  it('copies the last reply, skipping narration before a call and compaction notes', () => {
    const pick = pickCopyText(messages, '');
    expect(pick).toMatchObject({ text: (messages[4] as { content: string }).content });
    expect('label' in pick && pick.label).toMatch(/^the last reply \(\d+ chars\)$/);
  });

  it('counts back by reply with a number', () => {
    expect(pickCopyText(messages, '2')).toMatchObject({ text: 'First answer.' });
    expect(pickCopyText(messages, '3')).toEqual({ error: 'There are 2 replies to copy from.' });
  });

  it('copies the last code block of the newest reply that has one', () => {
    expect(pickCopyText(messages, 'code')).toEqual({
      text: 'ls -la',
      label: 'the last code block (1 line)',
    });
    expect(pickCopyText([reply('no code here')], 'code')).toEqual({
      error: 'No code block in the replies so far.',
    });
  });

  it('says so when there is nothing to copy or the argument is unknown', () => {
    expect(pickCopyText([user('hi')], '')).toHaveProperty('error');
    expect(pickCopyText(messages, 'everything')).toHaveProperty('error');
  });
});

describe('codeBlocks', () => {
  it('reads the language, keeps inner indentation and needs a matching closer', () => {
    const md = [
      '```python',
      'def f():',
      '    return 1',
      '```',
      'text',
      '````',
      '```',
      'nested',
      '````',
    ].join('\n');
    expect(codeBlocks(md)).toEqual([
      { lang: 'python', code: 'def f():\n    return 1' },
      { lang: '', code: '```\nnested' },
    ]);
  });

  it('runs an unclosed fence to the end', () => {
    expect(codeBlocks('```sh\necho hi')).toEqual([{ lang: 'sh', code: 'echo hi' }]);
  });
});

describe('copyReceipt', () => {
  it('claims a copy only when a tool took it', () => {
    expect((copyReceipt('x', { ok: true, via: 'tool' }) as { content: string }).content).toBe(
      'Copied x.',
    );
    expect((copyReceipt('x', { ok: true, via: 'osc52' }) as { content: string }).content).toContain(
      'OSC 52',
    );
    expect(copyReceipt('x', { ok: false })).toMatchObject({ tone: 'warn' });
  });
});
