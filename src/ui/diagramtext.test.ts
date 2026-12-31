import stringWidth from 'string-width';
import stripAnsi from 'strip-ansi';
import { describe, expect, it } from 'vitest';
import samples from '../display/diagrams.corpus.json' with { type: 'json' };
import { basicGlyphs } from '../display/glyphs.js';
import { diagramToText } from './diagramtext.js';
import { renderMarkdown, renderReasoningMarkdown } from './markdown.js';
import { TextCanvas } from './textcanvas.js';

const draw = (source: string, width = 100) => {
  const text = diagramToText(source, width);
  return text === null ? null : stripAnsi(text);
};
const drawn = (...lines: string[]) => lines.join('\n');

describe('diagramToText', () => {
  // The web page's renderer passes this same list (web/client/diagram.test.tsx). A sample the
  // terminal does not draw says so there, so one that starts or stops being drawn fails here.
  it.each(samples)('keeps every label of the $name sample, or shows its source', sample => {
    const text = draw(sample.source.join('\n'));
    if ('terminal' in sample) return expect(text).toBeNull();
    for (const label of sample.labels) expect(text).toContain(label);
  });

  it.each(samples)('never draws the $name sample wider than the pane', ({ source, labels }) => {
    for (let width = 20; width <= 100; width++) {
      const text = draw(source.join('\n'), width);
      if (text === null) continue;
      for (const row of text.split('\n')) expect(stringWidth(row)).toBeLessThanOrEqual(width);
      // A label may be wrapped, but none of its words is dropped.
      for (const word of labels.flatMap(label => label.split(' '))) expect(text).toContain(word);
    }
  });

  it('draws a tree down, each label on its own line', () => {
    const source =
      'flowchart TD\n  A[Read] --> B{Changed?}\n  B -->|yes| C[Edit]\n  B -.->|no| D((Stop))';
    expect(draw(source)).toBe(
      drawn(
        '     ┌──────┐',
        '     │ Read │',
        '     └───┬──┘',
        '         │',
        '         ▼',
        '   ┌──────────┐',
        '   < Changed? >',
        '   └─────┬────┘',
        '    ┌────┴────┐',
        '   yes       no',
        '    ▼         ▼',
        '┌──────┐  ╭──────╮',
        '│ Edit │  │ Stop │',
        '└──────┘  ╰──────╯',
      ),
    );
  });

  it('draws a tree across, and down when the pane is too narrow for that', () => {
    const source = 'flowchart LR\n  A --> B\n  A -.->|or| C';
    expect(draw(source)).toBe(
      drawn(
        '               ┌───┐',
        '┌───┐ ┌───────►│ B │',
        '│ A ├─┤        └───┘',
        '└───┘ │        ┌───┐',
        '      └╌╌ or ╌►│ C │',
        '               └───┘',
      ),
    );
    expect(draw('flowchart LR\n  A[first step] --> B[second step]', 20)).toContain('▼');
  });

  it('takes a loop back around the boxes', () => {
    expect(draw('flowchart LR\n  A --> B\n  B --> A\n  A -->|again| B')).toBe(
      drawn(
        '  ┌─────────┐',
        '  ▼         │',
        '┌───┐     ┌─┴─┐',
        '│ A ├────►│ B │',
        '└─┬─┘     └───┘',
        '  │         ▲',
        '  └─ again ─┘',
      ),
    );
  });

  it('brings branches together in the box they meet at', () => {
    expect(draw('flowchart TD\n  A --> B\n  A --> C\n  B --> D\n  C --> D')).toBe(
      drawn(
        '    ┌───┐',
        '    │ A │',
        '    └─┬─┘',
        '  ┌───┴────┐',
        '  │        │',
        '  ▼        ▼',
        '┌───┐    ┌───┐',
        '│ B │    │ C │',
        '└─┬─┘    └─┬─┘',
        '  │        │',
        '  │        │',
        '  │        ▼',
        '  │      ┌───┐',
        '  └─────►│ D │',
        '         └───┘',
      ),
    );
  });

  it('crosses a line in its way squarely, and never joins it', () => {
    const text = draw(
      'flowchart LR\n  G[Gate] --> A\n  G --> B\n  G --> C\n  A --> D\n  B --> D\n  C --> D',
    )!;
    // Three arrive, each on its own arrowhead, besides the three out of the gate.
    expect(text.match(/[►▼▲◄]/g)).toHaveLength(6);
  });

  it('draws every link of a chart with its own arrowhead', () => {
    for (const { source, type, ...sample } of samples) {
      const text = draw(source.join('\n'));
      if (type !== 'flowchart' || 'terminal' in sample) continue;
      const lines = source.join('\n');
      const pointed = (lines.match(/-->|\.->|==>/g) ?? []).length;
      const backwards = (lines.match(/<-->/g) ?? []).length;
      expect(text!.match(/[►▼▲◄]/g)).toHaveLength(pointed + backwards);
    }
  });

  it('draws messages between their columns, and a block around the ones it holds', () => {
    const source =
      'sequenceDiagram\n  A->>B: ask\n  loop retry\n    B-->>A: no\n  end\n  A->A: think';
    expect(draw(source)).toBe(
      drawn(
        '┌───┐    ┌───┐',
        '│ A │    │ B │',
        '└─┬─┘    └─┬─┘',
        '  │  ask   │',
        '  ├───────►│',
        '┌─ loop [retry] ─┐',
        '│ │   no   │     │',
        '│ │◄╌╌╌╌╌╌╌┤     │',
        '└─┼────────┼─────┘',
        '  │ think  │',
        '  ├───┐    │',
        '  ├───┘    │',
        '  │        │',
        '┌─┴─┐    ┌─┴─┐',
        '│ A │    │ B │',
        '└───┘    └───┘',
      ),
    );
  });

  it('numbers messages as the page does, counting the ones it leaves unnumbered', () => {
    const text = draw(
      'sequenceDiagram\n  autonumber\n  A->>B: a\n  autonumber 10 5\n  A->>B: b\n  autonumber off\n  A->>B: c\n  autonumber\n  A->>B: d',
    )!;
    expect(text.match(/(?:\d+\. )?[a-d](?= )/g)).toEqual(['1. a', '10. b', 'c', '20. d']);
  });

  it('keeps the borders level around wide characters', () => {
    const rows = draw('flowchart TD\n  A["日本語<br>ab ✔"]')!.split('\n');
    expect(rows).toEqual(['┌────────┐', '│ 日本語 │', '│  ab ✔  │', '└────────┘']);
  });

  it('lets no control character through from an entity', () => {
    const text = diagramToText('flowchart TD\n  A["x#27;[2Jy#7;#13;z"]', 80)!;
    expect(stripAnsi(text)).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
  });

  it.each([
    ['a box that points at itself', 'flowchart TD\n  A --> A'],
    ['a subgraph', 'flowchart TD\n  subgraph S\n    A --> B\n  end'],
    ['a tangle', `flowchart TD\n${'A --> B\n'.repeat(30)}`],
    ['a hidden line', 'flowchart TD\n  A ~~~ B'],
    ['a two-way line in a fork', 'flowchart TD\n  A <--> B\n  A --> C'],
    ['a shape with no label', 'flowchart TD\n  A --> B@{shape: fork}'],
    ['a half arrow', 'sequenceDiagram\n  A-|\\B: x'],
    [
      'blocks nested past any pane',
      `sequenceDiagram\n${'loop x\n'.repeat(2000)}A->>B: m\n${'end\n'.repeat(2000)}`,
    ],
    ['another type', 'pie\n  "a": 3'],
  ])('shows the source of %s', (_, source) => {
    expect(draw(source)).toBeNull();
  });

  it('gives up on a pane too narrow for it', () => {
    expect(draw('sequenceDiagram\n  A->>B: x\n  B->>C: y\n  C->>D: z\n  D->>E: w', 20)).toBeNull();
  });
});

