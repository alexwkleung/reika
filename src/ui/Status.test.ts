import { describe, expect, it } from 'vitest';
import stringWidth from 'string-width';
import {
  formatContext,
  formatCache,
  prChip,
  statusChips,
  type Chip,
  type StatusProps,
} from './Status.js';
import { FLOATING_GROUP, packChips, packStatus, type StatusPack } from './statuspack.js';
import { theme } from './theme.js';
import { contextFill, formatShrink, kFormat } from '../display/format.js';

describe('kFormat', () => {
  it('shows raw numbers below 1k', () => {
    expect(kFormat(0)).toBe('0');
    expect(kFormat(42)).toBe('42');
    expect(kFormat(999)).toBe('999');
  });

  it('shows one decimal in k for 1k–9.9k', () => {
    expect(kFormat(1000)).toBe('1.0k');
    expect(kFormat(1234)).toBe('1.2k');
    expect(kFormat(9876)).toBe('9.9k');
  });

  it('rounds to whole k for 10k–999k', () => {
    expect(kFormat(10_000)).toBe('10k');
    expect(kFormat(12_345)).toBe('12k');
    expect(kFormat(125_500)).toBe('126k');
    expect(kFormat(999_000)).toBe('999k');
  });

  it('shows one decimal in M for 1M–9.9M', () => {
    expect(kFormat(1_000_000)).toBe('1.0M');
    expect(kFormat(1_250_900)).toBe('1.3M');
    expect(kFormat(9_876_543)).toBe('9.9M');
  });

  it('rounds to whole M for 10M–999M', () => {
    expect(kFormat(10_000_000)).toBe('10M');
    expect(kFormat(12_345_678)).toBe('12M');
    expect(kFormat(999_000_000)).toBe('999M');
  });

  it('shows one decimal in B for 1B–9.9B', () => {
    expect(kFormat(1_000_000_000)).toBe('1.0B');
    expect(kFormat(2_500_000_000)).toBe('2.5B');
    expect(kFormat(9_876_543_210)).toBe('9.9B');
  });

  it('rounds to whole B for 10B+', () => {
    expect(kFormat(10_000_000_000)).toBe('10B');
    expect(kFormat(123_456_789_012)).toBe('123B');
  });

  it('does not produce the old broken 1250.9k format', () => {
    // Regression test: previously kFormat(1_250_900) returned "1250.9k"
    expect(kFormat(1_250_900)).not.toContain('1250');
    expect(kFormat(1_250_900)).toMatch(/M$/);
  });

  it('does not produce the 1000M cliff at the M→B boundary', () => {
    // Without B handling, kFormat(1_000_000_000) would have produced "1000M"
    expect(kFormat(1_000_000_000)).not.toContain('1000M');
    expect(kFormat(1_000_000_000)).toMatch(/B$/);
  });
});

describe('contextFill', () => {
  it('returns the used fraction when both operands are known', () => {
    expect(contextFill(32_000, 128_000)).toBeCloseTo(0.25);
  });

  it('returns null when either operand is missing or zero', () => {
    expect(contextFill(undefined, 128_000)).toBeNull();
    expect(contextFill(0, 128_000)).toBeNull();
    expect(contextFill(32_000, undefined)).toBeNull();
  });
});

describe('formatContext', () => {
  it('shows tokens, window, and percent when the window is known', () => {
    expect(formatContext(45_000, 128_000)).toBe('35% context (45k/128k)');
  });

  it('measures against the usable ceiling when it is known, with one denominator', () => {
    // 24k window, 6144 reserve: compactThreshold ≈ 16,070. A prompt at that size is at the shed
    // trigger — 100% — even though it fills only 67% of the raw window.
    expect(formatContext(16_070, 24_000, 16_070)).toBe('100% context (16k/16k)');
    // Just after a shed (the 0.7 low watermark) reads 70%, not 47%.
    expect(formatContext(11_249, 24_000, 16_070)).toBe('70% context (11k/16k)');
  });

  it('can exceed 100% — the request that trips the shed measured above the ceiling', () => {
    expect(formatContext(17_000, 24_000, 16_070)).toBe('106% context (17k/16k)');
  });

  it('shows only the size when the window is unknown', () => {
    expect(formatContext(45_000)).toBe('45k context');
  });

  it('renders nothing before any context exists', () => {
    expect(formatContext(undefined)).toBe('');
    expect(formatContext(0, 128_000)).toBe('');
  });
});

