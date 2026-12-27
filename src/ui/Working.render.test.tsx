import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Box } from 'ink';
import { render } from 'ink-testing-library';
import chalk from 'chalk';
import { Working } from './Working.js';
import { theme } from './theme.js';
import { busyTimelineFaults } from '../display/busytimeline.fixture.js';
import { shimmerRamp } from '../display/shimmer.js';
import {
  nextSweep,
  nextWordIndex,
  SHIMMER_PAUSE,
  SHIMMER_STEP,
  TICK_MS,
  ticksPerWord,
  WORKING_WORDS,
} from '../display/workingwords.js';

const plain = (s: string | undefined) => (s ?? '').replace(/\x1b\[[0-9;]*m/g, '');

describe('nextWordIndex', () => {
  it('never repeats the current word', () => {
    for (const r of [0, 0.3, 0.5, 0.999]) {
      for (let cur = 0; cur < 5; cur++) expect(nextWordIndex(cur, 5, () => r)).not.toBe(cur);
    }
  });

  it('stays in range and handles a one-word pool', () => {
    expect(nextWordIndex(4, 5, () => 0.999)).toBeLessThan(5);
    expect(nextWordIndex(0, 1)).toBe(0);
  });
});

describe('WORKING_WORDS', () => {
  it('keeps plain Working in the rotation and has no duplicates', () => {
    expect(WORKING_WORDS).toContain('Working');
    expect(new Set(WORKING_WORDS).size).toBe(WORKING_WORDS.length);
  });

  it('holds a longer word longer, so it is swept in full', () => {
    expect(ticksPerWord('Photosynthesizing')).toBeGreaterThan(ticksPerWord('Budding'));
  });

  // One capitalized word, nothing else: the busy line appends "…" to it and the web page's test
  // reads the word back off the rendered label.
  it('is one plain capitalized word each', () => {
    expect(WORKING_WORDS.filter(w => !/^[A-Z][a-z]+$/.test(w))).toEqual([]);
  });

  // ~0.64s per letter (`ticksPerWord`), so a 25-char coinage would sit on the line half a minute
  // after the turn moved on. 17 is what Photosynthesizing already takes (~15s).
  it('keeps every word short enough to pass in a moment', () => {
    const longest = WORKING_WORDS.reduce((a, b) => (b.length > a.length ? b : a));
    expect(longest.length).toBeLessThanOrEqual(17);
  });

  // The rotation shares the busy line with real status. A word naming something the harness
  // actually does would read as one — and the harness label wins, so the user sees the pool promise
  // a state it cannot show. Mirrors the busy labels in App.tsx and format.ts, and TOOL_VERBS there.
  const HARNESS_WORDS = [
    'Typechecking',
    'Recovering',
    'Thinking',
    'Processing',
    'Waiting',
    'Writing',
    'Reading',
    'Listing',
    'Matching',
    'Editing',
    'Running',
    'Fetching',
    'Searching',
    'Asking',
    'Delegating',
    'Starting',
    'Calling',
    'Pasting',
    'Expanding',
    'Resuming',
  ];
  it('never names a state the harness reports itself', () => {
    expect(WORKING_WORDS.filter(w => HARNESS_WORDS.includes(w))).toEqual([]);
  });
});

describe('Working on a wait ctrl-c can end', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('shows its age and the key after five seconds, and not before', async () => {
    const app = render(<Working label="Describing image with vl" cancellable />);
    await vi.advanceTimersByTimeAsync(4000);
    expect(plain(app.lastFrame())).not.toContain('ctrl-c');
    await vi.advanceTimersByTimeAsync(8200);
    expect(plain(app.lastFrame())).toMatch(
      /Describing image with vl… · 1[12]s \(ctrl-c to cancel\)/,
    );
    app.unmount();
  });
});

describe('Working words', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('rotates through the pool when no label is given', async () => {
    const words = ['Alpha', 'Beta'];
    const app = render(<Working words={words} />);
    const first = words.find(w => plain(app.lastFrame()).includes(`${w}…`));
    expect(first).toBeDefined();
    // Stepped one tick at a time: a fixed one-tick margin past the switch read the frame before it
    // landed on a slow CI runner (the interval starts with the mount's effect, not at time 0).
    const hold = ticksPerWord(first!);
    let ticks = 0;
    let second = first;
    while (second === first && ticks < hold * 3) {
      await vi.advanceTimersByTimeAsync(80);
      ticks++;
      second = words.find(w => plain(app.lastFrame()).includes(`${w}…`));
    }
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    // The word is held for its full sweep before it changes.
    expect(ticks).toBeGreaterThanOrEqual(hold);
    app.unmount();
  });

  it('shows a harness label verbatim, never a rotating word', async () => {
    const app = render(<Working label="Typechecking" words={['Alpha']} />);
    await vi.advanceTimersByTimeAsync(80 * (ticksPerWord('Alpha') + 1) * 3);
    expect(plain(app.lastFrame())).toContain('Typechecking…');
    expect(plain(app.lastFrame())).not.toContain('Alpha');
    app.unmount();
  });

  it('falls back to Working without a pool', () => {
    const app = render(<Working />);
    expect(plain(app.lastFrame())).toContain('Working…');
    app.unmount();
  });
});

