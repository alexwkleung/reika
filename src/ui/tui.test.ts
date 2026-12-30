import { describe, expect, it, vi } from 'vitest';
import { exitOnceLeft, resumeLine } from './tui.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

describe('resumeLine', () => {
  it('is a line of its own, ending in the command and a newline for the shell prompt', () => {
    const plain = resumeLine('reika --resume 8d90ed').replace(/\x1b\[[\d;]*m/g, '');
    expect(plain).toBe('\nResume this session: reika --resume 8d90ed\n');
  });
});

describe('exitOnceLeft', () => {
  it('holds the exit for the save and the MCP shutdown, and for nothing else', async () => {
    const exit = vi.fn();
    let finishLeaving!: () => void;
    const left = new Promise<void>(resolve => (finishLeaving = resolve));
    const done = exitOnceLeft(Promise.resolve(), left, exit);
    await settle();
    expect(exit).not.toHaveBeenCalled();
    finishLeaving();
    await done;
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('exits non-zero when the UI crashed', async () => {
    const exit = vi.fn();
    await exitOnceLeft(Promise.reject(new Error('render failed')), Promise.resolve(), exit);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
