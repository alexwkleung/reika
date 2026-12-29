import { describe, expect, it } from 'vitest';
import React from 'react';
import { render } from 'ink-testing-library';
import { Status, statusChips, type StatusProps } from './Status.js';
import { packStatus, type Chip, type StatusPack } from './statuspack.js';

const BASE = {
  model: 'Qwen2.5-Coder',
  busy: false,
  usage: { promptTokens: 0, completionTokens: 0 },
};

describe('Status', () => {
  it('shows the PR badge when the branch is attached to one', () => {
    const { lastFrame } = render(<Status {...BASE} pr={{ number: 99 }} />);
    expect(lastFrame()).toContain('PR #99');
  });

  it('leaves the badge off when there is no PR', () => {
    const { lastFrame } = render(<Status {...BASE} pr={null} />);
    expect(lastFrame()).not.toContain('PR');
  });

  it('marks both totals as approximate once a cut round is in them', () => {
    const { lastFrame } = render(
      <Status {...BASE} usage={{ promptTokens: 5000, completionTokens: 900, estimated: true }} />,
    );
    expect(lastFrame()).toContain('~5.0k↑ ~900↓');
  });

  // Sheds and folds each get a scrollback line when they happen and a total in /stats; as a chip
  // they were the bar's one piece of jargon, and nothing on it a user acts on.
  it('shows the gauge with the cache share beside it, and no shrink counts', () => {
    const { lastFrame } = render(
      <Status
        {...BASE}
        contextTokens={11_249}
        contextWindow={24_000}
        contextUsable={16_070}
        cachedTokens={9000}
      />,
    );
    expect(lastFrame()).toContain('70% context (11k/16k) · 80% cached');
    expect(lastFrame()).not.toMatch(/shed|fold/);
  });

  // The approval chip describes a gate; chat mode's tools never ask, basic has no tools at all
  // (#1474) and shell mode never runs the model, so there the chip would be a standing claim
  // about nothing (#373).
  it.each(['chat', 'basic', 'shell'])('hides the approval chip in %s mode', modeTag => {
    const { lastFrame } = render(<Status {...BASE} modeTag={modeTag} autoApprove="bypass" />);
    expect(lastFrame()).toContain(modeTag);
    expect(lastFrame()).not.toContain('bypass approvals');
  });

  it.each(['agent', 'plan', 'vibe'])('keeps the approval chip in %s mode', modeTag => {
    const { lastFrame } = render(<Status {...BASE} modeTag={modeTag} autoApprove="safe" />);
    expect(lastFrame()).toContain('auto approve');
  });

  it('shows the unattended chip beside the approval chip (#526)', () => {
    const { lastFrame } = render(
      <Status {...BASE} modeTag="agent" autoApprove="safe" unattended />,
    );
    expect(lastFrame()).toContain('auto approve · unattended');
  });

  // Nothing prompts under bypass, so there is nothing for unattended to decline.
  it('hides the unattended chip under bypass and where no tool asks', () => {
    for (const props of [
      { modeTag: 'agent', autoApprove: 'bypass' as const },
      { modeTag: 'chat' },
      { modeTag: 'basic' },
      { modeTag: 'shell' },
    ]) {
      const { lastFrame } = render(<Status {...BASE} {...props} unattended />);
      expect(lastFrame(), props.modeTag).not.toContain('unattended');
    }
  });

  // Decode throughput (#204) — the last measurable round's rate, beside the model it describes.
  // Absent until a round was big enough to measure (see agent/decoderate.ts).
  it('shows the decode rate of the last measurable round', () => {
    const { lastFrame } = render(
      <Status {...BASE} usage={{ promptTokens: 5000, completionTokens: 900 }} decodeRate={21.4} />,
    );
    expect(lastFrame()).toContain('Qwen2.5-Coder · 21 tok/s · 5.0k↑ 900↓');
  });

  it('leaves the chip off when no round has been measurable yet', () => {
    const { lastFrame } = render(<Status {...BASE} />);
    expect(lastFrame()).not.toContain('tok/s');
  });
});

