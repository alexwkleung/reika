import { describe, expect, it } from 'vitest';
import {
  backgroundChipCount,
  backgroundRunningLabel,
  backgroundWaitLabel,
  diffStatRuns,
  outcomeRuns,
  noticeRuns,
  changeLabel,
  formatElapsed,
  formatDurationMs,
  formatTokensPerSecond,
  mcpStartupLine,
  outputUnderRow,
  prefillLabel,
  rateLimitLabel,
  streamStallLabel,
  TIMER_AFTER_S,
  toolLabel,
  callGlyphSlot,
  callProgressLabel,
  toolTimer,
  toolVerb,
} from './format.js';

describe('formatElapsed', () => {
  it('renders bare seconds under a minute', () => {
    expect(formatElapsed(0)).toBe('0s');
    expect(formatElapsed(59)).toBe('59s');
  });

  it('pads seconds once minutes appear', () => {
    expect(formatElapsed(60)).toBe('1m 00s');
    expect(formatElapsed(303)).toBe('5m 03s');
    expect(formatElapsed(3599)).toBe('59m 59s');
  });

  it('rolls minutes into hours at 60m (issue #74)', () => {
    expect(formatElapsed(3600)).toBe('1h 00m 00s');
    expect(formatElapsed(4212)).toBe('1h 10m 12s');
    expect(formatElapsed(7325)).toBe('2h 02m 05s');
  });
});

describe('formatDurationMs', () => {
  it('rounds milliseconds to the nearest second', () => {
    expect(formatDurationMs(12000)).toBe('12s');
    expect(formatDurationMs(12499)).toBe('12s');
    expect(formatDurationMs(12500)).toBe('13s');
  });

  it('matches the status-bar format above an hour', () => {
    expect(formatDurationMs(4_212_000)).toBe('1h 10m 12s');
  });
});

describe('formatTokensPerSecond', () => {
  it('keeps one decimal under 10, where the difference is what the reader is looking at', () => {
    expect(formatTokensPerSecond(8.44)).toBe('8.4 tok/s');
    expect(formatTokensPerSecond(3.16)).toBe('3.2 tok/s');
  });

  // 9.96 rounds to 10, and `10.0 tok/s` next to `10 tok/s` on the next round is the kind of jitter a
  // status bar must not show.
  it('crosses to whole numbers without a trailing .0', () => {
    expect(formatTokensPerSecond(9.96)).toBe('10 tok/s');
    expect(formatTokensPerSecond(20.4)).toBe('20 tok/s');
    expect(formatTokensPerSecond(999.4)).toBe('999 tok/s');
  });

  // Rounded before the four-digit branch is chosen, or 999.6 prints `1000 tok/s` — a width no other
  // rate shows — on its way from `999 tok/s` to `1.0k tok/s`.
  it('rounds before choosing the compact form', () => {
    expect(formatTokensPerSecond(999.6)).toBe('1.0k tok/s');
    expect(formatTokensPerSecond(999.99)).toBe('1.0k tok/s');
  });

  it('compacts a four-digit rate like a token count', () => {
    expect(formatTokensPerSecond(1234)).toBe('1.2k tok/s');
    expect(formatTokensPerSecond(20_000)).toBe('20k tok/s');
  });

  it('renders nothing when there is no rate', () => {
    expect(formatTokensPerSecond(undefined)).toBe('');
    expect(formatTokensPerSecond(0)).toBe('');
    expect(formatTokensPerSecond(Number.NaN)).toBe('');
  });
});

describe('callGlyphSlot', () => {
  it('marks only a background call with the info slot', () => {
    expect(callGlyphSlot('background_task')).toBe('info');
    expect(callGlyphSlot('stop_background_task')).toBe('info');
    expect(callGlyphSlot('bash')).toBe('tool');
    expect(callGlyphSlot('subagent')).toBe('tool');
  });
});

