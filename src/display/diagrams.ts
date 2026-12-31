import { parse, register, type ParsedDiagramModel } from 'pele/core';
import flowchart from 'pele/diagrams/flowchart';
import sequence from 'pele/diagrams/sequence';

// The Mermaid diagrams Reika draws: the types registered here, and what parses as one. A front end
// draws from this model and never parses Mermaid itself, so the two cannot disagree on what a
// diagram says (#1511). Large, so load it only when a reply holds a diagram (diagramfence.ts).

register(flowchart, sequence);

export type DiagramModel = Extract<ParsedDiagramModel, { type: 'flowchart' | 'sequence' }>;

// Laid out on the page's main thread, and past this a drawing is a tangle: its source reads better.
const MAX_EDGES = 500;

// Null for another type, a syntax error, one past the size limits, or one with nothing in it.
export function parseDiagram(source: string): DiagramModel | null {
  try {
    const model = parse(source, { maxEdges: MAX_EDGES }) as DiagramModel;
    const size = model.type === 'flowchart' ? model.nodes.size : model.actors.size;
    return size > 0 ? model : null;
  } catch {
    return null;
  }
}
