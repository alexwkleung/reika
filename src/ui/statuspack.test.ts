import { describe, expect, it } from 'vitest';
import {
  type Chip,
  chipWidth,
  FLOATING_GROUP,
  inGroup,
  packChips,
  packStatus,
  ROW_DWELL_MS,
  type StatusPack,
} from './statuspack.js';

const chip = (text: string): Chip => [{ text, color: 'x' }];
const texts = (lines: Chip[][]): string[][] =>
  lines.map(l => l.map(c => c.map(s => s.text).join('')));

describe('packChips', () => {
  it('packs chips first-fit, paying for the separator between them', () => {
    // 'aaaa · bbbb' is 11 columns; a third 4-wide chip needs 18.
    expect(texts(packChips([chip('aaaa'), chip('bbbb'), chip('cccc')], 12))).toEqual([
      ['aaaa', 'bbbb'],
      ['cccc'],
    ]);
    expect(texts(packChips([chip('aaaa'), chip('bbbb'), chip('cccc')], 18))).toEqual([
      ['aaaa', 'bbbb', 'cccc'],
    ]);
  });

  it('never splits a chip — one wider than the line gets a line of its own', () => {
    expect(texts(packChips([chip('ab'), chip('a much longer chip'), chip('cd')], 10))).toEqual([
      ['ab'],
      ['a much longer chip'],
      ['cd'],
    ]);
  });

  it('measures a multi-segment chip as one unit, in columns', () => {
    // 'agent' + ' (hint)' is 12 wide, the token chip 11: together with the separator, 26.
    const multi: Chip = [
      { text: 'agent', color: 'a' },
      { text: ' (hint)', color: 'b' },
    ];
    expect(texts(packChips([multi, chip('123k↑ 4.6k↓')], 26))).toEqual([
      ['agent (hint)', '123k↑ 4.6k↓'],
    ]);
    expect(texts(packChips([multi, chip('123k↑ 4.6k↓')], 25))).toEqual([
      ['agent (hint)'],
      ['123k↑ 4.6k↓'],
    ]);
  });
});

// #948. The bar is re-packed on every render and its volatile chips change width every second, so
// what these pin is that the row count it takes does not follow every one of those changes.
// The bar's chips carry groups (the model and its rate, the gauge and its cache share), and a wrap
// falls between groups, at the split that leaves the rows closest in length.
describe('packChips with groups', () => {
  const g = (group: string, text: string): Chip => inGroup(group, chip(text));
  const bar = [
    g('state', 'agent'),
    g('state', 'auto approve'),
    g('engine', 'qwen3.8-27b-q4'),
    g('engine', '21 tok/s'),
    g('context', 'ctx 45k/57k (79%)'),
    g('context', '89% cached'),
    g('totals', '1.3M↑ 34k↓'),
    g('pr', 'PR #1269'),
  ];

  it('breaks between groups, not where the first row ran out', () => {
    // First-fit at 100 left `1.3M↑ 34k↓ · PR #1269` alone on the second row.
    expect(texts(packChips(bar, 100))).toEqual([
      ['agent', 'auto approve', 'qwen3.8-27b-q4', '21 tok/s'],
      ['ctx 45k/57k (79%)', '89% cached', '1.3M↑ 34k↓', 'PR #1269'],
    ]);
  });

  it('takes no more rows than first-fit', () => {
    for (const width of [40, 60, 80, 100, 120]) {
      const ungrouped = bar.map(c => chip(c[0]!.text));
      expect(packChips(bar, width).length, String(width)).toBe(packChips(ungrouped, width).length);
    }
  });

  it('stays on one row when everything fits', () => {
    expect(packChips(bar, 200)).toHaveLength(1);
  });

  it('puts the key hint on the shortest line with room, not on a line of its own', () => {
    const busy = [...bar, g(FLOATING_GROUP, 'esc to stop')];
    // As the last group it took a third row at 62, with room for it at the end of the first.
    expect(texts(packChips(busy, 62))).toEqual([
      ['agent', 'auto approve', 'qwen3.8-27b-q4', '21 tok/s', 'esc to stop'],
      ['ctx 45k/57k (79%)', '89% cached', '1.3M↑ 34k↓', 'PR #1269'],
    ]);
    // Where no line has room it takes one, as any chip would.
    expect(packChips(busy, 60)).toHaveLength(3);
  });

  // The hint sits out of chip order, so the row hold must not count its breaks past it: the frame
  // after it landed on the first line split the gauge from its cache share (seen in a pty drive).
  it('holds the breaks around a floating hint without moving the other chips', () => {
    const busy = [
      g('state', 'agent'),
      g('state', 'auto approve'),
      g('engine', 'test'),
      g('context', 'ctx 1.2k/57k (2%)'),
      g('context', '67% cached'),
      g('totals', '2.4k↑ 40↓'),
      g(FLOATING_GROUP, 'esc to stop'),
    ];
    const first = packStatus(busy, 68);
    expect(texts(first.lines)).toEqual([
      ['agent', 'auto approve', 'test', 'esc to stop'],
      ['ctx 1.2k/57k (2%)', '67% cached', '2.4k↑ 40↓'],
    ]);
    expect(texts(packStatus(busy, 68, first).lines)).toEqual(texts(first.lines));
  });

  it('falls back to first-fit when a group is wider than the pane', () => {
    const wide = [g('a', 'aaaa'), g('a', 'bbbb'), g('b', 'cc')];
    expect(texts(packChips(wide, 9))).toEqual([['aaaa'], ['bbbb', 'cc']]);
  });
});

