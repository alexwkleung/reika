import { describe, expect, it } from 'vitest';
import { buildTranscriptLog } from './transcriptlog.js';

describe('buildTranscriptLog interrupted turn', () => {
  it('carries the interruption onto the closing line, held and committed', () => {
    const aborted = {
      role: 'assistant' as const,
      content: '(aborted)',
      interrupted: true,
      durationMs: 3000,
    };
    expect(buildTranscriptLog([{ role: 'user', content: 'go' }, aborted]).held).toEqual({
      ms: 3000,
      interrupted: true,
    });
    const { items } = buildTranscriptLog([
      { role: 'user', content: 'go' },
      aborted,
      { role: 'user', content: 'again' },
    ]);
    expect(items.find(i => i.kind === 'worked')).toMatchObject({
      durationMs: 3000,
      interrupted: true,
    });
  });
});

describe('buildTranscriptLog tool row gaps', () => {
  it('gaps a read next to one that shows what the vision model said', () => {
    const chart = {
      role: 'tool' as const,
      callId: 'v1',
      summary: 'Read chart.png: image (image/png, 35270 bytes), described by the vision model',
      visionNotes: [{ text: 'Bar chart of latency by month.' }],
    };
    const read = { role: 'tool' as const, callId: 'r1', summary: 'Read src/a.ts (1-40 of 40)' };
    const { items } = buildTranscriptLog([chart, read, chart]);
    expect(items.map(i => i.kind === 'message' && i.ctx)).toEqual([
      { gap: false, groupedReads: false },
      { gap: true, groupedReads: false },
      { gap: true, groupedReads: true },
    ]);
  });
});