describe('formatShrink', () => {
  it('pluralizes each count and omits zeros', () => {
    expect(formatShrink(3, 1)).toBe('3 sheds · 1 fold');
    expect(formatShrink(1, 2)).toBe('1 shed · 2 folds');
    expect(formatShrink(5, 0)).toBe('5 sheds');
    expect(formatShrink(0, 1)).toBe('1 fold');
    expect(formatShrink(0, 0)).toBe('');
  });
});

describe('prChip', () => {
  const URL = 'https://github.com/o/r/pull/99';
  const text = (chip: Chip) => chip.map(s => s.text).join('');

  it('shows the PR the branch is attached to', () => {
    expect(text(prChip({ number: 99 })!)).toBe('PR #99');
  });

  // The label is a plain chip segment and the number is the link: an OSC 8 opener around it, the
  // link hue, and the underline that says it clicks. `links` is the terminal's answer.
  it('links the number, never the label, where the terminal takes hyperlinks', () => {
    expect(prChip({ number: 99, url: URL }, true)).toEqual([
      { text: 'PR ', color: theme.secondary },
      { text: `\u001b]8;;${URL}\u0007#99\u001b]8;;\u0007`, color: theme.link, underline: true },
    ]);
  });

  // An underline runs the width of the segment it is on, so the space separating the label from
  // the number has to live on the label: inside the underlined run it draws a column of underline
  // past the `#`, and opens a clickable gap ahead of it.
  it('keeps the separating space out of the underlined run', () => {
    const [label, number] = prChip({ number: 99, url: URL }, true)!;
    expect(label).toEqual({ text: 'PR ', color: theme.secondary });
    expect(number.text).toBe(`\u001b]8;;${URL}\u0007#99\u001b]8;;\u0007`);
  });

  // No click to deliver: the hue stays (it is what marks the badge as the PR's), the underline
  // does not — the same rule markdown.ts's renderLink follows.
  it('drops the underline and the escape where the terminal has no hyperlinks', () => {
    expect(prChip({ number: 99, url: URL }, false)).toEqual([
      { text: 'PR ', color: theme.secondary },
      { text: '#99', color: theme.link },
    ]);
  });

  it('keeps the number plain when there is no URL to open', () => {
    expect(prChip({ number: 99 }, true)).toEqual([
      { text: 'PR ', color: theme.secondary },
      { text: '#99', color: theme.secondary },
    ]);
  });

  // The escapes are control codes, not columns: a linked number must not be laid out as a URL.
  it('measures the linked number as its visible width', () => {
    const chip = prChip({ number: 99, url: URL }, true)!;
    expect(chip.reduce((n, s) => n + stringWidth(s.text), 0)).toBe(6);
  });

  it('labels a draft and a merged PR, with merged in its own color', () => {
    expect(prChip({ number: 99, state: 'draft' }, false)).toEqual([
      { text: 'PR ', color: theme.secondary },
      { text: '#99', color: theme.secondary },
      { text: ' draft', color: theme.secondary },
    ]);
    expect(prChip({ number: 99, state: 'merged' }, false)!.at(-1)).toEqual({
      text: ' merged',
      color: theme.prMerged,
    });
  });

  it('keeps the state word out of the link', () => {
    const chip = prChip({ number: 99, url: URL, state: 'merged' }, true)!;
    expect(chip[1].underline).toBe(true);
    expect(chip[1].text).not.toContain('merged');
    expect(chip[2]).toEqual({ text: ' merged', color: theme.prMerged });
  });

  it('renders nothing when the branch has no PR', () => {
    expect(prChip(null)).toBeNull();
    expect(prChip(undefined)).toBeNull();
    expect(prChip({ number: 0 })).toBeNull();
  });
});