describe('toolLabel', () => {
  // `ask_user` is named for the model (it says who is being asked); the chip is for the user,
  // where it should read like every other one-word tool name.
  it('renders ask_user as Ask', () => {
    expect(toolLabel('ask_user')).toBe('Ask');
  });

  // Same wart, same fix: the chip showed the raw `fetch_url`. The args already carry the URL, so
  // the label has no work to do beyond naming the verb.
  it('renders fetch_url as Fetch', () => {
    expect(toolLabel('fetch_url')).toBe('Fetch');
  });

  it('capitalizes tools with no override', () => {
    expect(toolLabel('bash')).toBe('Bash');
    expect(toolLabel('edit')).toBe('Edit');
  });

  // #1520: its only argument is a task id, so the label has to name what the id is of.
  it('names the background stop after the pair it belongs to', () => {
    expect(toolLabel('stop_background_task')).toBe('Stop Background');
  });

  // MCP tools (#265) arrive as `mcp__server__tool`; the chip is read by a human, who types
  // `/server:tool` to invoke the same tool.
  it('spells an MCP tool the way its slash command does', () => {
    expect(toolLabel('mcp__fs__read_file')).toBe('Mcp fs:read_file');
    expect(toolLabel('mcp__fs__a__b')).toBe('Mcp fs:a__b');
    expect(toolLabel('mcp__lonely')).toBe('Mcp lonely');
  });

  it('leaves an empty name alone', () => {
    expect(toolLabel('')).toBe('');
  });
});

describe('toolVerb', () => {
  // The two the issue asked for by name, plus the past-tense summary each one's row becomes.
  it('gives bash and edit the verbs of their committed rows', () => {
    expect(toolVerb('bash')).toBe('Running');
    expect(toolVerb('edit')).toBe('Editing');
  });

  it('covers every tool the loop can dispatch', () => {
    expect(toolVerb('read')).toBe('Reading');
    expect(toolVerb('list')).toBe('Listing');
    expect(toolVerb('grep')).toBe('Matching');
    expect(toolVerb('glob')).toBe('Matching');
    expect(toolVerb('write')).toBe('Writing');
    expect(toolVerb('fetch_url')).toBe('Fetching');
    expect(toolVerb('search')).toBe('Searching');
    expect(toolVerb('ask_user')).toBe('Asking');
    expect(toolVerb('subagent')).toBe('Delegating');
    expect(toolVerb('stop_background_task')).toBe('Stopping');
  });

  it('gives an MCP call the verb its own summary starts with', () => {
    expect(toolVerb('mcp__fs__read_file')).toBe('Calling');
  });

  // A local regex scan and an outbound query, both committing as "Found …": grep's matches, glob's
  // files matching, web search's results. Only the last is a web lookup, so only it says Searching.
  it('separates the file search pair from web search', () => {
    expect(toolVerb('search')).not.toBe(toolVerb('grep'));
    expect(toolVerb('grep')).toBe(toolVerb('glob'));
  });

  // A tool the table has never heard of still gets a row — the alternative is a call that runs
  // silently, which is the whole complaint.
  it('falls back to Working for an unknown tool', () => {
    expect(toolVerb('some_plugin')).toBe('Working');
    expect(toolVerb('')).toBe('Working');
  });
});

describe('toolTimer', () => {
  // A real build or test suite runs for minutes (#408), so while it prints nothing the live row is
  // the only thing saying the command is still going (#585) — and the same chip is what the row it
  // commits as carries, so the swap at commit is a text-only change of verb.
  it('ages a long-running bash call', () => {
    expect(toolTimer('bash', 7_000)).toBe(' · 7s');
    expect(toolTimer('bash', 303_000)).toBe(' · 5m 03s');
    expect(toolTimer('bash', 4_212_000)).toBe(' · 1h 10m 12s');
  });

  // A read of an image is described by the vision model (#1235), which on a full-screen capture can
  // take a minute — the same kind of silent wait, and the same chip, as a long build.
  it('ages a long-running read', () => {
    expect(toolTimer('read', 7_000)).toBe(' · 7s');
    expect(toolTimer('read', 303_000)).toBe(' · 5m 03s');
  });

  // Below the threshold the row stays byte-identical to what it was — live or committed: a number
  // ticking up over every `ls` is a flicker, and the question the timer answers has not been asked
  // yet. The comparison is on the raw ms, so a call at 4.99s is still under.
  it('says nothing until the call has been running a while', () => {
    expect(toolTimer('bash', TIMER_AFTER_S * 1000 - 1)).toBe('');
    expect(toolTimer('bash', 0)).toBe('');
    expect(toolTimer('bash', TIMER_AFTER_S * 1000)).toBe(' · 5s');
    expect(toolTimer('read', TIMER_AFTER_S * 1000 - 1)).toBe('');
  });

  it('times bash and read only', () => {
    expect(toolTimer('edit', 60_000)).toBe('');
    expect(toolTimer('write', 60_000)).toBe('');
    expect(toolTimer('grep', 60_000)).toBe('');
    expect(toolTimer('subagent', 60_000)).toBe('');
    expect(toolTimer('', 60_000)).toBe('');
  });

  // A call that never ran — refused, held, bounced — carries no duration, and must get no chip.
  it('says nothing without a duration', () => {
    expect(toolTimer('bash', undefined)).toBe('');
  });
});

