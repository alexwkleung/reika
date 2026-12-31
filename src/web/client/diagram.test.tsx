import { DOMParser, parseHTML } from 'linkedom';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import samples from '../../display/diagrams.corpus.json' with { type: 'json' };
import { drawDiagram } from './diagramsvg.js';

const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  HTMLElement: window.HTMLElement,
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
});

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { Markdown } = await import('./Markdown.js');

const noVars = () => '';
const flowchart = '```mermaid\nflowchart TD\n  A[Start] --> B[End]\n```';

// The text of the picture, words apart however the renderer split them.
function drawnText(svg: string): string {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  return [...doc.querySelectorAll('text')].map(t => t.textContent).join('\n');
}

describe('drawDiagram', () => {
  // The terminal's renderer passes this same list (ui/diagramtext.test.ts).
  it.each(samples)('keeps every label of the $name sample', ({ source, labels }) => {
    const text = drawnText(drawDiagram(source.join('\n'), noVars)!.svg);
    for (const label of labels) expect(text).toContain(label);
  });

  it("writes the page's colours in, and nothing that is not a colour", () => {
    const source = 'flowchart TD\n  A --> B';
    const svg = drawDiagram(source, name => (name === '--reika-text' ? ' #ececec' : 'x"y'))!.svg;
    expect(svg).toContain('style="--pele-fg:#ececec;');
    expect(svg).not.toContain('x"y');
  });

  it('draws no script, link or outside resource from a label', () => {
    const { svg } = drawDiagram(
      'flowchart TD\n  A["<img src=https://example.com/x.png><script>alert(1)</script>"] --> B\n  click B "https://example.com"',
      noVars,
    )!;
    expect(svg).not.toMatch(/<script|<image|<img|<a |href|foreignObject/);
  });
});

describe('a mermaid block', () => {
  let box: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    let n = 0;
    URL.createObjectURL = vi.fn(() => `blob:diagram-${++n}`);
    URL.revokeObjectURL = vi.fn();
    box = document.createElement('div');
    document.body.appendChild(box);
    root = createRoot(box);
  });
  afterEach(() => act(() => root.unmount()));

  const draw = (text: string, live = false) =>
    act(async () => root.render(<Markdown text={text} live={live} />));
  const image = () => box.querySelector<HTMLImageElement>('.md-diagram img');

  it('is drawn as an image, with its source a click away', async () => {
    await draw(flowchart);
    await vi.waitFor(() => expect(image()).not.toBeNull());
    expect(image()!.src).toMatch(/^blob:/);
    expect(image()!.alt).toBe('flowchart diagram');
    expect(box.querySelector('pre')).toBeNull();
    const toggle = box.querySelector('button')!;
    act(() => toggle.click());
    expect(box.querySelector('pre')?.textContent).toContain('A[Start] --> B[End]');
    act(() => toggle.click());
    expect(image()).not.toBeNull();
  });

  it('stays code until its fence closes', async () => {
    await draw('```mermaid\nflowchart TD\n  A[Start] --> B[End]\n', true);
    expect(image()).toBeNull();
    expect(box.querySelector('pre')?.textContent).toContain('A[Start]');
    await draw(`${flowchart}\nand`, true);
    await vi.waitFor(() => expect(image()).not.toBeNull());
  });

  it('stays code when it cannot be drawn', async () => {
    for (const body of ['pie\n  "a": 3', 'flowchart TD\n  A[open --> B']) {
      await draw(`\`\`\`mermaid\n${body}\n\`\`\``);
      expect(image()).toBeNull();
      expect(box.querySelector('pre')?.textContent).toContain(body.split('\n')[0]);
    }
  });

  it('falls back to code when the browser cannot show the picture', async () => {
    await draw(flowchart);
    await vi.waitFor(() => expect(image()).not.toBeNull());
    act(() => void image()!.dispatchEvent(new window.Event('error')));
    expect(image()).toBeNull();
    expect(box.querySelector('pre')?.textContent).toContain('A[Start]');
  });

  it('frees the picture when it goes', async () => {
    await draw(flowchart);
    await vi.waitFor(() => expect(image()).not.toBeNull());
    const { src } = image()!;
    await draw('gone');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(src);
  });
});