describe('formatCache', () => {
  it('shows the cached share of the last prompt, without the count the context chip gives', () => {
    expect(formatCache(40_000, 50_000)).toBe('80% cached');
  });

  it('reads 0% on a cold call', () => {
    expect(formatCache(0, 50_000)).toBe('0% cached');
  });

  it('tells a small hit that rounds to 0% from a cold call', () => {
    expect(formatCache(200, 50_000)).toBe('<1% cached');
  });

  it('renders nothing when the provider does not report cache hits', () => {
    expect(formatCache(undefined, 50_000)).toBe('');
  });

  it('renders nothing when there is no prompt to compare against', () => {
    expect(formatCache(40_000, 0)).toBe('');
  });
});

// The rows the bar takes: App reserves them out of the live region's budget, since a narrow pane
// wraps the bar onto several and unbudgeted they push the frame to the viewport height. The count
// is held from frame to frame (#948), so it is measured the way App measures it.
describe('statusRows', () => {
  const props = {
    model: 'qwen3-coder-30b-a3b-instruct',
    busy: true,
    usage: { promptTokens: 123_456, completionTokens: 4567 },
    contextTokens: 11_249,
    contextWindow: 24_000,
    contextUsable: 16_070,
    cachedTokens: 9000,
    decodeRate: 21.4,
    pr: { number: 99 },
    autoApprove: 'safe' as const,
    modeTag: 'agent',
  };
  const statusRows = (p: StatusProps, width: number, prev?: StatusPack | null): number =>
    packStatus(statusChips(p), width, prev).rows;

  it('is one row on a wide pane and grows as the pane narrows', () => {
    expect(statusRows({ ...props, model: 'test-model' }, 200)).toBe(1);
    expect(statusRows(props, 60)).toBeGreaterThan(1);
    expect(statusRows(props, 30)).toBeGreaterThan(statusRows(props, 60));
  });

  it('counts the rows Ink hard-wraps a chip wider than the pane onto', () => {
    // The model's name is 28 columns; at 10 it takes three rows on its own.
    expect(statusRows({ ...props, autoApprove: undefined }, 10)).toBeGreaterThanOrEqual(
      3 + packChips([[{ text: 'x', color: '' }]], 10).length,
    );
  });

  it('draws the same chips for the whole of a turn: only the key hint differs', () => {
    // The phase and the timer moved to the spinner: as chips they changed every second, and on a
    // narrow pane each change could move the bar's last row and the input box with it (#948).
    const text = (p: StatusProps) => statusChips(p).map(c => c.map(seg => seg.text).join(''));
    const busy = text(props);
    const idle = text({ ...props, busy: false });
    expect(busy.slice(0, -1)).toEqual(idle);
    expect(busy.at(-1)).toBe('esc to stop');
    expect(text({ ...props, busy: false, exitArmed: true }).at(-1)).toBe(
      'press ctrl-c again to exit',
    );
  });
});

