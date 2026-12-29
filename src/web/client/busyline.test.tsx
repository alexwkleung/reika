import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { busyTimelineFaults } from '../../display/busytimeline.fixture.js';
import { TICK_MS, ticksPerWord, WORKING_WORDS } from '../../display/workingwords.js';

const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  HTMLElement: window.HTMLElement,
});

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { BusyLine } = await import('./LiveTurn.js');

async function mount() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (text: string | null, tone: string) =>
    act(async () => root.render(<BusyLine text={text} tone={tone} words={false} />));
  const span = () => container.querySelector('.busy-label') as HTMLElement;
  return { render, span };
}

describe('BusyLine sweep', () => {
  it('keeps one sweep while a harness label’s numbers move', async () => {
    const b = await mount();
    await b.render('Processing context 41%', 'prefill');
    const first = b.span();
    const pace = first.getAttribute('style');
    await b.render('Processing context 42% · ~1m 05s left', 'prefill');
    expect(b.span()).toBe(first);
    expect(b.span().textContent).toBe('Processing context 42% · ~1m 05s left…');
    // Re-timed, the running sweep would jump to another point of its cycle.
    expect(b.span().getAttribute('style')).toBe(pace);
  });

  it('starts a fresh sweep for another state', async () => {
    const b = await mount();
    await b.render('Processing context 99%', 'prefill');
    const first = b.span();
    await b.render('Typechecking', 'info');
    expect(b.span()).not.toBe(first);
  });
});

describe('sweepGradient', () => {
  it('glows with the TUI’s colours: its base outside the band and its ramp one character apart', async () => {
    const { sweepGradient } = await import('./LiveTurn.js');
    const { shimmerBase, shimmerRamp } = await import('../../display/shimmer.js');
    const tone = '#d68cd6';
    const g = sweepGradient(tone, 10);
    const ramp = shimmerRamp(tone);
    // One character is 1/30 of a gradient three labels wide; the tip sits at its middle.
    expect(g).toContain(`${ramp[2]} 50.000%`);
    expect(g).toContain(`${ramp[0]} 43.333%`);
    expect(g).toContain(`${ramp[4]} 56.667%`);
    expect(g.startsWith(`linear-gradient(90deg, ${shimmerBase(tone)} 0,`)).toBe(true);
    expect(g.endsWith(`${shimmerBase(tone)} 100%)`)).toBe(true);
  });
});

describe('BusyLine words', () => {
  const longestHold = Math.max(...WORKING_WORDS.map(ticksPerWord));
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function mountWords() {
    const container = document.createElement('div');
    const root = createRoot(container);
    const show = (text: string | null) =>
      act(async () => root.render(<BusyLine text={text} tone="accent" words />));
    const advance = (ticks: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ticks * TICK_MS);
      });
    const word = () => container.querySelector('.busy-label')?.textContent;
    await show(null);
    return { show, advance, word, unmount: () => act(async () => root.unmount()) };
  }

  it('rotates again after a harness label late in a turn', async () => {
    const b = await mountWords();
    await b.advance(longestHold * 4);
    await b.show('Writing tool call (bash) · 1.0k chars');
    await b.advance(5);
    await b.show(null);
    await b.advance(2);
    const first = b.word();
    let ticks = 0;
    while (b.word() === first && ticks <= longestHold) {
      await b.advance(1);
      ticks++;
    }
    expect(b.word()).not.toBe(first);
    await b.unmount();
  });

  it('counts a hold across harness labels that come and go inside it', async () => {
    const b = await mountWords();
    const first = b.word();
    const seen = new Set<string | null | undefined>();
    for (let i = 0; i < 6; i++) {
      await b.show('Processing context 40%');
      await b.advance(5);
      await b.show(null);
      await b.advance(40);
      seen.add(b.word());
    }
    seen.delete(first);
    expect(seen.size).toBeGreaterThan(0);
    await b.unmount();
  });

  it('keeps the spinner and the words moving through a long turn', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const show = (text: string | null, tone: string) =>
      act(async () => root.render(<BusyLine text={text} tone={tone} words />));
    await show(null, 'accent');
    const faults = await busyTimelineFaults({
      show,
      tick: () =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(TICK_MS);
        }),
      label: () => container.querySelector('.busy-label')!.textContent!.replace(/…$/, ''),
      spinner: () => container.querySelector('.busy-spinner')!.textContent!,
    });
    expect(faults).toEqual([]);
    await act(async () => root.unmount());
  });
});
