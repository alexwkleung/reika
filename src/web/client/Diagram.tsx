import { useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import './diagram.css';
import type { drawDiagram } from './diagramsvg.js';

type Renderer = { drawDiagram: typeof drawDiagram };

// Kept once loaded, so a diagram drawn again (a live reply being committed) has no frame as code.
let renderer: Renderer | null = null;

// Shrunk to fit no further than this, then scrolled: past it the labels are too small to read.
const MIN_SCALE = 0.6;

const pageVar = (name: string): string =>
  getComputedStyle(document.documentElement).getPropertyValue(name);

// A Mermaid block as a picture, with its source a click away. `code` is that source as a code
// block, and all there is until the renderer has loaded, or when it cannot draw the diagram.
export function Diagram({ source, code }: { source: string; code: ReactNode }) {
  const [draw, setDraw] = useState<Renderer | null>(renderer);
  const [url, setUrl] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);

  useEffect(() => {
    if (draw) return;
    let gone = false;
    import('./diagramsvg.js').then(
      loaded => {
        renderer = loaded;
        if (!gone) setDraw(loaded);
      },
      () => {}, // the server is gone: the code stays
    );
    return () => {
      gone = true;
    };
  }, [draw]);

  const drawn = useMemo(() => draw?.drawDiagram(source, pageVar) ?? null, [draw, source]);

  // An image, never markup in the page: scripts, links and outside resources in it are inert.
  useLayoutEffect(() => {
    if (!drawn || typeof URL.createObjectURL !== 'function') return;
    const made = URL.createObjectURL(new Blob([drawn.svg], { type: 'image/svg+xml' }));
    setUrl(made);
    return () => {
      setUrl(null);
      URL.revokeObjectURL(made);
    };
  }, [drawn]);

  if (!drawn || !url) return code;
  return (
    <div className="md-diagram">
      {showSource ? (
        code
      ) : (
        <div className="md-diagram-scroll">
          <img
            src={url}
            alt={`${drawn.type} diagram`}
            width={drawn.width}
            height={drawn.height}
            style={{ minWidth: Math.round(drawn.width * MIN_SCALE) }}
            onError={() => setUrl(null)}
          />
        </div>
      )}
      <button
        type="button"
        className="md-diagram-toggle"
        onClick={() => setShowSource(shown => !shown)}
      >
        {showSource ? 'Show diagram' : 'Show source'}
      </button>
    </div>
  );
}
