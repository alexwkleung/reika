import { describe, expect, it } from 'vitest';
import { isDiagramFence } from './diagramfence.js';
import samples from './diagrams.corpus.json' with { type: 'json' };
import { parseDiagram } from './diagrams.js';

describe('isDiagramFence', () => {
  it('takes a closed mermaid fence only', () => {
    expect(isDiagramFence('mermaid', '```mermaid\ngraph TD\n```')).toBe(true);
    expect(isDiagramFence('Mermaid title', '~~~~Mermaid title\ngraph TD\n~~~~\n')).toBe(true);
    expect(isDiagramFence('mermaid', '```mermaid\ngraph TD')).toBe(false);
    expect(isDiagramFence('mermaid', '````mermaid\ngraph TD\n```')).toBe(false);
    expect(isDiagramFence('mermaid', '```mermaid')).toBe(false);
    expect(isDiagramFence('ts', '```ts\nx\n```')).toBe(false);
    expect(isDiagramFence(undefined, '```\nx\n```')).toBe(false);
  });
});

describe('parseDiagram', () => {
  it.each(samples)('reads the $name sample', ({ source, type }) => {
    expect(parseDiagram(source.join('\n'))?.type).toBe(type);
  });

  it.each([
    ['another type', 'pie\n  "a": 3'],
    ['a syntax error', 'flowchart TD\n  A[open --> B'],
    ['a flowchart with nothing in it', 'flowchart TD'],
    ['a sequence with nothing in it', 'sequenceDiagram'],
    ['too many edges', `flowchart TD\n${'A --> B\n'.repeat(501)}`],
    ['too long a source', `flowchart TD\n  A[${'x'.repeat(60_000)}]`],
    ['nothing', ''],
  ])('refuses %s', (_, source) => {
    expect(parseDiagram(source)).toBeNull();
  });
});