describe('changeLabel', () => {
  it('reads like the edit tool stat for a modified file, naming the kind only otherwise', () => {
    expect(changeLabel({ kind: 'modified', added: 3, removed: 1 })).toBe('(+3 -1)');
    expect(changeLabel({ kind: 'created', added: 12, removed: 0 })).toBe('(new, +12)');
    expect(changeLabel({ kind: 'deleted', added: 0, removed: 40 })).toBe('(deleted, -40)');
    expect(changeLabel({ kind: 'binary', added: 0, removed: 0 })).toBe('(binary)');
    expect(changeLabel({ kind: 'rewritten', added: 3040, removed: 3000 })).toBe(
      '(rewritten, 3000 → 3040 lines)',
    );
  });
});

describe('mcpStartupLine', () => {
  const s = (name: string) => ({ name, command: 'x', args: [] });

  // The common launch: nothing configured, so the pre-session frame stays blank rather than
  // printing a placeholder for work that takes ~100ms.
  it('says nothing when no server is configured', () => {
    expect(mcpStartupLine([])).toBeUndefined();
  });

  it('names the server it is waiting on', () => {
    expect(mcpStartupLine([s('mini')])).toBe('Starting MCP: mini…');
    expect(mcpStartupLine([s('mini'), s('files')])).toBe('Starting MCP: mini, files…');
  });

  // The cap keeps the line a "what am I waiting for" — the full list is /mcp's job — and it is cut
  // from the end so the same launch always prints the same line.
  it('caps the list and counts the rest', () => {
    expect(mcpStartupLine([s('a'), s('b'), s('c')])).toBe('Starting MCP: a, b, c…');
    expect(mcpStartupLine([s('a'), s('b'), s('c'), s('d')])).toBe('Starting MCP: a, b, c +1 more…');
    expect(mcpStartupLine([s('a'), s('b'), s('c'), s('d'), s('e')])).toBe(
      'Starting MCP: a, b, c +2 more…',
    );
  });
});

describe('prefillLabel (#912)', () => {
  const at = (processed: number, elapsedMs: number, cached = 0, total = 28156) =>
    prefillLabel({ total, cached, processed, elapsedMs });

  it('says nothing with no prefill running', () => {
    expect(prefillLabel(undefined)).toBeUndefined();
  });

  it('names a long prefill before its first batch, with no estimate yet', () => {
    expect(at(0, 0)).toBe('Processing context 0%');
  });

  it('estimates from the rate so far', () => {
    expect(at(2048, 2090)).toBe('Processing context 7% · ~27s left');
  });

  it('drops the estimate near the end but never rounds up to done', () => {
    expect(at(28152, 48398)).toBe('Processing context 99%');
    expect(at(28156, 49577)).toBe('Processing context 100%');
  });

  it('measures the uncached work, not the prompt', () => {
    expect(at(40000, 2000, 38000, 44000)).toBe('Processing context 33% · ~4s left');
  });

  it('stays quiet on an append round', () => {
    expect(at(28157, 75, 27640, 28161)).toBeUndefined();
  });

  it('still names a small prefill that is slow', () => {
    expect(at(27740, 5000, 27640, 28161)).toBe('Processing context 19% · ~21s left');
  });

  it('survives a fully cached prompt and a processed count behind the cache', () => {
    expect(at(28156, 0, 28156)).toBeUndefined();
    expect(at(1000, 500, 2000, 8000)).toBe('Processing context 0%');
  });
});

describe('callProgressLabel', () => {
  it('braces the tool name and counts chars', () => {
    expect(callProgressLabel({ name: 'bash', chars: 4200 })).toBe(
      'Writing tool call (bash) · 4.2k chars',
    );
  });

  it('says one char, not one chars', () => {
    expect(callProgressLabel({ name: 'grep', chars: 1 })).toBe('Writing tool call (grep) · 1 char');
    expect(callProgressLabel({ name: 'grep', chars: 0 })).toBe(
      'Writing tool call (grep) · 0 chars',
    );
  });

  it('says nothing with no call in flight', () => {
    expect(callProgressLabel(null)).toBeUndefined();
  });
});