// #1316. The key hint is a floating chip (statuspack.ts): it is drawn at the end of a row instead of
// in chip order, and on a wait — a turn running with no rate chip yet — the bar's two rows are
// close enough in width that a round's numbers change which one is shorter. Mocked props through
// `statusChips`, the way the bar is fed on a tick.
describe('status key hint during a wait (#1316)', () => {
  const base: StatusProps = {
    model: 'qwen3.8-27b-q4',
    busy: true,
    modeTag: 'agent',
    autoApprove: 'safe',
    usage: { promptTokens: 2400, completionTokens: 40 },
    contextTokens: 1249,
    contextWindow: 57_000,
    cachedTokens: 900,
  };
  const hintRow = (pack: StatusPack): number =>
    pack.lines.findIndex(line => line.some(c => c.group === FLOATING_GROUP));
  // A wait on a 58-column terminal, with no rate chip reported yet: the numbers move as the rounds
  // come back, and one of them reports no cache count.
  const wait: StatusProps[] = [
    base,
    { ...base, usage: { promptTokens: 2600, completionTokens: 40 } },
    { ...base, cachedTokens: undefined },
    { ...base, usage: { promptTokens: 12_400, completionTokens: 400 } },
    { ...base, contextTokens: 12_400 },
    base,
  ];

  it('keeps esc to stop on the same row for the whole wait', () => {
    let pack = packStatus(statusChips(wait[0]!), 56, null, 0);
    const rows: number[] = [hintRow(pack)];
    wait.slice(1).forEach((props, i) => {
      pack = packStatus(statusChips(props), 56, pack, 1000 * (i + 1));
      rows.push(hintRow(pack));
    });
    expect(pack.lines).toHaveLength(2);
    expect(new Set(rows)).toEqual(new Set([0]));
  });

  it('moves the hint down to fit when the rate chip lands on its row', () => {
    let pack = packStatus(statusChips(base), 56, null, 0);
    expect(hintRow(pack)).toBe(0);
    pack = packStatus(statusChips({ ...base, decodeRate: 21.4 }), 56, pack, 1000);
    expect(pack.lines.map(l => l.map(c => c[0]!.text))).toEqual([
      ['agent', 'auto approve', 'qwen3.8-27b-q4', '21 tok/s'],
      ['2% context (1.2k/57k)', '72% cached'],
      ['2.4k↑ 40↓', 'esc to stop'],
    ]);
  });
});

// The standing chip while the turn has background tasks running (#1174). The busy label that says
// "waiting" only appears once the model stops, so while it streams this is the only sign a build or
// a suite is still going.
describe('backgroundRunning chip', () => {
  const base: StatusProps = {
    model: 'test-model',
    busy: true,
    usage: { promptTokens: 0, completionTokens: 0 },
  };
  const texts = (p: StatusProps) => statusChips(p).map(c => c.map(seg => seg.text).join(''));

  it('names the count, singular and plural', () => {
    expect(texts({ ...base, backgroundRunning: 1 })).toContain('1 background task');
    expect(texts({ ...base, backgroundRunning: 2 })).toContain('2 background tasks');
  });

  it('is absent with nothing running', () => {
    expect(texts(base)).not.toContain('1 background task');
    expect(texts({ ...base, backgroundRunning: 0 }).some(t => t.includes('background task'))).toBe(
      false,
    );
  });

  it('reads up front, ahead of the ambient numbers, in the info colour', () => {
    const chips = statusChips({
      ...base,
      backgroundRunning: 1,
      contextTokens: 11_249,
      contextWindow: 24_000,
    });
    const text = chips.map(c => c.map(seg => seg.text).join(''));
    expect(text.indexOf('1 background task')).toBeLessThan(text.indexOf('test-model'));
    expect(chips.find(c => c[0]!.text === '1 background task')).toEqual([
      { text: '1 background task', color: theme.info },
    ]);
  });
});

describe('approval chip colours', () => {
  const base: StatusProps = {
    model: 'test-model',
    usage: { promptTokens: 0, completionTokens: 0 },
    modeTag: 'agent',
    busy: false,
  };
  const chip = (p: StatusProps, text: string) =>
    statusChips(p).find(c => c[0]!.text === text)?.[0]?.color;

  // `safe` is the default, so it takes no colour, only a step of grey; colour is kept for the unusual.
  it('draws auto approve grey, bypass red and unattended coral', () => {
    expect(chip({ ...base, autoApprove: 'safe' }, 'auto approve')).toBe(theme.secondary);
    expect(chip({ ...base, autoApprove: 'bypass' }, 'bypass approvals')).toBe(theme.error);
    expect(chip({ ...base, autoApprove: 'safe', unattended: true }, 'unattended')).toBe(
      theme.autoApprove,
    );
  });
});
