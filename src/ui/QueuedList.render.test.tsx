import React from 'react';
import { render } from 'ink-testing-library';
import { describe, expect, it } from 'vitest';
import type { QueuedMessage } from '../agent/busyqueue.js';
import { QueuedList, queuedRows } from './QueuedList.js';

describe('QueuedList', () => {
  // The dialogs and the live region budget by queuedRows, so it has to be what is drawn.
  it('draws the rows it says it does, however long the messages and the queue are', () => {
    for (const count of [1, 5, 6, 30]) {
      const queue = Array.from({ length: count }, (_, i) => ({
        content: `message ${i} ${'and more words '.repeat(30)}`,
      })) as QueuedMessage[];
      const frame = render(<QueuedList queue={queue} />).lastFrame() ?? '';
      expect(frame.split('\n').length, `${count} queued`).toBe(queuedRows(count));
      expect(frame).toContain('next › message 0');
      expect(frame.includes('more queued')).toBe(count > 5);
    }
  });
});
