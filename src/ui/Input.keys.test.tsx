import { describe, expect, it, vi } from 'vitest';
import React, { useState } from 'react';
import { render } from 'ink-testing-library';
import { Input } from './Input.js';

// The readline editing keys, driven through a rendered Input. Cursor moves are checked through
// the next insertion, since the cursor itself is only an inverse cell.

const until = (check: () => void): Promise<void> =>
  vi.waitFor(check, { timeout: 3000, interval: 10 }).then(() => undefined);

type Stdin = ReturnType<typeof render>['stdin'];

const listening = (stdin: Stdin): Promise<void> =>
  until(() => expect(stdin.listenerCount('readable')).toBeGreaterThan(0));

// The buffer as it stands: a multi-line one is more than the one row boxText reads.
let buffer = '';

function Harness({ onPasteImage }: { onPasteImage?: () => void }) {
  const [value, setValue] = useState('');
  buffer = value;
  return (
    <Input
      value={value}
      onChange={setValue}
      onSubmit={() => setValue('')}
      disabled={false}
      mode="agent"
      suggesting={false}
      history={[]}
      onPasteImage={onPasteImage}
    />
  );
}

// The text inside the box, cursor and border stripped.
function boxText(frame: string | undefined): string {
  const row = (frame ?? '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n')
    .find(l => l.includes('> '));
  return (row ?? '').replace(/^.*?> /, '').replace(/[│\s\u00a0]+$/, '');
}

async function typed(text: string) {
  const app = render(<Harness />);
  await listening(app.stdin);
  app.stdin.write(text);
  await until(() => expect(boxText(app.lastFrame())).toBe(text));
  return app;
}

const CTRL_A = '\x01';
const CTRL_B = '\x02';
const CTRL_D = '\x04';
const CTRL_F = '\x06';
const CTRL_K = '\x0b';
const CTRL_U = '\x15';
const CTRL_W = '\x17';
const ALT_D = '\x1bd';
const CTRL_V = '\x16';
const ALT_V = '\x1bv';

describe('Input image paste keys', () => {
  it.each([
    ['ctrl-v', CTRL_V],
    ['alt-v', ALT_V],
  ])('%s asks for the clipboard image and types nothing', async (_name, sequence) => {
    const onPasteImage = vi.fn();
    const app = render(<Harness onPasteImage={onPasteImage} />);
    await listening(app.stdin);
    app.stdin.write('a');
    app.stdin.write(sequence);
    app.stdin.write('b');
    await until(() => expect(boxText(app.lastFrame())).toBe('ab'));
    expect(onPasteImage).toHaveBeenCalledTimes(1);
  });
});

describe('Input editing keys', () => {
  it('ctrl-d deletes the character under the cursor', async () => {
    const app = await typed('abc def');
    app.stdin.write(CTRL_A);
    app.stdin.write(CTRL_D);
    await until(() => expect(boxText(app.lastFrame())).toBe('bc def'));
  });

  it('ctrl-d at the end of the line changes nothing', async () => {
    const app = await typed('abc');
    app.stdin.write(CTRL_D);
    app.stdin.write('X');
    await until(() => expect(boxText(app.lastFrame())).toBe('abcX'));
  });

  it('ctrl-f and ctrl-b move one character', async () => {
    const app = await typed('abc');
    app.stdin.write(CTRL_A);
    app.stdin.write(CTRL_F);
    app.stdin.write(CTRL_F);
    app.stdin.write(CTRL_B);
    app.stdin.write('X');
    await until(() => expect(boxText(app.lastFrame())).toBe('aXbc'));
  });

  it('alt-d deletes the word ahead', async () => {
    const app = await typed('abc def ghi');
    app.stdin.write(CTRL_A);
    app.stdin.write(ALT_D);
    await until(() => expect(boxText(app.lastFrame())).toBe(' def ghi'));
  });

  it('ctrl-w deletes the word behind', async () => {
    const app = await typed('abc def');
    app.stdin.write(CTRL_W);
    await until(() => expect(boxText(app.lastFrame())).toBe('abc'));
  });

  it('deletes and steps over an emoji whole', async () => {
    const app = await typed('ab👍🏽c');
    app.stdin.write(CTRL_B);
    app.stdin.write('\x7f');
    await until(() => expect(boxText(app.lastFrame())).toBe('abc'));

    const steps = await typed('a👍b');
    for (const key of [CTRL_B, CTRL_B, 'X']) steps.stdin.write(key);
    await until(() => expect(boxText(steps.lastFrame())).toBe('aX👍b'));
    steps.stdin.write(CTRL_D);
    await until(() => expect(boxText(steps.lastFrame())).toBe('aXb'));
  });

  it('forward Delete removes what is after the cursor, and Backspace what is before', async () => {
    const app = await typed('abc def');
    app.stdin.write(CTRL_A);
    app.stdin.write('\x1b[3~');
    await until(() => expect(boxText(app.lastFrame())).toBe('bc def'));
    app.stdin.write(CTRL_F);
    app.stdin.write('\x7f');
    await until(() => expect(boxText(app.lastFrame())).toBe('c def'));
    // With ctrl, the word ahead.
    app.stdin.write('\x1b[3;5~');
    await until(() => expect(boxText(app.lastFrame()).trim()).toBe('def'));
  });

  it('ctrl-u and ctrl-k stop at the current line, then take the line break', async () => {
    const press = async (app: { stdin: Stdin }, key: string, want: string) => {
      app.stdin.write(key);
      await until(() => expect(buffer).toBe(want));
    };
    const twoLines = async () => {
      const app = await typed('one');
      await press(app, '\\', 'one\\');
      await press(app, '\r', 'one\n');
      await press(app, 'two', 'one\ntwo');
      return app;
    };
    const up = await twoLines();
    await press(up, CTRL_U, 'one\n');
    await press(up, CTRL_U, 'one');
    await press(up, CTRL_U, '');
    up.unmount();

    const down = await twoLines();
    down.stdin.write('\x1b[A');
    down.stdin.write(CTRL_A);
    await press(down, CTRL_K, '\ntwo');
    await press(down, CTRL_K, 'two');
    await press(down, CTRL_K, '');
    down.unmount();
  });
});