describe('diffStatRuns', () => {
  it('tags the counts of an edit summary', () => {
    expect(diffStatRuns('Edited a.ts at line 3 (+2 -1)')).toEqual([
      { text: 'Edited a.ts at line 3 ' },
      { text: '(' },
      { text: '+2', side: 'added' },
      { text: ' ' },
      { text: '-1', side: 'removed' },
      { text: ')' },
    ]);
  });
  it('reads a stat split by a wrap and the change labels', () => {
    expect(diffStatRuns('Edited a.ts (+2\n    -1)').filter(r => r.side)).toHaveLength(2);
    expect(diffStatRuns(' (new, +12)').filter(r => r.side)).toEqual([
      { text: '+12', side: 'added' },
    ]);
    expect(diffStatRuns(' (deleted, -4)').filter(r => r.side)).toEqual([
      { text: '-4', side: 'removed' },
    ]);
  });
  it('leaves zero counts and other text alone', () => {
    expect(diffStatRuns('Edited a.ts at line 3 (+2 -0)').filter(r => r.side)).toHaveLength(1);
    expect(diffStatRuns('(binary)')).toEqual([{ text: '(binary)' }]);
    expect(diffStatRuns('Ran: x (5 bytes output)')).toEqual([{ text: 'Ran: x (5 bytes output)' }]);
  });
});

// The standing chip while a turn has background tasks running (#1174): on screen from the launch,
// but not while the turn is held for those very tasks, where the busy label already names the wait.
describe('background chips', () => {
  it('names the running count, singular and plural', () => {
    expect(backgroundRunningLabel(1)).toBe('1 background task');
    expect(backgroundRunningLabel(2)).toBe('2 background tasks');
  });

  it('counts the chip from the launch, and stands it down during the hold', () => {
    expect(backgroundChipCount(2, 0)).toBe(2);
    expect(backgroundChipCount(2, 2)).toBe(0);
    expect(backgroundChipCount(0, 0)).toBe(0);
  });

  it('names the wait the busy label shows while the turn is held, and how to end it', () => {
    expect(backgroundWaitLabel(1)).toBe('Waiting for a background task — /bg stops it');
    expect(backgroundWaitLabel(3)).toBe('Waiting for 3 background tasks — /bg stops them');
  });
});

// The busy label while a request waits out a rate limit (#1312): it counts down, so the seconds are
// the ones still left rather than the whole wait.
describe('rateLimitLabel', () => {
  it('names the wait in seconds, rounding up', () => {
    expect(rateLimitLabel(12_000)).toBe('Rate limited, retrying in 12s');
    expect(rateLimitLabel(11_200)).toBe('Rate limited, retrying in 12s');
    expect(rateLimitLabel(400)).toBe('Rate limited, retrying in 1s');
  });
});

// The busy label while a hosted reply is quiet part-way (#1355): a short pause is a wait for the
// API, and a long one says the connection may be gone (#1410).
describe('streamStallLabel', () => {
  it('says nothing while output is arriving', () => {
    expect(streamStallLabel(0, 0)).toBeUndefined();
  });

  it('counts a short silence as a wait for the API', () => {
    expect(streamStallLabel(3_000, 3_000)).toBe('Waiting 3s for the API');
    expect(streamStallLabel(14_000, 14_000)).toBe('Waiting 14s for the API');
  });

  it('stays a wait while bytes still arrive, however long there is no output', () => {
    expect(streamStallLabel(45_000, 2_000)).toBe('Waiting 45s for the API');
    expect(streamStallLabel(45_000, 2_000, true)).toBe('Waiting 45s for the API');
  });

  it('names a lost connection past the long silence, and offline when there is no route', () => {
    expect(streamStallLabel(15_000, 15_000, false)).toBe(
      'Connection may be lost — no data for 15s',
    );
    expect(streamStallLabel(45_000, 45_000)).toBe('Connection may be lost — no data for 45s');
    expect(streamStallLabel(45_000, 45_000, true)).toBe('Offline — no data for 45s');
  });
});

describe('outputUnderRow', () => {
  it('covers tools whose progress is replaced by their row, not search’s notice', () => {
    expect(['bash', 'read', 'fetch_url'].every(outputUnderRow)).toBe(true);
    expect(outputUnderRow('search')).toBe(false);
    expect(outputUnderRow('')).toBe(false);
  });
});