describe('TextCanvas', () => {
  it('draws a dotted line and square corners where the font lacks the others', () => {
    const canvas = new TextCanvas(basicGlyphs);
    canvas.box(0, 0, 5, 3, ['a'], { round: true });
    canvas.across(1, 4, 8, true);
    canvas.down(2, 2, 4, true);
    expect(canvas.toRows(20)!.map(row => stripAnsi(row))).toEqual([
      '┌───┐',
      '│ a ├----',
      '└─┬─┘',
      '  :',
      '  :',
    ]);
  });
});

describe('a mermaid block in a reply', () => {
  const fence = '```mermaid\nflowchart TD\n  A[Start] --> B[End]\n```';
  const render = (text: string) => stripAnsi(renderMarkdown(text, 60));

  it('is drawn once its fence closes, in a list too', () => {
    expect(render(fence)).toContain('│ Start │');
    expect(render(fence.slice(0, -4))).toContain('A[Start] --> B[End]');
    const rows = render(`- so:\n\n  ${fence.replaceAll('\n', '\n  ')}`).split('\n');
    expect(rows).toContain('    │ Start │');
  });

  it('stays code when it cannot be drawn, and in a thought', () => {
    expect(render(fence.replace('End]', 'End] ~~~ C'))).toContain('A[Start] --> B[End] ~~~ C');
    expect(stripAnsi(renderReasoningMarkdown(fence, 60))).toContain('A[Start] --> B[End]');
  });
});
