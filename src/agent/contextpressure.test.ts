import { afterEach, describe, expect, it } from 'vitest';
import {
  CONTEXT_NOTICE_BAND,
  PRESSURE_LINE_MARKER,
  buildContextPressureLine,
  contextNoticeEnabled,
  contextNoticeScope,
  contextPressureBand,
  contextPressureNotice,
  readPagesLeft,
} from './contextpressure.js';

// 27k threshold: the corpus's dominant window (evals/preshed-report.ts), and the number the band
// was sized against.
const THRESHOLD = 27000;

describe('contextPressureBand', () => {
  it('is silent under the band', () => {
    expect(contextPressureBand(0)).toBe(0);
    expect(contextPressureBand(0.59)).toBe(0);
    expect(contextPressureBand(Number.NaN)).toBe(0);
  });

  it('quantizes to whole tenths so bytes only change at a crossing', () => {
    expect(contextPressureBand(CONTEXT_NOTICE_BAND)).toBe(60);
    expect(contextPressureBand(0.68)).toBe(60);
    expect(contextPressureBand(0.7)).toBe(70);
    expect(contextPressureBand(0.99)).toBe(90);
  });

  it('caps at 100 for a fill already over the threshold', () => {
    expect(contextPressureBand(1)).toBe(100);
    expect(contextPressureBand(1.4)).toBe(100);
  });
});

describe('readPagesLeft', () => {
  it('prices the room left at the band top edge in default read pages', () => {
    // The 60% band is priced at 70%: (1 - 0.7) * 27000 = 8100 tokens; one page is READ_COST_TOKENS.
    expect(readPagesLeft(60, THRESHOLD)).toBe(3);
    expect(readPagesLeft(70, THRESHOLD)).toBe(2);
  });

  it('never says zero — in the top band the next read crosses it', () => {
    expect(readPagesLeft(90, THRESHOLD)).toBe(1);
    expect(readPagesLeft(100, THRESHOLD)).toBe(1);
  });
});

describe('buildContextPressureLine', () => {
  it('carries the marker, the band, the horizon and the narrow-read advice', () => {
    const text = buildContextPressureLine({ percent: 60, readsLeft: 4 });
    expect(text).toContain(PRESSURE_LINE_MARKER);
    expect(text).toContain('About 60%');
    expect(text).toContain('4 more default read pages');
    expect(text).toContain('Read narrowly');
    expect(text).toContain('offset/limit');
  });

  it('pluralizes a single page', () => {
    expect(buildContextPressureLine({ percent: 90, readsLeft: 1 })).toContain(
      '1 more default read page would',
    );
  });

  it('reads as standing status, not as a message or an event', () => {
    const text = buildContextPressureLine({ percent: 70, readsLeft: 3 });
    expect(text).toMatch(/^--- reika status \(auto-generated — not user input/);
    expect(text).toContain('repeated every round, not a new message');
    // The word the dropped-payload ledger owns: a pressure line that says it reads as the
    // "your fresh reads were dropped" misreading the standing notice already produced once.
    expect(text.toLowerCase()).not.toContain('dropped');
  });

  it('drops the subagent clause when the round has no subagent tool', () => {
    const text = buildContextPressureLine({ percent: 60, readsLeft: 3, canSubagent: false });
    expect(text).toContain(PRESSURE_LINE_MARKER);
    expect(text).not.toContain('subagent');
    // The rest of the advice still reads whole.
    expect(text).toContain('Read narrowly from here: offset/limit');
    expect(text).toContain('make the edit now instead of reading more.');
  });

  it('is byte-identical for any two fills inside a band', () => {
    const at = (fill: number) =>
      buildContextPressureLine({
        percent: contextPressureBand(fill),
        readsLeft: readPagesLeft(contextPressureBand(fill), THRESHOLD),
      });
    expect(at(0.6)).toBe(at(0.69));
    expect(at(0.7)).not.toBe(at(0.69));
  });
});

describe('contextPressureNotice', () => {
  const saved = process.env.REIKA_CONTEXT_NOTICE;
  afterEach(() => {
    if (saved === undefined) delete process.env.REIKA_CONTEXT_NOTICE;
    else process.env.REIKA_CONTEXT_NOTICE = saved;
  });

  it('is on by default, and a strict no-op when set to 0', () => {
    delete process.env.REIKA_CONTEXT_NOTICE;
    expect(contextNoticeEnabled()).toBe(true);
    expect(contextPressureNotice({ fill: 0.95, thresholdTokens: THRESHOLD })).toContain(
      PRESSURE_LINE_MARKER,
    );

    process.env.REIKA_CONTEXT_NOTICE = '0';
    expect(contextNoticeEnabled()).toBe(false);
    expect(contextPressureNotice({ fill: 0.95, thresholdTokens: THRESHOLD })).toBe('');

    process.env.REIKA_CONTEXT_NOTICE = '1';
    expect(contextNoticeEnabled()).toBe(true);
  });

  it('stays silent under the band even when enabled', () => {
    delete process.env.REIKA_CONTEXT_NOTICE;
    expect(contextPressureNotice({ fill: 0.59, thresholdTokens: THRESHOLD })).toBe('');
  });

  it('composes the band and horizon from the fill and the threshold', () => {
    delete process.env.REIKA_CONTEXT_NOTICE;
    const text = contextPressureNotice({ fill: 0.72, thresholdTokens: THRESHOLD });
    expect(text).toContain(PRESSURE_LINE_MARKER);
    expect(text).toContain('About 70%');
    expect(text).toContain('2 more default read pages');
  });
});

describe('contextNoticeScope', () => {
  it('is for agent turns', () => {
    expect(contextNoticeScope({ promptMode: 'agent' })).toBe(true);
    expect(contextNoticeScope({})).toBe(true);
  });

  it('keeps out of plan (its own fill ladder), chat (no file tools), minimal, grind and subagents', () => {
    expect(contextNoticeScope({ promptMode: 'plan' })).toBe(false);
    expect(contextNoticeScope({ promptMode: 'chat' })).toBe(false);
    expect(contextNoticeScope({ promptMode: 'agent', minimalPrompt: true })).toBe(false);
    expect(contextNoticeScope({ promptMode: 'agent', grindPrompt: true })).toBe(false);
    expect(contextNoticeScope({ promptMode: 'agent', reportAtCap: true })).toBe(false);
  });
});