describe('packStatus', () => {
  // A bar of a real shape and a real size: 'agent (shift+tab to cycle)' is 27 columns, 'auto
  // approve' 12, the model 28, the keys hint 15.
  const bar = (timer: string, cached = '82% cached (9.0k)'): Chip[] => [
    [
      { text: 'agent', color: 'a' },
      { text: ' (shift+tab to cycle)', color: 'b' },
    ],
    chip('auto approve'),
    chip('qwen3-coder-30b-a3b-instruct'),
    chip(`streaming · ${timer}`),
    chip('123k↑ 4.6k↓'),
    chip('ctx 11k/24k (70% of 16k)'),
    chip(cached),
    chip('ctrl-c to abort'),
  ];
  // At 46 columns a round's timer takes five lines on the way up and four once it resets.
  const WIDTH = 46;

  it('lays the bar out exactly like a fresh fit when it has nothing held', () => {
    const chips = bar('1m 09s');
    const pack = packStatus(chips, WIDTH);
    expect(texts(pack.lines)).toEqual(texts(packChips(chips, WIDTH)));
    expect(pack.rows).toBe(pack.lines.length);
  });

  it('keeps the row a round had instead of handing it back when its timer resets', () => {
    const long = packStatus(bar('1m 09s'), WIDTH);
    // A fresh fit folds the reset bar onto four lines; the held one keeps the five it drew.
    expect(packChips(bar('0s'), WIDTH)).toHaveLength(long.lines.length - 1);
    const reset = packStatus(bar('0s'), WIDTH, long);
    expect(reset.lines).toHaveLength(long.lines.length);
    expect(reset.rows).toBe(long.rows);
  });

  it('takes a row the moment the bar needs one', () => {
    const reset = packStatus(bar('0s'), WIDTH);
    const grown = packStatus(bar('1m 09s'), WIDTH, reset);
    expect(grown.lines).toHaveLength(packChips(bar('1m 09s'), WIDTH).length);
  });

  it('gives a held line up as soon as the bar outgrows it', () => {
    // The held shape has `ctx … (70% of 16k)` and the cache chip as its fourth line, exactly 46
    // columns of it: a longer cache count no longer fits there, so the breaks are re-fitted.
    const long = packStatus(bar('1m 09s'), WIDTH);
    const grown = bar('1m 09s', '82% cached (123.4k)');
    expect(texts(packStatus(grown, WIDTH, long).lines)).toEqual(texts(packChips(grown, WIDTH)));
  });

  it('holds no breaks across a different set of chips, only the row count', () => {
    const before = packStatus(bar('1m 09s'), WIDTH, null, 0);
    const fewer = bar('1m 09s').slice(0, -1);
    const after = packStatus(fewer, WIDTH, before, 1000);
    expect(packChips(fewer, WIDTH).length).toBe(before.rows - 1);
    expect(after.rows).toBe(before.rows);
    // Past the dwell there is nothing left of the old bar at all.
    const late = packStatus(fewer, WIDTH, before, ROW_DWELL_MS);
    expect(texts(late.lines)).toEqual(texts(packChips(fewer, WIDTH)));
  });

  it('never holds more than one row past a fresh fit', () => {
    // A shape latched from a pane three times this wide: every chip on a line of its own.
    const chips = bar('1m 09s');
    const stale = {
      lines: chips.map(c => [c]),
      rows: chips.length,
      neededAt: 0,
    };
    const pack = packStatus(chips, WIDTH, stale);
    expect(pack.lines).toHaveLength(packChips(chips, WIDTH).length);
    expect(pack.rows).toBe(pack.lines.length);
  });

  it('is a fixed point: packing its own output again draws the same bar', () => {
    // A frame can be rendered twice (a StrictMode pass, a re-render mid-tick), and the second pass
    // must not move the bar its first pass drew.
    for (const timer of ['0s', '1m 09s']) {
      const once = packStatus(bar(timer), WIDTH);
      const twice = packStatus(bar(timer), WIDTH, once);
      expect(texts(twice.lines)).toEqual(texts(once.lines));
      expect(twice.rows).toBe(once.rows);
    }
  });

  it('stops the bar gaining and losing its last row every round', () => {
    // Two rounds of a minute each, a tick a second: the timer climbs `0s` → `1m 09s` and resets. A
    // fresh fit loses its last row at each reset and gains it back on the way up again.
    const round = Array.from({ length: 70 }, (_, t) =>
      t < 10 ? `${t}s` : `1m ${String(t - 10).padStart(2, '0')}s`,
    );
    const timers = [...round, ...round];
    const flips = (counts: number[]): number =>
      counts.filter((n, i) => i > 0 && n !== counts[i - 1]).length;
    const fresh = flips(timers.map(t => packChips(bar(t), WIDTH).length));
    let pack = packStatus(bar(timers[0]!), WIDTH);
    const held = [pack.lines.length];
    for (const timer of timers.slice(1)) {
      pack = packStatus(bar(timer), WIDTH, pack);
      held.push(pack.lines.length);
    }
    // The fresh fit gains and loses that row at every round boundary; the held one takes it once,
    // on the tick the timer genuinely outgrew its line, and never gives it back.
    expect(fresh).toBe(3);
    expect(held.every((n, i) => i === 0 || n >= held[i - 1]!)).toBe(true);
    expect(flips(held)).toBe(1);
  });
});

