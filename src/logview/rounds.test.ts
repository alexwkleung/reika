import { describe, expect, it } from 'vitest';
import { createLogReader } from './rounds.js';

const read = (...lines: string[]): string[] => {
  const reader = createLogReader();
  return lines
    .flatMap(l => reader.read(l.startsWith('raw:') ? l.slice(4) : `[reika:debug] ${l}`))
    .map(
      r =>
        `${r.nested ? '>' : ''}${r.level}${r.round === undefined ? '' : ` r${r.round}`} ${r.text}`,
    );
};

const start = (round: number, mode = 'agent'): string =>
  `round=${round} mode=${mode} histLen=1 forceWrite=false estimate=4679 calib=1.000 adjusted=4679 threshold=19757 willCompact=false`;
const reply = (round: number, over = ''): string =>
  `round=${round} sentEstimate=8281 usage.promptTokens=9288 completion=46 finishReason=tool_calls decode=38tok/s smoothed=36tok/s src=engine reserve=2048 reserveSrc=default ${over || 'cached=8636 prompt_n=652 reprocessEst=752 prompt_ms=2046 cache_n=8636'} t=93s`;
const cache = (round: number, cause: string, cost: string): string =>
  `prefix-cache round=${round} cause=${cause} stable=100/500c (20%) msgs=2/8 ${cost}`;
const GOOD = 'cache 92% reused · 2s prefill · context 9.3k of 20k · wrote 46 at 38 tok/s';

