import { describe, expect, it } from 'vitest';
import React from 'react';
import { Box } from 'ink';
import { render } from 'ink-testing-library';
import stripAnsi from 'strip-ansi';
import { Input } from './Input.js';
import { unwrapBoxPaste } from './boxpaste.js';

// What a terminal selection over the input box copies: the frame exactly as drawn.
function copiedBox(value: string): string {
  const app = render(
    <Box flexDirection="column" paddingX={1}>
      <Input
        value={value}
        onChange={() => {}}
        onSubmit={() => {}}
        disabled={false}
        mode="agent"
        suggesting={false}
        history={[]}
      />
    </Box>,
  );
  const out = stripAnsi(app.lastFrame() ?? '')
    .split('\n')
    .filter(l => l.trim())
    .join('\n');
  app.unmount();
  return out;
}

describe('unwrapBoxPaste', () => {
  it('rejoins a long message the box wrapped onto several rows', () => {
    const value = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
    const copied = copiedBox(value);
    expect(copied.split('\n').length).toBeGreaterThan(4);
    expect(unwrapBoxPaste(copied)).toBe(value);
  });

  it('keeps the line breaks and indentation the user typed', () => {
    const value = 'first line\n  indented\n\nafter a blank';
    expect(unwrapBoxPaste(copiedBox(value))).toBe(value);
  });

  it('keeps typed breaks inside a wrapped message', () => {
    const long = Array.from({ length: 30 }, (_, i) => `w${i}`).join(' ');
    const value = `${long}\nshort\n${long}`;
    expect(unwrapBoxPaste(copiedBox(value))).toBe(value);
  });

  it('joins a word broken mid-way without inventing a space', () => {
    const value = `${'x'.repeat(150)} tail`;
    expect(unwrapBoxPaste(copiedBox(value))).toBe(value);
  });

  it('strips a frame that is not the input box, keeping its lines', () => {
    const copied = ['╭────────────╮', '│ Allow edit │', '│   src/a.ts │', '╰────────────╯'].join(
      '\n',
    );
    expect(unwrapBoxPaste(copied)).toBe('Allow edit\n  src/a.ts');
  });

  it('leaves a table drawn in box characters alone', () => {
    const table = '│ a │ b │\n│ 1 │ 2 │';
    expect(unwrapBoxPaste(table)).toBe(table);
  });

  it('leaves ordinary text alone', () => {
    for (const text of ['plain\ntext', 'a │ in prose\nand more', 'one │ line │']) {
      expect(unwrapBoxPaste(text)).toBe(text);
    }
  });
});
