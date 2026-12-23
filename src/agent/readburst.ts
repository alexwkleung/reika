import { traceReadPath } from './bashread.js';
import type { LoopingRead } from './readtrace.js';

// EXPERIMENT (`REIKA_READ_BURST=1`, default off): qwen4 on a tight window works a read burst into an
// edit — reads before an edit: median 2, p75 5, p90 13; the edited file is the last read in 71%.
// Withdrawal refused every inspection call while one region repeated, which blocked the fresh reads
// the next edit needed (blocked once in 124 qwen4 sessions, on a fresh region after an edit had
// landed). This keeps the pause to the region that repeated and leaves the burst's new reads
// allowed. Read per call so a test can toggle it.
export function readBurstEnabled(): boolean {
  return process.env.REIKA_READ_BURST === '1';
}

// Whether a withdrawal in force refuses this inspection call. With a named region, only that
// region is paused — its file at the same start line, or every slice for a coverage-depth loop. A
// fresh file or a range not read before is allowed so a read burst can reach the edit it exists
// for. With no named region (a reasoning loop) the whole inspection set stays paused as before.
export function refusesInspectionCall(o: {
  name: string;
  args: Record<string, unknown>;
  cwd: string;
  looping: readonly LoopingRead[];
  depthPaths: ReadonlySet<string>;
}): boolean {
  if (o.looping.length === 0 && o.depthPaths.size === 0) return true;
  const loopsPath = (path: string) =>
    o.depthPaths.has(path) || o.looping.some(l => l.path === path);
  switch (o.name) {
    case 'read': {
      if (typeof o.args.path !== 'string') return false;
      const path = traceReadPath(o.cwd, o.args.path);
      if (o.depthPaths.has(path)) return true;
      const raw = Number(o.args.offset ?? 1);
      const offset = Number.isFinite(raw) ? Math.max(1, Math.trunc(raw)) : 1;
      return o.looping.some(l => l.path === path && l.offset === offset);
    }
    case 'bash': {
      const command = String(o.args.command ?? '');
      return (
        [...o.depthPaths].some(path => command.includes(path)) ||
        o.looping.some(l => command.includes(l.path))
      );
    }
    case 'grep': {
      const path =
        typeof o.args.path === 'string' && o.args.path
          ? traceReadPath(o.cwd, o.args.path)
          : undefined;
      return path !== undefined && loopsPath(path);
    }
    default:
      // glob/list name files or list paths; they are not the region read that repeated.
      return false;
  }
}

// The paused regions in one place, rendered like buildAgentLoopLedger names them.
export function loopingRegionsLabel(looping: readonly LoopingRead[]): string {
  return looping
    .slice(0, 8)
    .map(l => (l.offset > 1 ? `${l.path}:L${l.offset}` : l.path))
    .join(', ');
}

// Appended to a read let through while inspection is withdrawn: it is the burst's next region, not
// the repeat, so say so and point at the edit it exists for.
export const READ_BURST_EDIT_NOTE =
  '(reika: this read was allowed because it is not the region that repeated. Make the edit you ' +
  'read these lines for now, using them; an edit to an existing file lifts the pause.)';

// Same contract for a live repeat: the lines are still in context, so say so and steer to the edit
// instead of the generic "page elsewhere". A re-read after a trim is the model doubting whether
// its copy survived; the harness knows whether it did (qwen4 re-read a live range defensively 42
// times, and a common next move was another read).
export function liveRepeatNote(count: number, summary: string): string {
  return (
    `(reika: you have re-read this same range ${count} times this turn (${summary}) — those lines ` +
    'are still in your context from an earlier read; they were not dropped. If this copy arrived ' +
    'with its middle omitted, read a range small enough to arrive whole (the omission marker says ' +
    'how many lines fit). Otherwise make the edit those lines are for now, using them; do not ' +
    're-read this range again.)'
  );
}
