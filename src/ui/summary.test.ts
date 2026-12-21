import { describe, expect, it } from 'vitest';
import type { Message } from '../types.js';
import { buildSummary, hasActivity } from './summary.js';

const NOW = Date.now();
const startedAt = NOW - 60_000; // 1 minute ago

const baseUsage = { promptTokens: 0, completionTokens: 0 };
const baseApprovals = { approved: 0, declined: 0 };

describe('hasActivity', () => {
  it('returns false for empty messages', () => {
    expect(hasActivity([])).toBe(false);
  });

  it('returns false for only nested user messages', () => {
    const msgs: Message[] = [{ role: 'user', content: 'sub task', nested: true }];
    expect(hasActivity(msgs)).toBe(false);
  });

  it('returns true when a top-level user message exists', () => {
    const msgs: Message[] = [{ role: 'user', content: 'hi' }];
    expect(hasActivity(msgs)).toBe(true);
  });

  it('returns false for the /new receipt (meta echo + system notice)', () => {
    const msgs: Message[] = [
      { role: 'user', content: '/new', meta: true },
      { role: 'system', content: 'New session — conversation, tokens, and mode reset.' },
    ];
    expect(hasActivity(msgs)).toBe(false);
  });
});

describe('buildSummary', () => {
  it('totals the context trims and compactions in the scrollback notices own words', () => {
    const out = buildSummary([], baseUsage, startedAt, baseApprovals, { sheds: 3, folds: 1 });
    expect(out).toContain('Context:         3 trims, 1 compaction');
    expect(buildSummary([], baseUsage, startedAt, baseApprovals, { sheds: 1, folds: 0 })).toContain(
      'Context:         1 trim',
    );
  });

  it('leaves the context line off when nothing was trimmed', () => {
    const out = buildSummary([], baseUsage, startedAt, baseApprovals, { sheds: 0, folds: 0 });
    expect(out).not.toContain('Context:');
  });

  it('reports zero turns and zero tools on empty history', () => {
    const out = buildSummary([], baseUsage, startedAt, baseApprovals);
    expect(out).toContain('0 user · 0 assistant');
    expect(out).toContain('Tools:           0');
  });

  it('counts top-level turns but skips nested ones', () => {
    const msgs: Message[] = [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'sub', nested: true },
      { role: 'assistant', content: 'sub-resp', nested: true },
      // A compaction note is top-level in the scrollback (#498) but answers the harness, not a turn.
      { role: 'assistant', content: 'note', compactionNote: true },
      { role: 'user', content: 'c' },
    ];
    const out = buildSummary(msgs, baseUsage, startedAt, baseApprovals);
    expect(out).toContain('2 user · 1 assistant');
  });

  it('counts tool calls and lists them in descending order', () => {
    const msgs: Message[] = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: '1', name: 'grep', args: {} },
          { id: '2', name: 'grep', args: {} },
          { id: '3', name: 'read', args: {} },
        ],
      },
    ];
    const out = buildSummary(msgs, baseUsage, startedAt, baseApprovals);
    expect(out).toContain('Tools:           3');
    expect(out).toMatch(/2 grep.*1 read/); // ordered by count desc
  });

  it('extracts files modified from edit/write tool calls', () => {
    const msgs: Message[] = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: '1', name: 'edit', args: { path: 'src/foo.ts' } },
          { id: '2', name: 'write', args: { path: 'src/bar.ts' } },
          { id: '3', name: 'read', args: { path: 'src/baz.ts' } }, // not a mutation
        ],
      },
    ];
    const out = buildSummary(msgs, baseUsage, startedAt, baseApprovals);
    expect(out).toContain('src/foo.ts');
    expect(out).toContain('src/bar.ts');
    expect(out).not.toContain('src/baz.ts');
  });

  it('counts subagent calls separately', () => {
    const msgs: Message[] = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: '1', name: 'subagent', args: { task: 'x' } }],
      },
    ];
    const out = buildSummary(msgs, baseUsage, startedAt, baseApprovals);
    expect(out).toContain('Subagents:       1');
  });

  it('renders token counts with thousands separators', () => {
    const out = buildSummary(
      [],
      { promptTokens: 12345, completionTokens: 6789 },
      startedAt,
      baseApprovals,
    );
    expect(out).toContain('12,345');
    expect(out).toContain('6,789');
  });

  it('marks the token counts when a cut round is in them', () => {
    const out = buildSummary(
      [],
      { promptTokens: 12345, completionTokens: 6789, estimated: true },
      startedAt,
      baseApprovals,
    );
    expect(out).toContain('~12,345 ↑  ~6,789 ↓');
  });

  it('shows approval counts', () => {
    const out = buildSummary([], baseUsage, startedAt, { approved: 3, declined: 1 });
    expect(out).toContain('3 approved, 1 declined');
  });

  it('reports (none) when no files modified', () => {
    const out = buildSummary([], baseUsage, startedAt, baseApprovals);
    expect(out).toContain('Files modified:  (none)');
  });

  it('lists files a bash command changed alongside edit-tool ones', () => {
    const msgs: Message[] = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: '1', name: 'edit', args: { path: 'a.ts' } }],
      },
      {
        role: 'tool',
        callId: '2',
        summary: "Ran: sed -i '' s/x/y/ b.ts (0 bytes output)",
        changes: {
          files: [{ path: 'b.ts', kind: 'modified', hunks: [], added: 1, removed: 1 }],
          more: 0,
        },
      },
    ];
    const out = buildSummary(msgs, baseUsage, startedAt, baseApprovals);
    expect(out).toContain('Files modified:  a.ts, b.ts');
  });
});