describe('packStatus chip hops', () => {
  const bar = (first: string): Chip[] => [
    chip(first),
    chip('bbbb'),
    chip('cccc'),
    chip('dddddddd'),
  ];

  it('leaves a chip on its line when the line above makes room but no row is saved', () => {
    const before = packStatus(bar('aaaa'), 16, null, 0);
    expect(texts(before.lines)).toEqual([
      ['aaaa', 'bbbb'],
      ['cccc', 'dddddddd'],
    ]);
    // A fresh fit pulls `cccc` up, and pushes it back down when the first chip grows again.
    expect(texts(packChips(bar('aa'), 16))).toEqual([['aa', 'bbbb', 'cccc'], ['dddddddd']]);
    const after = packStatus(bar('aa'), 16, before, 1000);
    expect(texts(after.lines)).toEqual([
      ['aa', 'bbbb'],
      ['cccc', 'dddddddd'],
    ]);
  });

  it('moves only the overflow when a line is outgrown, if that costs no row', () => {
    const before = packStatus(bar('aa'), 16, null, 0);
    const after = packStatus(bar('aaaa'), 16, before, 1000);
    expect(after.rows).toBe(2);
    expect(texts(after.lines)).toEqual([
      ['aaaa', 'bbbb'],
      ['cccc', 'dddddddd'],
    ]);
  });
});

