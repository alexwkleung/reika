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

// A label as plain text, for a front end that cannot take Pele's drawn one: `<br>` is a line break,
// other tags and icon names go, and entities are read, both HTML's and the `#35;` Mermaid spells
// them with (which the parser hands over between two placeholders).
export function labelText(text: string, isMarkdown = false): string {
  const plain = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[a-z][^<>]*>/gi, '')
    .replace(/\bfa[a-z]?:fa-[\w-]+\s*/g, '')
    .replace(/ﬂ°°(\d+)¶ß/g, '&#$1;')
    .replace(/ﬂ°(\w+)¶ß/g, '&$1;')
    .replace(/&(?:#(\d{1,7})|(\w+));/g, (entity, code: string | undefined, name: string) =>
      code ? codePoint(Number(code), entity) : (ENTITIES[name] ?? entity),
    );
  return isMarkdown
    ? plain.replace(/(?<!\w)(\*\*|__|\*|_)(?=\S)(.+?)(?<=\S)\1(?!\w)/g, '$2')
    : plain;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function codePoint(code: number, otherwise: string): string {
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : otherwise;
}