describe('createLogReader', () => {
  it('reads a healthy round as one checked line under its turn', () => {
    expect(
      read(
        'endpoint profile=local model=lfm2.5 host=127.0.0.1',
        start(0),
        cache(0, 'append-only', 'reprocess=752tok est=2.2s rate=339tok/s'),
        reply(0),
      ),
    ).toEqual([
      'info model lfm2.5 on 127.0.0.1',
      'turn turn 1 · agent mode · lfm2.5',
      `good r0 ${GOOD}`,
    ]);
  });

  it('says why the cache was lost and what it costs, and drops the check mark', () => {
    expect(
      read(
        start(8),
        'round=8 prefix-stable batch-age marked=10 bulk=3 crumbs=7 args=0 kept=1 short=0',
        cache(8, 'mid-history', 'reprocess=10400tok est=245s rate=42tok/s'),
        reply(8),
      ),
    ).toEqual([
      'info r8 context nearly full: trimmed 10 old results',
      'warn r8 cache lost (old results were trimmed): re-reading 10k tokens, about 4m 05s',
      `info r8 ${GOOD}`,
    ]);
  });

  it('stays quiet about a changed prefix that costs little', () => {
    expect(read(cache(3, 'mid-history', 'reprocess=900tok est=2.0s rate=450tok/s'))).toEqual([]);
  });

  it('does not blame a later round on an earlier trim', () => {
    const rows = read(
      'round=8 compaction removed=40 recap=900c',
      cache(8, 'mid-history', 'reprocess=12000tok est=? rate=?'),
      cache(9, 'mid-history', 'reprocess=12000tok est=? rate=?'),
    );
    expect(rows).toEqual([
      'warn r8 compacted: 40 older messages folded into a recap',
      'warn r8 cache lost (the history was compacted): re-reading 12k tokens',
      'warn r9 cache lost (earlier messages changed): re-reading 12k tokens',
    ]);
  });

  describe('a server that re-read more than the request changed', () => {
    const lost = 'cached=0 prompt_n=43530 reprocessEst=3034 prompt_ms=289000 cache_n=0';
    const partly = 'cached=4432 prompt_n=12981 reprocessEst=5912 prompt_ms=76879 cache_n=4432';

    it('is named, with how much of its cache was left', () => {
      const append = (r: number): string => cache(r, 'append-only', 'reprocess=3034tok est=9s');
      expect(read(append(4), reply(4, lost), append(5), reply(5, partly))).toEqual([
        'warn r4 server re-read 44k tokens, expected about 3.0k: it had lost its cache',
        expect.stringMatching(/^info r4 cache 0% reused · 4m 49s prefill/),
        'warn r5 server re-read 13k tokens, expected about 5.9k: it had lost part of its cache',
        expect.stringMatching(/^info r5 /),
      ]);
    });

    it('is not blamed when Reika had changed the prompt itself', () => {
      const rows = read(cache(4, 'mid-history', 'reprocess=3034tok est=9.0s'), reply(4, lost));
      expect(rows[1]).toContain('it could not reuse the part before the change');
    });
  });

  it('makes no cache claim for a server that reports none', () => {
    const line = reply(2, 'cached=?').replace(
      'usage.promptTokens=9288',
      'usage.promptTokens=MISSING',
    );
    expect(read(start(2), line)).toEqual(['good r2 context ~8.3k of 20k · wrote 46 at 38 tok/s']);
  });

  it('follows a loop from the first warning to reading being allowed again', () => {
    const loop = (round: number, withdrawn: boolean): string =>
      `round=${round} loop-active reads=1 reasoning=false loopActiveRounds=1 withdrawn=${withdrawn} held=false editRecovery=false`;
    expect(
      read(
        loop(4, false),
        start(4),
        loop(5, true),
        start(5),
        reply(5),
        'round=5 refused bash (bash-grep) (inspection withdrawn)',
        loop(6, true),
        start(6),
        reply(6),
        start(7),
        reply(7),
      ),
    ).toEqual([
      'warn r4 repeating the same reads: told to stop',
      'bad r5 still going in circles: reading is paused for now',
      `info r5 ${GOOD}`,
      'warn r5 refused a shell read: reading is paused',
      `info r6 ${GOOD}`,
      'info r7 reading is allowed again',
      `good r7 ${GOOD}`,
    ]);
  });

  it('nests a subagent and gives the parent its state back', () => {
    const paused =
      'round=3 loop-active reads=1 reasoning=false loopActiveRounds=2 withdrawn=true held=false editRecovery=false';
    expect(
      read(
        start(0),
        paused,
        start(3),
        'subagent start',
        start(0),
        reply(0),
        'subagent end',
        paused,
        reply(3),
        start(0),
      ),
    ).toEqual([
      'turn turn 1 · agent mode',
      'bad r3 still going in circles: reading is paused for now',
      '>turn subagent · agent mode',
      `>good r0 ${GOOD}`,
      `info r3 ${GOOD}`,
      'turn turn 2 · agent mode',
    ]);
  });

  it('keeps only problems from subagents running side by side', () => {
    expect(
      read(
        'subagent start',
        'subagent start',
        start(0),
        reply(0),
        'round=1 empty-reply retry=true',
      ),
    ).toEqual(['>warn r1 empty reply: asked it to continue']);
  });

  it('shows each call, reads through the shell included', () => {
    expect(
      read(
        'tool-call round=2 bash Ran: ls -la (2566 bytes output)',
        'read-trace round=3 class=unique repeats=1 Read src/a.ts lines 1-9 of 9',
        'read-trace round=4 class=dup-live repeats=2 prevAged=? via=bash src/a.ts',
      ),
    ).toEqual([
      'call r2 Ran: ls -la (2566 bytes output)',
      'call r3 Read src/a.ts lines 1-9 of 9',
      'call r4 Read src/a.ts (shell)',
    ]);
  });

  it('names a cut, a failed request and a stop', () => {
    expect(
      read(
        'verbatim-abort round=1 reason=ratio ratio=0.61 threshold=0.35 ceil=32000 chars=9000',
        'verbatim-abort round=2 reason=length ratio=0.02 threshold=0.25 ceil=32000 chars=32010',
        'continuation round=2 cut=ceil continue=true ratio=0.020',
        'unclassified pre-chunk failure, no degrade left (fetch failed)',
        'round=9 agent-loop-stop loopActiveRounds=3 edited=false',
      ),
    ).toEqual([
      'bad r1 thinking cut: it was repeating itself',
      'warn r2 thinking cut: too long (32k chars)',
      'info r2 picked up from where it was cut',
      'bad request failed: fetch failed',
      'bad r9 turn stopped: stuck in a loop',
    ]);
  });

  it('skips lines it does not know, unscored numbers and continuation lines', () => {
    expect(
      read(
        'something-new round=3 x=1',
        'round=3 something-else y=2',
        'entropy round=3 src=text H=4.75 (norm 0.84) klPrev=0.35 klBase=0.35 tokens=291',
        'raw:  second line of a heredoc round=3 mode=agent',
        'raw:stream-frame gap=33 cost=2 lag=0 chars=4',
        'raw:',
      ),
    ).toEqual([]);
  });
});