describe('packStatus outgrown line', () => {
  it('fits what follows an outgrown line fresh, not behind the old break', () => {
    // At 82 columns `thinking · 9s` just fits on the first line; at 10s it is pushed down, and the
    // old break before the token chip left it alone on a line for the rest of the turn.
    const bar = (status: string): Chip[] => [
      chip('agent (shift+tab to cycle)'),
      chip('auto approve'),
      chip('qwen4-35b-a3b'),
      chip('turn 0'),
      chip(status),
      chip('~6.1k↑ ~0↓'),
      chip('ctx 6.1k/65k (11% of 57k)'),
      chip('PR #1169'),
      chip('ctrl-c to abort'),
    ];
    const before = packStatus(bar('thinking · 9s'), 82, null, 0);
    expect(texts(before.lines)).toEqual([
      ['agent (shift+tab to cycle)', 'auto approve', 'qwen4-35b-a3b', 'turn 0', 'thinking · 9s'],
      ['~6.1k↑ ~0↓', 'ctx 6.1k/65k (11% of 57k)', 'PR #1169', 'ctrl-c to abort'],
    ]);
    const after = packStatus(bar('thinking · 10s'), 82, before, 1000);
    expect(texts(after.lines)).toEqual([
      ['agent (shift+tab to cycle)', 'auto approve', 'qwen4-35b-a3b', 'turn 0'],
      ['thinking · 10s', '~6.1k↑ ~0↓', 'ctx 6.1k/65k (11% of 57k)', 'PR #1169'],
      ['ctrl-c to abort'],
    ]);
    // And it stays put as the timer keeps ticking.
    const later = packStatus(bar('thinking · 28s'), 82, after, 18_000);
    expect(later.lines.map(l => l.length)).toEqual(after.lines.map(l => l.length));
  });
});

describe('packStatus row dwell', () => {
  // Three 4-wide chips fill a 12-column pane's two rows; the optional one is what buys the second.
  const withChip = [chip('aaaa'), chip('bbbb'), chip('cccc')];
  const without = [chip('aaaa'), chip('bbbb')];

  it('keeps the row of a chip that went away, where the old breaks cannot be drawn', () => {
    const before = packStatus(withChip, 12, null, 0);
    expect(before.rows).toBe(2);
    const after = packStatus(without, 12, before, 1000);
    expect(packChips(without, 12)).toHaveLength(1);
    expect(texts(after.lines)).toEqual([['aaaa'], ['bbbb']]);
    expect(after.rows).toBe(2);
  });

  it('never moves for a chip that toggles faster than the dwell', () => {
    let pack = packStatus(withChip, 12, null, 0);
    const rows: number[] = [];
    for (let t = 1; t <= 60; t++) {
      pack = packStatus(t % 6 < 3 ? without : withChip, 12, pack, t * 1000);
      rows.push(pack.rows);
    }
    expect(new Set(rows)).toEqual(new Set([2]));
  });

  it('gives the row up once it has gone unneeded for the dwell', () => {
    let pack = packStatus(withChip, 12, null, 0);
    pack = packStatus(without, 12, pack, ROW_DWELL_MS - 1);
    expect(pack.rows).toBe(2);
    pack = packStatus(without, 12, pack, ROW_DWELL_MS);
    expect(pack.rows).toBe(1);
  });

  it('holds one row at most: a bar two rows short is fitted fresh', () => {
    const tall = packStatus(
      [chip('aaaa'), chip('bbbb'), chip('cccc'), chip('dddd'), chip('eeee')],
      12,
      null,
      0,
    );
    expect(tall.rows).toBe(3);
    expect(packStatus(without, 12, tall, 1000).rows).toBe(1);
  });

  it('fits fresh when there is no second chip to break at', () => {
    const before = packStatus(withChip, 12, null, 0);
    expect(packStatus([chip('aaaa')], 12, before, 1000).rows).toBe(1);
  });

  it('keeps a dwelt row on the tick after it is spread, when the chips do not change', () => {
    // A chip count change under a bar that is holding a row loses the frame before's breaks, so
    // the row is held by spreading THIS frame's fit. On the next tick the same chips are packed
    // again, and the re-measured breaks came out at exactly the fresh fit: the "costs no row"
    // path took that as permission to hand the dwelt row back, so the bar drew three rows for one
    // second and two again at the end of every round that lost a chip.
    const g = (group: string, text: string): Chip => inGroup(group, chip(text));
    const before = [
      g('state', 'auto approve'),
      g('state', '1 background task'),
      g('engine', 'qwen3.8-27b-q4'),
      g('context', '15% context (8.4k/57k)'),
      g('totals', '8.4k↑ 2.0k↓'),
      g('pr', 'PR #1269'),
      g(FLOATING_GROUP, 'esc to stop'),
    ];
    // The task finished and a round reported: the count changed, so no break can be held.
    const after = [
      g('state', 'auto approve'),
      g('engine', 'qwen3.8-27b-q4'),
      g('engine', '21 tok/s'),
      g('context', '82% cached'),
      g('pr', 'PR #1269'),
      g(FLOATING_GROUP, 'esc to stop'),
    ];
    let pack = packStatus(before, 52, null, 0);
    expect(pack.rows).toBe(3);
    pack = packStatus(after, 52, pack, 1000);
    expect(pack.rows).toBe(3);
    expect(pack.dwelling).toBe(true);
    // The same chips a second later: the held row stays, and the bar does not move.
    const same = packStatus(after, 52, pack, 2000);
    expect(same.rows).toBe(3);
    expect(texts(same.lines)).toEqual(texts(pack.lines));
    // And the row is still given up once the dwell is over.
    expect(packStatus(after, 52, same, ROW_DWELL_MS).rows).toBe(2);
  });
});

