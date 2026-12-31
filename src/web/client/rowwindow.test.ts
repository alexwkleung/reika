import { describe, expect, it } from 'vitest';
import type { WireMessage } from '../protocol.js';
import { WINDOW_ROWS, windowStart } from './rowwindow.js';
import { buildTranscriptLog } from './transcriptlog.js';

const items = (messages: WireMessage[]) => buildTranscriptLog(messages).items;
const user = (i: number, nested = false): WireMessage =>
  ({ role: 'user', content: `m${i}`, ...(nested ? { nested: true } : {}) }) as WireMessage;

describe('windowStart', () => {
  it('starts a long conversation at its newest rows and a short one at its first', () => {
    const long = items(Array.from({ length: 500 }, (_, i) => user(i)));
    expect(windowStart(long, long.length)).toBe(500 - WINDOW_ROWS);
    expect(windowStart(long.slice(0, 10), 10)).toBe(0);
  });

  it('reaches the first row a page at a time', () => {
    const long = items(Array.from({ length: 150 }, (_, i) => user(i)));
    const starts: number[] = [];
    for (let at = long.length; at > 0;) starts.push((at = windowStart(long, at)));
    expect(starts).toEqual([90, 30, 0]);
  });

  it("never cuts a subagent's block, which is keyed by its first row", () => {
    const rows = items(Array.from({ length: 200 }, (_, i) => user(i, i >= 100 && i < 180)));
    // 60 back from the end lands inside the block, so the row before it is where drawing starts.
    expect(windowStart(rows, rows.length)).toBe(99);
  });
});
