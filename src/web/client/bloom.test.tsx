import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BLOOM_LINES, BLOOM_TIMES } from '../../display/bloom.js';

const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  HTMLElement: window.HTMLElement,
});
Object.assign(document, { oninput: null });

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { Bloom } = await import('./Bloom.js');

async function mount(onDone: () => void) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host as unknown as Element);
  await act(async () => root.render(<Bloom onDone={onDone} />));
  return { host, unmount: () => act(async () => root.unmount()) };
}

// The time a key was pressed is what tells the Enter that opened it from a later key.
function press(key: string, over: { timeStamp?: number; repeat?: boolean } = {}): void {
  const e = new window.Event('keydown', { bubbles: true });
  for (const [name, value] of Object.entries({
    key,
    repeat: false,
    timeStamp: performance.now() + 1,
    ...over,
  })) {
    Object.defineProperty(e, name, { value });
  }
  document.dispatchEvent(e);
}

describe('Bloom', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());

  it('shows one of the lines, then says it is over', async () => {
    const onDone = vi.fn();
    const m = await mount(onDone);
    expect(BLOOM_LINES).toContain(m.host.querySelector('.bloom-line')?.textContent);
    vi.advanceTimersByTime(BLOOM_TIMES.over * 1000 - 1);
    expect(onDone).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onDone).toHaveBeenCalledTimes(1);
    await m.unmount();
  });

  it('ends on a key, but not on the Enter that opened it, a held key or a modifier', async () => {
    const onDone = vi.fn();
    const m = await mount(onDone);
    press('Enter', { timeStamp: 0 });
    press('Enter', { repeat: true });
    press('Meta');
    expect(onDone).not.toHaveBeenCalled();
    press('h');
    expect(onDone).toHaveBeenCalledTimes(1);
    await m.unmount();
  });

  it('draws nothing that moves under reduced motion', async () => {
    Object.assign(window, { matchMedia: () => ({ matches: true }) });
    const m = await mount(() => {});
    expect(m.host.querySelector('canvas')).toBeNull();
    expect(m.host.querySelector('.bloom-line')?.textContent).toMatch(/^✿./);
    await m.unmount();
    Object.assign(window, { matchMedia: undefined });
  });
});