describe('noticeRuns', () => {
  it('returns the text past the lead, with a status broken by a wrap still found', () => {
    const lead = 'Background task 2 finished:';
    expect(noticeRuns(`${lead} npm test (exit\n  1, 5s)`, lead.length)).toEqual([
      { text: ' npm test (' },
      { text: 'exit\n  1', tone: 'warn' },
      { text: ', 5s)' },
    ]);
  });
  it('leaves other notices, and a status quoted in the command, alone', () => {
    for (const text of [
      'Ran something: x (exit 1, 5s)',
      'Background task 1 finished: echo "(exit 1, 5s)" (exit 0, 2s)',
    ]) {
      expect(noticeRuns(text)).toEqual([{ text }]);
    }
  });
});

describe('outcomeRuns', () => {
  const toned = (text: string) => outcomeRuns(text).filter(r => r.tone);

  it('marks a non-zero exit as a warning and a kill as an error', () => {
    expect(outcomeRuns('Ran: npm test (exit 1, 20 bytes output)')).toEqual([
      { text: 'Ran: npm test (' },
      { text: 'exit 1', tone: 'warn' },
      { text: ', 20 bytes output)' },
    ]);
    expect(toned('Ran: x (killed by SIGKILL, 0 bytes output)')).toEqual([
      { text: 'killed by SIGKILL', tone: 'error' },
    ]);
  });
  it('marks the label of a call that did not complete', () => {
    for (const label of ['Edit failed', 'Bash timeout', 'Background task failed']) {
      expect(toned(`${label}: a.ts`)).toEqual([{ text: label, tone: 'error' }]);
    }
  });
  it('marks a call reika refused, but not a program that prints refused', () => {
    for (const [label, rest] of [
      ['Write refused', ': /etc/x is outside the project directory'],
      ['Bash refused', ' (read-only mode): touch a.txt.'],
      ['Call refused', ': docs:find is set to ask before every call'],
    ]) {
      expect(outcomeRuns(label + rest)).toEqual([{ text: label, tone: 'warn' }, { text: rest }]);
    }
    expect(toned('Ran: echo Write refused: x (17 bytes output)')).toEqual([]);
  });
  it('marks a command moved to the background', () => {
    expect(toned('Moved to background: npm test (still running after 1m 00s, task 1)')).toEqual([
      { text: 'Moved to background', tone: 'info' },
    ]);
  });
  it('marks a background task launch, id and all', () => {
    expect(outcomeRuns('Started background task 12: pnpm test (slow suite)')).toEqual([
      { text: 'Started background task 12', tone: 'info' },
      { text: ': pnpm test (slow suite)' },
    ]);
    // A launch refused or unavailable before the task exists is not a launch.
    expect(toned('Background task failed: empty command')).toEqual([
      { text: 'Background task failed', tone: 'error' },
    ]);
    expect(toned('Background task not started: npm test (not available here; use bash)')).toEqual(
      [],
    );
  });
  it('marks a background task stop, and not a stop that found nothing', () => {
    expect(outcomeRuns('Stopped background task 1: npm test — killed, not failed')).toEqual([
      { text: 'Stopped background task 1', tone: 'info' },
      { text: ': npm test — killed, not failed' },
    ]);
    expect(toned('Not stopped: no background task 7 is running.')).toEqual([]);
  });
  it('marks an MCP failure and a tool that threw', () => {
    const mcp = { text: 'mcp docs:find failed', tone: 'error' };
    expect(outcomeRuns('mcp docs:find failed')).toEqual([mcp]);
    expect(outcomeRuns('mcp docs:find failed — no such page')).toEqual([
      mcp,
      { text: ' — no such page' },
    ]);
    expect(toned('Tool error: boom')).toEqual([{ text: 'Tool error', tone: 'error' }]);
    expect(toned('mcp docs:find (20 chars)')).toEqual([]);
  });
  it('reads a status split by a wrap', () => {
    expect(toned('Ran: x (exit\n  1, 20 bytes\n  output)')).toEqual([
      { text: 'exit\n  1', tone: 'warn' },
    ]);
  });
  it('leaves successes, declines and quoted text alone', () => {
    for (const text of [
      'Ran: npm test (20 bytes output)',
      'Ran: echo "(exit 1, 5 bytes output)" (24 bytes output)',
      'Ran: echo "Edit failed: x" (14 bytes output)',
      'Bash declined by user: rm -rf build',
      'Bash aborted: npm test (killed by user)',
      'src/a.ts lines 1-40 of 120',
    ]) {
      expect(outcomeRuns(text)).toEqual([{ text }]);
    }
  });
});