// #1316. The key hint is a floating chip, placed on whichever line has room — but the shortest line
// is not a stable address: with no rate chip on the bar the two lines are a column or two apart, so
// the hint moved between the first and the second line as the numbers beside it changed, for the
// whole wait of a turn. It holds the line it is on until that line has no room for it.
describe('packStatus key hint hold', () => {
  const g = (group: string, text: string): Chip => inGroup(group, chip(text));
  const hint = g(FLOATING_GROUP, 'esc to stop');
  const lineOf = (pack: StatusPack): number =>
    pack.lines.findIndex(line => line.some(c => c.group === FLOATING_GROUP));

  it('keeps the hint on its line as the numbers beside it change, with no rate chip', () => {
    const bar = (totals: string): Chip[] => [
      g('state', 'agent'),
      g('state', 'auto approve'),
      g('engine', 'qwen3.8-27b-q4'),
      g('context', 'ctx 1.2k/57k (2%)'),
      g('context', '67% cached'),
      g('totals', totals),
      hint,
    ];
    let pack = packStatus(bar('2.4k↑ 40↓'), 82, null, 0);
    expect(texts(pack.lines)).toEqual([
      ['agent', 'auto approve', 'qwen3.8-27b-q4'],
      ['ctx 1.2k/57k (2%)', '67% cached', '2.4k↑ 40↓', 'esc to stop'],
    ]);
    // A second line shorter than the first is what the fit used to place the hint on — the totals
    // shrink to `24↑ 4↓` here and give it that: before #1316 the hint moved up to the first line on
    // that round and back down on the next.
    const lines: number[] = [lineOf(pack)];
    for (const [i, totals] of ['24↑ 4↓', '2.4k↑ 40↓', '12.4k↑ 400↓', '24↑ 4↓'].entries()) {
      pack = packStatus(bar(totals), 82, pack, 1000 * (i + 1));
      lines.push(lineOf(pack));
    }
    expect(new Set(lines)).toEqual(new Set([1]));
  });

  it('holds the hint across a chip that comes and goes under it', () => {
    const bar = (cached: boolean): Chip[] => [
      g('state', 'agent'),
      g('state', 'auto approve'),
      g('engine', 'qwen3.8-27b-q4'),
      g('context', 'ctx 1.2k/57k (2%)'),
      ...(cached ? [g('context', '67% cached')] : []),
      g('totals', '2.4k↑ 40↓'),
      hint,
    ];
    let pack = packStatus(bar(true), 62, null, 0);
    expect(texts(pack.lines)[0]).toEqual([
      'agent',
      'auto approve',
      'qwen3.8-27b-q4',
      'esc to stop',
    ]);
    const lines: number[] = [lineOf(pack)];
    for (let t = 1; t <= 6; t++) {
      pack = packStatus(bar(t % 3 !== 0), 62, pack, t * 1000);
      lines.push(lineOf(pack));
    }
    // Without the cache chip the second line is the shorter one; the hint does not follow it there.
    expect(new Set(lines)).toEqual(new Set([0]));
  });

  it('keeps the hint on a line of its own when a hold rebuilds the breaks', () => {
    // A held row is spread by breaking the tail, which leaves the hint alone on the last line. A
    // tick later the chip list has changed under those breaks, so the shape is re-measured from
    // this frame's fit — where the hint has room beside other chips. With the hint's index past
    // the last line read as "no line before", the reseat found it a line, and the bar gave the
    // row back and hopped the hint up to the first line a second after spreading it.
    const before = [
      g('state', 'grind'),
      g('state', 'auto approve'),
      g('state', '1 background task'),
      g('engine', 'qwen3-coder-30b-a3b-instruct'),
      g('engine', '8.4 tok/s'),
      g('context', '2% context (12k/57k)'),
      g('context', '89% cached'),
      g('totals', '12k↑ 123k↓'),
      g('pr', 'PR #1269 draft'),
      hint,
    ];
    const prev: StatusPack = {
      lines: [
        [before[0]!, before[1]!, before[2]!],
        [before[3]!, before[4]!, hint],
        [before[5]!, before[6]!, before[7]!, before[8]!],
      ],
      rows: 3,
      neededAt: 6000,
    };
    // A round's chips: the fit folds onto two rows, so the tail is spread to hold the third.
    const after = [
      g('state', 'vibe'),
      g('state', 'auto approve'),
      g('engine', 'test-model'),
      g('engine', '120 tok/s'),
      g('engine', 'streaming · 59s'),
      hint,
    ];
    const spread = packStatus(after, 63, prev, 7000);
    expect(texts(spread.lines)).toEqual([
      ['vibe', 'auto approve'],
      ['test-model', '120 tok/s', 'streaming · 59s'],
      ['esc to stop'],
    ]);
    expect(spread.rows).toBe(3);
    // The same chips again, and on the next tick: the shape holds, the hint stays on its own line.
    const same = packStatus(after, 63, spread, 7000);
    expect(texts(same.lines)).toEqual(texts(spread.lines));
    expect(same.rows).toBe(3);
    const next = packStatus(after, 63, same, 8000);
    expect(texts(next.lines)).toEqual(texts(spread.lines));
    expect(next.rows).toBe(3);
  });

  it('moves the hint off its line when the rate chip takes the room, and keeps it there', () => {
    const bar = (rate: boolean): Chip[] => [
      g('state', 'agent'),
      g('state', 'auto approve'),
      g('engine', 'qwen3.8-27b-q4'),
      ...(rate ? [g('engine', '21 tok/s')] : []),
      g('context', 'ctx 2.4k/57k (4%)'),
      g('context', '67% cached'),
      g('totals', '2.4k↑ 40↓'),
      hint,
    ];
    const before = packStatus(bar(false), 56, null, 0);
    expect(texts(before.lines)).toEqual([
      ['agent', 'auto approve', 'qwen3.8-27b-q4', 'esc to stop'],
      ['ctx 2.4k/57k (4%)', '67% cached', '2.4k↑ 40↓'],
    ]);
    const withRate = packStatus(bar(true), 56, before, 1000);
    expect(texts(withRate.lines)).toEqual([
      ['agent', 'auto approve', 'qwen3.8-27b-q4', '21 tok/s'],
      ['ctx 2.4k/57k (4%)', '67% cached', '2.4k↑ 40↓', 'esc to stop'],
    ]);
    // The rate chip goes away again: the first line is the shorter one now, and the hint stays put.
    const after = packStatus(bar(false), 56, withRate, 2000);
    expect(lineOf(after)).toBe(1);
  });
});

describe('chipWidth', () => {
  it('measures columns, not code units', () => {
    expect(chipWidth([{ text: '↑↓', color: '' }])).toBe(2);
    expect(chipWidth([{ text: '·', color: '' }])).toBe(1);
  });
});
