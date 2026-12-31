import { parseDiagram, type DiagramModel } from '../display/diagrams.js';
import { flowchartToText } from './flowcharttext.js';
import { sequenceToText } from './sequencetext.js';

// Mermaid diagrams as box-drawing text (#1511), from the model the web page's picture is drawn from.
// Whatever cannot be drawn without leaving something out is null, and its source is shown instead:
// a drawing that dropped a branch would be read as the whole diagram.

// Label widths to try, widest first: a label wraps only as far as the pane makes it.
const LABEL_WIDTHS = [48, 32, 24, 16, 12];

// A streaming reply is rendered again on every flush, its finished diagrams included.
const DRAWN_CACHE_SIZE = 16;
const drawnCache = new Map<string, string | null>();

export function diagramToText(source: string, width: number): string | null {
  const key = `${width}:${source}`;
  let text = drawnCache.get(key);
  if (text === undefined) {
    text = drawSource(source, width);
    if (drawnCache.size >= DRAWN_CACHE_SIZE) drawnCache.delete(drawnCache.keys().next().value!);
    drawnCache.set(key, text);
  }
  return text;
}

function drawSource(source: string, width: number): string | null {
  const model = parseDiagram(source);
  if (!model) return null;
  for (const labelWidth of LABEL_WIDTHS) {
    const rows = drawModel(model, width, labelWidth);
    if (rows === 'undrawable') return null;
    if (rows) return rows.join('\n');
  }
  return null;
}

function drawModel(
  model: DiagramModel,
  width: number,
  labelWidth: number,
): string[] | 'undrawable' | null {
  switch (model.type) {
    case 'flowchart':
      return flowchartToText(model, width, labelWidth);
    case 'sequence':
      return sequenceToText(model, width, labelWidth);
  }
}
