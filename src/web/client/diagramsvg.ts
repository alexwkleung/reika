import { render } from 'pele/core';
import { parseDiagram } from '../../display/diagrams.js';

// Built as its own file (scripts/build-web.mjs) and fetched for the first diagram: Pele is a third
// of the page's script again, and most conversations hold no diagram.

export type DrawnDiagram = { type: string; svg: string; width: number; height: number };

// Pele's colours by the page's own variables. The SVG is shown as an image, which the page's
// styles do not reach, so the values are written into it.
const COLOURS: [pele: string, page: string][] = [
  ['bg', '--reika-code-bg'],
  ['fg', '--reika-text'],
  ['muted', '--reika-secondary'],
  ['line', '--reika-secondary'],
  ['surface', '--reika-control-focus-bg'],
  ['surface-alt', '--reika-rule'],
  ['border', '--reika-muted'],
  ['accent', '--reika-accent'],
];

export function drawDiagram(
  source: string,
  pageVar: (name: string) => string,
): DrawnDiagram | null {
  const model = parseDiagram(source);
  if (!model) return null;
  try {
    const { svg, width, height } = render(model, {
      fontFamily: 'system-ui, sans-serif',
      links: false,
      images: false,
    });
    const vars = COLOURS.map(([pele, page]) => [pele, pageVar(page).trim()])
      .filter(([, value]) => /^#[0-9a-f]{3,8}$/i.test(value!))
      .map(([pele, value]) => `--pele-${pele}:${value};`)
      .join('');
    return { type: model.type, svg: svg.replace(' style="', ` style="${vars}`), width, height };
  } catch {
    return null;
  }
}
