import { useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  BLOOM_LINES,
  BLOOM_STYLES,
  BLOOM_TIMES,
  createFall,
  GRASS_RAMP,
  grassLean,
  mixRgb,
  pickOther,
  type BloomStyle,
  type Rgb,
} from '../../display/bloom.js';
import { ORCHID_RAMP } from '../../display/palette.js';
import './bloom.css';

// The easter egg over the foot of the transcript: a canvas for what moves, text for the line. An
// overlay that takes no pointer, so nothing in the page shifts or stops working under it.

// One column of the shared motion, and the rows its fall is spread over.
const COLUMN_PX = 8.5;
const AIR_ROWS = 8;
const GRASS_PX = 18;
const BLADE_GAP_PX = 4;
const MODIFIERS = ['Shift', 'Control', 'Alt', 'Meta'];

let lastStyle: BloomStyle | undefined;
let lastLine: string | undefined;

const css = (rgb: Rgb): string => `rgb(${rgb.join(' ')})`;

function drawPetal(
  ctx: CanvasRenderingContext2D,
  font: string,
  at: { x: number; y: number; angle: number; size: number; tilt: number; flower: boolean },
): void {
  ctx.save();
  ctx.translate(at.x, at.y);
  ctx.rotate(at.angle);
  if (at.flower) {
    ctx.font = `${at.size}px ${font}`;
    ctx.fillText('✿', 0, 0);
  } else {
    // A loose petal turning over as it falls: a leaf shape, narrowed by its tilt.
    const half = at.size / 2;
    const wide = half * 0.75 * Math.max(0.2, Math.abs(at.tilt));
    ctx.beginPath();
    ctx.moveTo(0, -half);
    ctx.quadraticCurveTo(wide * 1.6, 0, 0, half);
    ctx.quadraticCurveTo(-wide * 1.6, 0, 0, -half);
    ctx.fill();
  }
  ctx.restore();
}

// Returns the painter for one run, sized once: a resize mid-fall stretches it for a few seconds.
function createPainter(canvas: HTMLCanvasElement, line: HTMLElement, style: BloomStyle) {
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;
  const { width, height } = canvas.getBoundingClientRect();
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  ctx.scale(scale, scale);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineCap = 'round';
  const font = getComputedStyle(canvas).fontFamily;

  const fallAt = createFall({ width: width / COLUMN_PX, rows: AIR_ROWS, style });
  // Where the last petal comes to rest: the space the line leaves in front of its words.
  const rest = {
    x: COLUMN_PX,
    y:
      line.getBoundingClientRect().top - canvas.getBoundingClientRect().top + line.offsetHeight / 2,
  };
  const yOf = (row: number): number => ((row + 1) / AIR_ROWS) * rest.y;
  const blades = Array.from({ length: Math.ceil(width / BLADE_GAP_PX) }, (_, i) => ({
    x: (i + Math.random()) * BLADE_GAP_PX,
    tall: GRASS_PX * (0.35 + Math.random() * 0.65),
    color: css(mixRgb(GRASS_RAMP, Math.random())),
    grows: Math.random() * 0.4,
  }));

  return (t: number): void => {
    ctx.clearRect(0, 0, width, height);
    for (const b of blades) {
      const grown = Math.min(1, Math.max(0, (t - b.grows) / 0.4));
      if (grown === 0) continue;
      const tall = b.tall * grown;
      const tip = b.x + grassLean(style, t, b.x / COLUMN_PX) * tall * 0.35;
      ctx.strokeStyle = b.color;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(b.x, height);
      ctx.quadraticCurveTo(b.x, height - tall * 0.6, tip, height - tall);
      ctx.stroke();
    }
    const { petals, last } = fallAt(t);
    for (const p of petals) {
      ctx.fillStyle = css(mixRgb(ORCHID_RAMP, Math.min(1, Math.max(0, p.y / (AIR_ROWS - 1)))));
      ctx.globalAlpha = 0.55 + p.nearness * 0.45;
      drawPetal(ctx, font, {
        x: p.x * COLUMN_PX,
        y: yOf(p.y),
        angle: p.phase + Math.sin(t * 2 + p.phase) * 1.2,
        size: 6 + p.nearness * 11,
        tilt: Math.cos(t * 4 + p.phase),
        flower: p.nearness > 0.62,
      });
    }
    ctx.globalAlpha = 1;
    if (!last) return;
    const k = Math.min(1, t / BLOOM_TIMES.landed);
    ctx.fillStyle = css(mixRgb(ORCHID_RAMP, 0.25));
    drawPetal(ctx, font, {
      x: rest.x + last.x * COLUMN_PX,
      y: yOf(last.y),
      angle: (1 - k) * 4,
      size: 16,
      tilt: 1,
      flower: true,
    });
  };
}

export function Bloom({ onDone }: { onDone: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const [still] = useState(
    () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
  );
  const [picked] = useState(() => {
    lastStyle = pickOther(BLOOM_STYLES, lastStyle);
    lastLine = pickOther(BLOOM_LINES, lastLine);
    return { style: lastStyle, line: lastLine };
  });
  // Without motion there is no fall to wait for: only the line's own time on screen.
  const startsAt = still ? BLOOM_TIMES.landed : 0;

  useEffect(() => {
    const timer = setTimeout(onDone, (BLOOM_TIMES.over - startsAt) * 1000);
    return () => clearTimeout(timer);
  }, [onDone, startsAt]);

  // Any key ends it and still does its own work. The Enter that started it may not have reached
  // the document yet when this mounts, so a key pressed before then does not count.
  useEffect(() => {
    const mounted = performance.now();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.timeStamp < mounted || e.repeat || MODIFIERS.includes(e.key)) return;
      onDone();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [onDone]);

  useEffect(() => {
    if (still || !canvas.current || !words.current) return;
    const paint = createPainter(canvas.current, words.current, picked.style);
    if (!paint) return;
    const began = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      paint(Math.max(0, now - began) / 1000);
      frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [still, picked]);

  const { landed, typed, leaving, over } = BLOOM_TIMES;
  const times = {
    '--bloom-lands': `${landed - startsAt}s`,
    '--bloom-types': `${typed - landed}s`,
    '--bloom-leaves': `${leaving - startsAt}s`,
    '--bloom-goes': `${over - leaving}s`,
  } as CSSProperties;
  return (
    <div className="bloom" style={times}>
      {still ? null : <canvas ref={canvas} className="bloom-air" aria-hidden="true" />}
      <div ref={words} className="bloom-line">
        {still ? <span className="bloom-mark">✿</span> : null}
        <span className={still ? undefined : 'bloom-words'}>{picked.line}</span>
      </div>
    </div>
  );
}