// A full status at 40 columns. Before #295 the row Box handed each sibling <Text> its own
// column and every chip wrapped in place into a stack of shards ("qwen3-cod", "r-30b-a3b",
// "instruct"); packing whole chips onto lines is what a narrow terminal should show.
describe('Status wrap', () => {
  const FULL = {
    ...BASE,
    model: 'qwen3-coder-30b-a3b-instruct',
    usage: { promptTokens: 123_456, completionTokens: 4567 },
    contextTokens: 11_249,
    contextWindow: 24_000,
    contextUsable: 16_070,
    cachedTokens: 9000,
    decodeRate: 21.4,
    pr: { number: 99 },
    modeTag: 'agent',
    autoApprove: 'safe' as const,
  };

  const withColumns = <T,>(columns: number, fn: () => T): T => {
    const prev = process.stdout.columns;
    Object.defineProperty(process.stdout, 'columns', { value: columns, configurable: true });
    try {
      return fn();
    } finally {
      Object.defineProperty(process.stdout, 'columns', { value: prev, configurable: true });
    }
  };

  const lines = (frame: string | undefined) => (frame ?? '').split('\n');

  it('wraps at chip boundaries, never inside a chip, and every line fits', () => {
    const rows = withColumns(40, () => lines(render(<Status {...FULL} />).lastFrame()));
    expect(rows).toEqual([
      'agent · auto approve',
      'qwen3-coder-30b-a3b-instruct',
      '21 tok/s · 70% context (11k/16k)',
      '80% cached · 123k↑ 4.6k↓ · PR #99',
    ]);
    // The App's paddingX={1} takes two columns off the terminal's 40.
    for (const row of rows) expect(row.length).toBeLessThanOrEqual(38);
  });

  it('stays on one line when it fits', () => {
    // ink-testing-library's stdout is 100 columns, so the full status can't be tested unwrapped;
    // a short one can.
    const rows = withColumns(100, () =>
      lines(render(<Status {...BASE} pr={{ number: 99 }} />).lastFrame()),
    );
    expect(rows).toEqual(['Qwen2.5-Coder · PR #99']);
  });

  it('draws the packing it is handed, so the frame is budgeted for the rows it takes', () => {
    // App measures this packing to reserve the live region's rows (#948), and the two have to be
    // the same packing: a bar that re-fitted itself here would draw rows the frame was never
    // budgeted for.
    const layout: Chip[][] = [
      [[{ text: 'first', color: 'red' }]],
      [[{ text: 'second', color: 'red' }], [{ text: 'x', color: 'red' }]],
      [[{ text: 'third', color: 'red' }]],
    ];
    const handed = withColumns(100, () =>
      lines(render(<Status {...BASE} layout={layout} />).lastFrame()),
    );
    expect(handed).toEqual(['first', 'second · x', 'third']);
    // Left to itself the same bar packs fresh at the live width, which is what a bar rendered on
    // its own (a test, a standalone render) does.
    const own = withColumns(100, () => lines(render(<Status {...BASE} />).lastFrame()));
    expect(own).toEqual(['Qwen2.5-Coder']);
  });

  // The standing chip while a turn has background tasks running (#1174): on screen from the launch,
  // which the busy label's "waiting" only is once the model has stopped.
  it('stands a running-background chip up in the bar, and drops it when nothing runs', () => {
    expect(render(<Status {...BASE} busy backgroundRunning={1} />).lastFrame()).toContain(
      '1 background task',
    );
    expect(render(<Status {...BASE} busy backgroundRunning={2} />).lastFrame()).toContain(
      '2 background tasks',
    );
    expect(render(<Status {...BASE} busy backgroundRunning={0} />).lastFrame()).not.toContain(
      'background task',
    );
  });

  it('re-packs when the terminal is resized, without anything else re-rendering', async () => {
    // Ink re-lays its yoga tree on resize but does not re-run components, so an idle status
    // (no timer ticking) would otherwise keep the old packing until the next keystroke.
    const wide = withColumns(100, () => lines(render(<Status {...FULL} />).lastFrame()).length);
    const narrow = withColumns(40, () => lines(render(<Status {...FULL} />).lastFrame()).length);
    expect(narrow).toBeGreaterThan(wide);

    const app = withColumns(100, () => render(<Status {...FULL} />));
    expect(lines(app.lastFrame())).toHaveLength(wide);
    withColumns(40, () => {
      process.stdout.emit('resize');
    });
    await new Promise(r => setTimeout(r, 0));
    expect(lines(app.lastFrame())).toHaveLength(narrow);
    app.unmount();
  });
});

// #1316, drawn: the key hint is a floating chip, and on a wait — a turn running with no rate chip
// yet — its row has to stay put as the numbers beside it change. The packing comes from `packStatus`
// the way App hands it down, so what lands on screen is the packing the frame was budgeted for.
describe('Status key hint rows (#1316)', () => {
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
  const withColumns = <T,>(columns: number, fn: () => T): T => {
    const prev = process.stdout.columns;
    Object.defineProperty(process.stdout, 'columns', { value: columns, configurable: true });
    try {
      return fn();
    } finally {
      Object.defineProperty(process.stdout, 'columns', { value: prev, configurable: true });
    }
  };
  const lines = (frame: string | undefined) => (frame ?? '').split('\n');
  const hintRow = (rows: string[]): number => rows.findIndex(row => row.includes('esc to stop'));
  const draw = (props: StatusProps, pack: StatusPack): string[] =>
    withColumns(58, () => lines(render(<Status {...props} layout={pack.lines} />).lastFrame()));

  it('draws esc to stop on one row through the wait, and moves it down when the rate chip lands', () => {
    const wait: StatusProps[] = [
      base,
      { ...base, usage: { promptTokens: 2600, completionTokens: 40 } },
      { ...base, cachedTokens: undefined },
      { ...base, usage: { promptTokens: 12_400, completionTokens: 400 } },
      base,
    ];
    let pack = packStatus(statusChips(wait[0]!), 56, null, 0);
    const rows: number[] = [hintRow(draw(wait[0]!, pack))];
    wait.slice(1).forEach((props, i) => {
      pack = packStatus(statusChips(props), 56, pack, 1000 * (i + 1));
      rows.push(hintRow(draw(props, pack)));
    });
    expect(rows.every(row => row === 0)).toBe(true);
    const rate = { ...base, decodeRate: 21.4 };
    const moved = packStatus(statusChips(rate), 56, pack, 9000);
    const drawn = draw(rate, moved);
    expect(drawn).toEqual([
      'agent · auto approve · qwen3.8-27b-q4 · 21 tok/s',
      '2% context (1.2k/57k) · 72% cached',
      '2.4k↑ 40↓ · esc to stop',
    ]);
    expect(hintRow(drawn)).toBe(2);
  });
});
