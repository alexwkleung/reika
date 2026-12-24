#!/usr/bin/env tsx
// What the live stream's frame cadence actually was, off a REIKA_DEBUG_FRAMES log — the instrument for the
// two questions the flush changes raise, both of which are per-frame timing questions that only a
// pty run on a real engine can answer:
//
//   - Is the cadence even? `gap` is the milliseconds between painted frames, `cost` how long the
//     frame took from the flush publishing it to reaching the terminal. Both are stamped when the
//     frame is written, so they are what the terminal saw: an even grid means `gap` sits on
//     STREAM_FLUSH_MS (33ms) whatever `cost` is; a `gap` that tracks `cost` is the old trailing
//     timer, where the paint paid for itself out of the cadence, and a `cost` that jumps to ~32ms
//     is a frame Ink deferred to its trailing edge because something else repainted first.
//   - Is anything held back? `lag` is how long the oldest text a frame drew had been waiting when
//     the flush published it: ~0ms on a slow model (the grid had already elapsed), bounded by the
//     cadence on a fast one. Add `cost` to get the wait the reader sees.
//
// Usage (on logs from runs with REIKA_DEBUG=1 REIKA_DEBUG_FRAMES=1):
//   npx tsx evals/streamframe-report.ts ~/.config/reika/logs/latest.log
//   npx tsx evals/streamframe-report.ts before.log after.log
//
// Each arm needs one `stream-frame` line per painted frame, and a log with none says so rather than
// reporting zeros: a build that predates the line must not read as an arm with a perfect cadence.
import { readFileSync } from 'node:fs';

type Frame = { gap: number | null; cost: number; lag: number; chars: number };

const NUM = (s: string, key: string): number => {
  const m = new RegExp(`${key}=(-?\\d+)`).exec(s);
  return m ? Number(m[1]) : 0;
};

// A burst ends where the stream itself paused: a gap long past any cadence is the model thinking
// or a tool running, not a frame the flush was late to paint.
const BURST_GAP_MS = 500;

// A frame that arrived noticeably late against the 33ms grid (STREAM_FLUSH_MS, src/ui/liveview.ts):
// the count that says whether the cadence held or hitchhiked on the paint cost.
const LATE_FRAME_MS = 50;

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[i]!;
}

function parse(path: string): { frames: Frame[]; bursts: number } {
  const frames: Frame[] = [];
  let bursts = 0;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.includes('stream-frame ')) continue;
    const gapField = /gap=(\?|\d+)/.exec(line)?.[1] ?? '?';
    const frame: Frame = {
      gap: gapField === '?' ? null : Number(gapField),
      cost: NUM(line, 'cost'),
      lag: NUM(line, 'lag'),
      chars: NUM(line, 'chars'),
    };
    frames.push(frame);
    if (frame.gap === null || frame.gap > BURST_GAP_MS) bursts++;
  }
  return { frames, bursts };
}

function report(label: string, path: string): { frames: Frame[] } {
  const r = parse(path);
  console.log(`\n=== ${label} (${path}) — ${r.frames.length} frames in ${r.bursts} bursts`);
  if (r.frames.length === 0) {
    console.log(
      '  no stream-frame lines; was REIKA_DEBUG_FRAMES=1 set beside REIKA_DEBUG, and does this build log the cadence?',
    );
    return r;
  }
  const measured = r.frames.filter(f => f.gap !== null) as (Frame & { gap: number })[];
  const gaps = measured.map(f => f.gap).sort((a, b) => a - b);
  const costs = r.frames.map(f => f.cost).sort((a, b) => a - b);
  const lags = r.frames.map(f => f.lag).sort((a, b) => a - b);
  const chars = r.frames.reduce((n, f) => n + f.chars, 0);
  console.log('           median   p95');
  console.log(
    `  gap(ms)  ${String(pct(gaps, 0.5)).padStart(6)}  ${String(pct(gaps, 0.95)).padStart(6)}`,
  );
  console.log(
    `  cost(ms) ${String(pct(costs, 0.5)).padStart(6)}  ${String(pct(costs, 0.95)).padStart(6)}`,
  );
  console.log(
    `  lag(ms)  ${String(pct(lags, 0.5)).padStart(6)}  ${String(pct(lags, 0.95)).padStart(6)}`,
  );
  console.log(
    `  chars/frame: ${(chars / r.frames.length).toFixed(1)}  ` +
      `frames >${LATE_FRAME_MS}ms: ${measured.filter(f => f.gap > LATE_FRAME_MS).length}/${measured.length}`,
  );
  return r;
}

const [a, b] = process.argv.slice(2);
if (!a) {
  console.error('usage: tsx evals/streamframe-report.ts <log> [<log-to-compare>]');
  process.exit(1);
}
const first = report(b ? 'arm A' : 'log', a);
if (b) {
  const second = report('arm B', b);
  // A comparison between an arm that logs nothing and one that does is not a comparison.
  console.log('\n=== arm validity');
  if (first.frames.length === 0 || second.frames.length === 0) {
    const which = first.frames.length === 0 ? 'A' : 'B';
    console.log(
      `  STOP: arm ${which} has no stream-frame lines — either the build predates the line or\n` +
        '  REIKA_DEBUG_FRAMES=1 was not set beside REIKA_DEBUG. Not an A/B.',
    );
  } else {
    console.log('  both arms logged frames.');
  }
}