describe('shimmer sweep (#914)', () => {
  const level = chalk.level;
  const accent = '#6495ed';
  const other = '#7a90ee';
  beforeEach(() => {
    vi.useFakeTimers();
    chalk.level = 3;
  });
  afterEach(() => {
    vi.useRealTimers();
    chalk.level = level;
  });

  const tipColumn = (frame: string | undefined, color: string): number => {
    const tip = shimmerRamp(color)[Math.floor(shimmerRamp(color).length / 2)];
    const [r, g, b] = [1, 3, 5].map(i => parseInt(tip.slice(i, i + 2), 16));
    const before = (frame ?? '').split(`38;2;${r};${g};${b}m`)[0];
    return plain(before).replace(/\x1b\[[0-9;]*$/, '').length;
  };

  it('steps through a cycle and wraps', () => {
    expect(nextSweep(3, 10)).toBe(4);
    expect(nextSweep(9, 10)).toBe(0);
  });

  it('keeps its place when the cycle changes length', () => {
    expect(nextSweep(18, 41)).toBe(nextSweep(18, 40));
  });

  it('wraps a position a shorter label no longer reaches', () => {
    expect(nextSweep(35, 29)).toBe(0);
  });

  it('does not jump when a label changes width', async () => {
    const app = render(<Working label="Processing context 12% · ~15s left" accent={accent} />);
    // Past one full cycle, where the two lengths' modulos disagree.
    await vi.advanceTimersByTimeAsync(80 * 90);
    const before = tipColumn(app.lastFrame(), accent);
    app.rerender(<Working label="Processing context 26% · ~9s left" accent={accent} />);
    await vi.advanceTimersByTimeAsync(0);
    expect(tipColumn(app.lastFrame(), accent)).toBe(before);
    app.unmount();
  });

  it('opens a new accent on a fresh sweep', async () => {
    const app = render(<Working label="Typechecking" accent={accent} />);
    await vi.advanceTimersByTimeAsync(80 * 12);
    expect(tipColumn(app.lastFrame(), accent)).toBeGreaterThan(5);
    app.rerender(<Working label="Processing context 0%" accent={other} />);
    await vi.advanceTimersByTimeAsync(0);
    expect(tipColumn(app.lastFrame(), other)).toBeLessThan(4);
    app.unmount();
  });
});

describe('Working through a long turn', () => {
  const level = chalk.level;
  beforeEach(() => {
    vi.useFakeTimers();
    chalk.level = 3;
  });
  afterEach(() => {
    vi.useRealTimers();
    chalk.level = level;
  });

  it('keeps the spinner, the glow and the words moving as harness labels come and go', async () => {
    const app = render(<Working words={WORKING_WORDS} />);
    // The interval starts with the mount's effect, so let that run before the first tick.
    await vi.advanceTimersByTimeAsync(0);
    const line = () => plain(app.lastFrame()).trim();
    const faults = await busyTimelineFaults({
      show: async (text, tone) => {
        app.rerender(
          <Working label={text ?? undefined} words={WORKING_WORDS} accent={theme[tone]} />,
        );
        await vi.advanceTimersByTimeAsync(0);
      },
      tick: async () => {
        await vi.advanceTimersByTimeAsync(TICK_MS);
      },
      label: () => line().slice(2).replace(/…$/, ''),
      spinner: () => line()[0]!,
      glow: {
        // The label with its colors, past the spinner's own cell.
        at: () => (app.lastFrame() ?? '').trim().replace(/[\u2800-\u28ff]/, ''),
        longestStill: (SHIMMER_PAUSE + 1) * SHIMMER_STEP,
      },
    });
    expect(faults).toEqual([]);
    app.unmount();
  });
});

describe('Working in a narrow pane (#1410)', () => {
  const level = chalk.level;
  afterEach(() => {
    chalk.level = level;
  });

  const label = 'No data for 45s — connection may be lost';
  it.each([1, 3] as const)('cuts the label at its end on one row (color level %i)', color => {
    chalk.level = color;
    const at = (width: number) => {
      const app = render(
        <Box width={width}>
          <Working label={label} elapsed={75} />
        </Box>,
      );
      const rows = plain(app.lastFrame()).split('\n').filter(Boolean);
      app.unmount();
      return rows;
    };
    expect(at(60)[0]).toContain(`${label}… · 1m 15s`);
    const narrow = at(36);
    expect(narrow).toHaveLength(1);
    expect(narrow[0]).toMatch(/^\S No data for 45s — conne\S*… · 1m 15s$/);
  });
});

describe('Working timer', () => {
  it('draws the turn time after the label, and nothing without one', () => {
    expect(plain(render(<Working label="Thinking" elapsed={69} />).lastFrame())).toContain(
      'Thinking… · 1m 09s',
    );
    expect(plain(render(<Working label="Pasting" />).lastFrame())).toMatch(/Pasting…$/);
  });
});
