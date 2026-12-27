import { describe, expect, it } from 'vitest';
import { type RepeatEntry, flagRepeatedCall } from './repeatedcall.js';

const CWD = '/repo';

// Convenience: read calls keyed on path+offset.
const read = (
  seen: Map<string, RepeatEntry>,
  args: Record<string, unknown>,
  summary: string,
  payload: string | undefined = 'body',
) => flagRepeatedCall(seen, 'read', args, summary, payload, CWD);

// A search as grep/glob report it: the summary names the pattern and the count, never the scope.
const search = (
  seen: Map<string, RepeatEntry>,
  name: 'grep' | 'glob',
  args: Record<string, unknown>,
  summary = 'Found 1 matches for /findMe/',
) => flagRepeatedCall(seen, name, { pattern: 'findMe', ...args }, summary, 'body', CWD);

describe('flagRepeatedCall', () => {
  it('leaves the first call untouched', () => {
    const seen = new Map<string, RepeatEntry>();
    expect(read(seen, { path: 'a.ts' }, 'Read a.ts lines 1-200 of 800')).toBe('body');
  });

  it('flags a same-or-wider re-read from the same offset, but not a narrowing one', () => {
    const seen = new Map<string, RepeatEntry>();
    // All start at line 1. Widening (100 -> 300) is a repeat: the model already had those bytes.
    read(seen, { path: 'a.ts', limit: 100 }, 'Read a.ts lines 1-100 of 800');
    const wider = read(seen, { path: 'a.ts', limit: 300 }, 'Read a.ts lines 1-300 of 800');
    expect(wider).toContain('2 times');
    expect(wider?.startsWith('body')).toBe(true);
    // Narrowing (300 -> 80) is the move the omission marker asks for when the earlier copy was
    // capped — it returns bytes the model has NOT seen, so it restarts the run rather than
    // counting toward it. Observed: read(1-300) capped, read(1-150) capped again AND nudged
    // "won't make progress", and the model spun on the contradiction.
    const narrower = read(seen, { path: 'a.ts', limit: 80 }, 'Read a.ts lines 1-80 of 800');
    expect(narrower).toBe('body');
    // Repeating the narrow window IS the loop, and is caught on its second step.
    const again = read(seen, { path: 'a.ts', limit: 80 }, 'Read a.ts lines 1-80 of 800');
    expect(again).toContain('2 times');
  });

  it('treats a default-window read followed by an explicit narrower one as narrowing', () => {
    // The observed shape: read(path) with no limit is READ_DEFAULT_LIMIT lines, and the follow-up
    // names a smaller window explicitly. Resolved as the tool resolves it, not as absent-vs-present.
    const seen = new Map<string, RepeatEntry>();
    read(seen, { path: 'src/tools/bash.ts' }, 'Read src/tools/bash.ts lines 1-300 of 329');
    const narrower = read(
      seen,
      { path: 'src/tools/bash.ts', offset: 1, limit: 150 },
      'Read src/tools/bash.ts lines 1-150 of 329',
    );
    expect(narrower).toBe('body');
  });

  it('stops exempting narrowing after a bounded number of descents', () => {
    // A model shrinking 300 -> 200 -> 100 -> 50 -> 25 -> ... forever is spinning too. Same bound as
    // readtrace.ts (MAX_NARROWINGS = 3), so the metric and the nudge name the same read as the loop.
    const seen = new Map<string, RepeatEntry>();
    read(seen, { path: 'a.ts', limit: 300 }, 'Read a.ts lines 1-300 of 800');
    expect(read(seen, { path: 'a.ts', limit: 200 }, 'Read a.ts lines 1-200 of 800')).toBe('body');
    expect(read(seen, { path: 'a.ts', limit: 100 }, 'Read a.ts lines 1-100 of 800')).toBe('body');
    expect(read(seen, { path: 'a.ts', limit: 50 }, 'Read a.ts lines 1-50 of 800')).toBe('body');
    expect(read(seen, { path: 'a.ts', limit: 25 }, 'Read a.ts lines 1-25 of 800')).toContain(
      '2 times',
    );
  });

  it('names the remedy that works when the flagged copy was itself capped', () => {
    // "Identical bytes" was only true when the earlier copy shipped whole; under the fit-to-window
    // cap the same read can arrive gutted twice. The nudge must not tell the model the one move
    // that works (a read small enough to arrive whole) is pointless.
    const seen = new Map<string, RepeatEntry>();
    read(seen, { path: 'a.ts', limit: 150 }, 'Read a.ts lines 1-150 of 329');
    const second = read(seen, { path: 'a.ts', limit: 150 }, 'Read a.ts lines 1-150 of 329');
    expect(second).toContain('same window returns the same bytes');
    expect(second).toContain('read a range small enough to arrive whole');
    expect(second).not.toContain('identical bytes');
  });

  it('names the exact range in the read nudge (concrete redirect, not generic)', () => {
    const seen = new Map<string, RepeatEntry>();
    read(seen, { path: 'a.ts' }, 'Read a.ts lines 1-200 of 800');
    const second = read(seen, { path: 'a.ts' }, 'Read a.ts lines 1-200 of 800');
    // Points at the specific range via the summary, and keeps the escalating count.
    expect(second).toContain('Read a.ts lines 1-200 of 800');
    expect(second).toContain('2 times');
    expect(second).toContain(
      're-reading the same start line with the same window returns the same bytes',
    );
    expect(second?.startsWith('body')).toBe(true);
  });

  it('does not flag genuine forward paging (different offsets)', () => {
    const seen = new Map<string, RepeatEntry>();
    const a = read(seen, { path: 'a.ts', offset: 1 }, 'Read a.ts lines 1-200 of 800', 'b1');
    const b = read(seen, { path: 'a.ts', offset: 200 }, 'Read a.ts lines 200-399 of 800', 'b2');
    const c = read(seen, { path: 'a.ts', offset: 400 }, 'Read a.ts lines 400-599 of 800', 'b3');
    expect(a).toBe('b1');
    expect(b).toBe('b2');
    expect(c).toBe('b3');
  });

  it('tracks bash repeats keyed on summary (incl. byte count)', () => {
    const seen = new Map<string, RepeatEntry>();
    const s = 'Ran: grep -n blendAlbums src/server/index.ts (140 bytes output)';
    flagRepeatedCall(
      seen,
      'bash',
      { command: 'grep -n blendAlbums src/server/index.ts' },
      s,
      'o',
      CWD,
    );
    const again = flagRepeatedCall(
      seen,
      'bash',
      { command: 'grep -n blendAlbums src/server/index.ts' },
      s,
      'o',
      CWD,
    );
    expect(again).toContain('2 times');
  });

  it('does not flag bash when output size differs (changed/flaky command)', () => {
    const seen = new Map<string, RepeatEntry>();
    flagRepeatedCall(
      seen,
      'bash',
      { command: 'npm test' },
      'Ran: npm test (1200 bytes output)',
      'o',
      CWD,
    );
    const again = flagRepeatedCall(
      seen,
      'bash',
      { command: 'npm test' },
      'Ran: npm test (1500 bytes output)',
      'o',
      CWD,
    );
    expect(again).toBe('o'); // different byte count -> different summary -> not a repeat
  });

  it('bash does NOT clear read-tracking (interspersed grep -n must not reset it)', () => {
    const seen = new Map<string, RepeatEntry>();
    read(seen, { path: 'a.ts', limit: 100 }, 'Read a.ts lines 1-100 of 800');
    flagRepeatedCall(
      seen,
      'bash',
      { command: 'grep -n x a.ts' },
      'Ran: grep -n x a.ts (10 bytes output)',
      'o',
      CWD,
    );
    const second = read(seen, { path: 'a.ts', limit: 300 }, 'Read a.ts lines 1-300 of 800');
    expect(second).toContain('2 times'); // read memory survived the bash call
  });

  it('edit/write resets memory so a later identical read is not flagged', () => {
    const seen = new Map<string, RepeatEntry>();
    read(seen, { path: 'a.ts' }, 'Read a.ts lines 1-200 of 800');
    flagRepeatedCall(seen, 'edit', { path: 'a.ts' }, 'Edited a.ts', undefined, CWD);
    const after = read(seen, { path: 'a.ts' }, 'Read a.ts lines 1-200 of 800');
    expect(after).toBe('body');
  });

  it('passes untracked tools (fetch/search) through without flagging or clearing', () => {
    const seen = new Map<string, RepeatEntry>();
    read(seen, { path: 'a.ts' }, 'Read a.ts lines 1-200 of 800');
    const fetched = flagRepeatedCall(seen, 'fetch_url', { url: 'x' }, 'Fetched x', 'page', CWD);
    expect(fetched).toBe('page');
    // read memory not cleared by the untracked tool:
    const second = read(seen, { path: 'a.ts' }, 'Read a.ts lines 1-200 of 800');
    expect(second).toContain('2 times');
  });

  it('escalates the grep count across identical-pattern repeats', () => {
    const seen = new Map<string, RepeatEntry>();
    const s = 'Found 0 matches for /discover/';
    flagRepeatedCall(seen, 'grep', { pattern: 'discover' }, s, '', CWD);
    flagRepeatedCall(seen, 'grep', { pattern: 'discover' }, s, '', CWD);
    expect(flagRepeatedCall(seen, 'grep', { pattern: 'discover' }, s, '', CWD)).toContain(
      '3 times',
    );
  });

  it.each(['grep', 'glob'] as const)(
    'does not flag a %s of another folder with the same count (#1299)',
    name => {
      const seen = new Map<string, RepeatEntry>();
      search(seen, name, { path: 'src/a' });
      expect(search(seen, name, { path: 'src/b' })).toBe('body');
      expect(search(seen, name, {})).toBe('body');
    },
  );

  it.each(['grep', 'glob'] as const)(
    'flags a repeated %s however its path is spelled (#1299)',
    name => {
      const seen = new Map<string, RepeatEntry>();
      search(seen, name, { path: 'src' });
      expect(search(seen, name, { path: './src/' })).toContain('2 times');
      expect(search(seen, name, { path: `${CWD}/src` })).toContain('3 times');
      const atRoot = new Map<string, RepeatEntry>();
      search(atRoot, name, {});
      expect(search(atRoot, name, { path: '.' })).toContain('2 times');
    },
  );

  it('keys a grep on its include filter too (#1299)', () => {
    const seen = new Map<string, RepeatEntry>();
    search(seen, 'grep', { include: '*.ts' });
    expect(search(seen, 'grep', { include: '*.md' })).toBe('body');
    expect(search(seen, 'grep', {})).toBe('body');
    expect(search(seen, 'grep', { include: '*.ts' })).toContain('2 times');
  });

  it('handles an undefined payload on a repeat without crashing', () => {
    const seen = new Map<string, RepeatEntry>();
    read(seen, { path: 'a.ts', offset: 999 }, 'Read a.ts: offset 999 past end of file', undefined);
    const out = read(
      seen,
      { path: 'a.ts', offset: 999 },
      'Read a.ts: offset 999 past end of file',
      undefined,
    );
    expect(out).toMatch(/2 times/);
  });
});
