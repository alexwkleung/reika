import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';

// Client renderer: the Reasoning window measures its own overflow in a layout effect, which
// renderToStaticMarkup never runs.
const { window, document } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>',
);
Object.assign(globalThis, {
  window,
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  HTMLElement: window.HTMLElement,
});

// linkedom has no layout; stub the two heights the window's effect compares.
const heights = { body: 0, box: 0 };
Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', {
  configurable: true,
  get(this: HTMLElement) {
    return this.classList.contains('reasoning-text') ? heights.body : 0;
  },
});
Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', {
  configurable: true,
  get(this: HTMLElement) {
    return this.classList.contains('reasoning-window') ? heights.box : 0;
  },
});

const observers = new Set<() => void>();
Object.assign(globalThis, {
  ResizeObserver: class {
    constructor(private readonly notify: () => void) {
      observers.add(notify);
    }
    observe() {}
    disconnect() {
      observers.delete(this.notify);
    }
  },
});
const resizeTo = (body: number, box: number) =>
  act(async () => {
    Object.assign(heights, { body, box });
    for (const notify of observers) notify();
  });

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ReasoningBlock } = await import('./blocks.js');

async function mount() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (text: string, live = false) =>
    act(async () => root.render(<ReasoningBlock text={text} live={live} />));
  return { container, render };
}

const thought = Array.from({ length: 9 }, (_, i) => `line ${i + 1}`).join('\n');

describe('ReasoningBlock window cap', () => {
  it('committed and overflowing its window, shows the toggle with the line count', async () => {
    heights.body = 500;
    heights.box = 300;
    const { container, render } = await mount();
    await render(thought);
    const html = container.innerHTML;
    expect(html).toContain('<details class="reasoning-details">');
    expect(html).toMatch(/9 lines<svg[^>]*class="reasoning-chevron"/);
    expect(html).toContain('reasoning-window--full');
    expect(html).toContain('reasoning-tail-toggle');
  });

  it('committed and inside its window, offers no toggle', async () => {
    heights.body = 100;
    heights.box = 300;
    const { container, render } = await mount();
    await render(thought);
    const html = container.innerHTML;
    expect(html).not.toContain('<details');
    expect(html).not.toContain('reasoning-window--full');
  });

  it('follows a resize after the commit, and keeps the toggle while hidden', async () => {
    heights.body = 200;
    heights.box = 300;
    const { container, render } = await mount();
    await render(thought);
    expect(container.innerHTML).not.toContain('<details');
    await resizeTo(200, 100);
    expect(container.innerHTML).toContain('<details');
    // Opening the details hides the window, so everything in it measures 0.
    await resizeTo(0, 0);
    expect(container.innerHTML).toContain('<details');
    await resizeTo(200, 300);
    expect(container.innerHTML).not.toContain('<details');
  });

  it('live, never offers a toggle even when the window overflows', async () => {
    heights.body = 500;
    heights.box = 300;
    const { container, render } = await mount();
    await render(thought, true);
    const html = container.innerHTML;
    expect(html).not.toContain('<details');
    expect(html).toContain('reasoning-window--full');
  });
});
