import { describe, expect, it, vi } from 'vitest';
import React, { useState } from 'react';
import { render } from 'ink-testing-library';
import { Input } from './Input.js';

const UP = '\x1b[A';
const DOWN = '\x1b[B';

// Every wait polls for the state a key leads to rather than sleeping a fixed time: a 30ms sleep
// flaked on a loaded macOS runner. A key whose effect cannot be seen is followed by one whose
// effect can, since keys are handled in order.
const until = (check: () => void): Promise<void> =>
  vi.waitFor(check, { timeout: 3000, interval: 10 }).then(() => undefined);

type Stdin = ReturnType<typeof render>['stdin'];

// Keys written before Ink's input listener attaches are lost.
const listening = (stdin: Stdin): Promise<void> =>
  until(() => expect(stdin.listenerCount('readable')).toBeGreaterThan(0));

// Drives Input as a controlled component the way App does: keeps the value in
// state, records submissions into a history list, and clears on submit.
function Harness({ seed = [] as string[] }) {
  const [value, setValue] = useState('');
  const [history, setHistory] = useState<string[]>(seed);
  return (
    <Input
      value={value}
      onChange={setValue}
      onSubmit={v => {
        const trimmed = v.trim();
        if (trimmed) {
          setHistory(prev => (prev[prev.length - 1] === trimmed ? prev : [...prev, trimmed]));
        }
        setValue('');
      }}
      disabled={false}
      mode="agent"
      suggesting={false}
      history={history}
    />
  );
}

// The cursor is drawn as an inverse-video block; strip it (and any other ANSI)
// so assertions compare against the plain buffer text.
function plain(frame: string | undefined): string {
  return (frame ?? '').replace(/\x1b\[[0-9;]*m/g, '');
}

// The buffer's text with the box and prompt stripped, so an equality says what the box holds.
function content(frame: string | undefined): string {
  return plain(frame).replace(/[╭─╮│╰╯>?\s]/g, '');
}

// Which of the given rows holds the cursor block. Absent while the blink is off, so a wait on it
// simply waits out the blink.
function cursorRow(frame: string | undefined, rowsWith: string): number {
  const rows = (frame ?? '').split('\n').filter(l => plain(l).includes(rowsWith));
  return rows.findIndex(l => l.includes('\x1b[7m'));
}

describe('Input history recall', () => {
  it('walks older entries on ArrowUp and back to the draft on ArrowDown', async () => {
    const { stdin, lastFrame } = render(<Harness seed={['first', 'second']} />);
    await listening(stdin);

    stdin.write(UP);
    await until(() => expect(content(lastFrame())).toBe('second'));

    stdin.write(UP);
    await until(() => expect(content(lastFrame())).toBe('first'));

    // Already at the oldest entry: stays put, so the next DOWN lands one newer.
    stdin.write(UP);
    stdin.write(DOWN);
    await until(() => expect(content(lastFrame())).toBe('second'));

    // Past the newest entry: restores the (empty) draft.
    stdin.write(DOWN);
    await until(() => expect(content(lastFrame())).toBe(''));
  });

  it('walks the rows of a wrapped message before recalling history', async () => {
    const { stdin, lastFrame } = render(<Harness seed={['older entry']} />);
    await listening(stdin);
    // One typed line, wrapped onto three rows of the 100-column test terminal.
    stdin.write(Array.from({ length: 30 }, (_, i) => `draft${i}`).join(' '));
    await until(() => expect(cursorRow(lastFrame(), 'draft')).toBe(2));
    expect(
      plain(lastFrame())
        .split('\n')
        .filter(l => l.includes('draft')),
    ).toHaveLength(3);

    for (const row of [1, 0]) {
      stdin.write(UP);
      await until(() => expect(cursorRow(lastFrame(), 'draft')).toBe(row));
      expect(plain(lastFrame())).toContain('draft29');
      expect(plain(lastFrame())).not.toContain('older entry');
    }

    stdin.write(UP);
    await until(() => expect(plain(lastFrame())).toContain('older entry'));
    expect(plain(lastFrame())).not.toContain('draft');
  });

  it('preserves an in-progress draft when recalling and returning', async () => {
    const { stdin, lastFrame } = render(<Harness seed={['old']} />);
    await listening(stdin);

    stdin.write('draft');
    await until(() => expect(content(lastFrame())).toBe('draft'));

    stdin.write(UP);
    await until(() => expect(content(lastFrame())).toBe('old'));

    stdin.write(DOWN);
    await until(() => expect(content(lastFrame())).toBe('draft'));
  });

  it('does nothing on ArrowUp/ArrowDown with no history', async () => {
    const { stdin, lastFrame } = render(<Harness />);
    await listening(stdin);
    stdin.write(UP);
    stdin.write(DOWN);
    // Typed after both arrows, so it lands once they are handled: a recalled entry would sit
    // in front of it.
    stdin.write('x');
    await until(() => expect(plain(lastFrame())).toContain('x'));
    expect(content(lastFrame())).toBe('x');
  });

  it('records a submitted message into history', async () => {
    const { stdin, lastFrame } = render(<Harness />);
    await listening(stdin);

    stdin.write('hello');
    await until(() => expect(content(lastFrame())).toBe('hello'));
    stdin.write('\r');
    await until(() => expect(content(lastFrame())).toBe(''));

    stdin.write(UP);
    await until(() => expect(content(lastFrame())).toBe('hello'));
  });
});
