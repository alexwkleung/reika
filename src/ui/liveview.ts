import { useCallback, useEffect, useRef, useState } from 'react';
import type { Controller, LiveTurn } from '../controller.js';
import type { LiveUsage } from '../agent/liveusage.js';
import type { Usage } from '../types.js';
import { prefillLabel } from '../display/format.js';
import { debugFramesEnabled, debugLog } from '../debug.js';
import { lastFrameAtMs, onNextFrame } from './syncframe.js';

// The TUI's view of the controller's live turn (#584): the state and its clearing rules are the
// controller's; what is left here is display timing.

// Streamed text repaints at most this often: a frame every 33ms while text is arriving, ~30fps.
// Was 50ms (~20fps), which on a fast engine left 6–8 tokens per frame — the stream arrived in
// visible clumps. The grid is a deadline rather than a gap (below), so a frame that is expensive to
// build and paint has its overshoot paid back over the frames after it instead of pushing the whole
// cadence out, and what a frame costs is paid out of the interval it opens.
export const STREAM_FLUSH_MS = 33;

// Ink throttles its one render path to this: `throttle(this.onRender, 32, {leading: true,
// trailing: true})` in ink/build/ink.js. A publish inside that window is deferred to the trailing
// edge — the frame lands up to a full slot late, and the slot after it then paints a millisecond
// behind. Nothing else that repaints on its own clock (the Working spinner every 80ms, the cursor
// blink every 530ms) can be re-timed from here, so the flush checks when a frame last reached the
// terminal before it publishes, and waits the window out instead of walking into it.
export const INK_RENDER_WINDOW_MS = 32;

// A repaint that keeps landing in the window (an animation faster than the window itself) must not
// starve the stream: after this many deferrals the frame is published regardless, and Ink decides.
export const MAX_FLUSH_DEFERRALS = 2;

// How long the "Typechecking" indicator lingers after a check settles, so a sub-second warm check
// still reads. Long enough to perceive, short enough not to imply the check is still running.
export const TYPECHECK_LINGER_MS = 650;

// The estimate rides beside the view rather than in it: it moves on the clock tick, not per report.
export type LiveView = Omit<LiveTurn, 'usage'>;

// The estimate for the request in flight (#925), with the session total it was taken against: it
// is drawn only beside that total, since the real count reaches App through the snapshot.
export type ShownUsage = { usage: LiveUsage; base: Usage } | null;

export type LiveViewHandle = {
  view: LiveView;
  usage: ShownUsage;
  // Takes the latest estimate; App's one-second tick calls it.
  tick(): void;
  // When streamed output last arrived, for the dialog hold's ease.
  lastOutputAtRef: { readonly current: number };
};

// Text a `live` change carries is shown at once only when it does not continue what is shown: a
// clear or a reset. A continuation waits for the flush.
export function textToShow(shown: string, next: string): string {
  return next.startsWith(shown) ? shown : next;
}

// Same rule for the tool block, plus a block under another name, which replaces the old one now.
// A first block over nothing shown waits for the flush like any other output.
export function toolToShow(shown: LiveTurn['tool'], next: LiveTurn['tool']): LiveTurn['tool'] {
  if (next === null) return null;
  if (shown === null) return null;
  if (shown.name !== next.name) return next;
  return next.output.startsWith(shown.output) ? shown : next;
}

// A tool block the controller started since it was last seen: output, though no delta says so.
export function startsToolBlock(seen: LiveTurn['tool'], next: LiveTurn['tool']): boolean {
  return next !== null && (seen === null || seen.name !== next.name);
}

// The view a `live` change publishes: every non-text field from the controller, the text by the
// rules above. `typechecking` is the lingered value, which the caller owns.
export function viewForLiveChange(
  shown: LiveView,
  next: LiveTurn,
  running: LiveTurn['pending'],
  typechecking: boolean,
): LiveView {
  const { usage: _estimate, ...rest } = next;
  return {
    ...rest,
    pending: running,
    typechecking,
    content: textToShow(shown.content, next.content),
    reasoning: textToShow(shown.reasoning, next.reasoning),
    tool: toolToShow(shown.tool, next.tool),
  };
}

// The view a flush publishes: the controller's text as it stands.
export function viewForFlush(shown: LiveView, next: LiveTurn): LiveView {
  return { ...shown, content: next.content, reasoning: next.reasoning, tool: next.tool };
}

export function sameView(a: LiveView, b: LiveView): boolean {
  const keys = Object.keys(a) as (keyof LiveView)[];
  return keys.every(k => a[k] === b[k]);
}

// A round's first estimate is shown at once, so ↑ moves as the request goes out; later ones wait for
// the tick. A clear waits too: the real count or the next tick drops it.
export function showsEstimateAtOnce(
  reported: LiveUsage | null,
  next: LiveUsage | null,
): next is LiveUsage {
  return next !== null && reported === null;
}

// The controller resets the phase to null at a turn's end and sets it at the next start, in the same
// change that clears the stream, so these edges land where the turn hooks used to.
export function crossesTurnEdge(seen: LiveTurn['phase'], next: LiveTurn['phase']): boolean {
  return (seen === null) !== (next === null);
}

// Characters the frame actually paints: how much each channel grew past what was on screen, or the
// whole of a channel that was replaced (a clear, a new round). What the `stream-frame` line counts.
export function paintedChars(shown: LiveView, next: LiveView): number {
  const grew = (was: string, now: string): number =>
    now.startsWith(was) ? now.length - was.length : now.length;
  return (
    grew(shown.content, next.content) +
    grew(shown.reasoning, next.reasoning) +
    (next.tool ? grew(shown.tool?.output ?? '', next.tool.output) : 0)
  );
}

function initialView(controller: Controller): LiveView {
  const { usage: _estimate, ...rest } = controller.live;
  return { ...rest, pending: controller.runningCall };
}

export function useLiveView(controller: Controller): LiveViewHandle {
  const [view, setView] = useState<LiveView>(() => initialView(controller));
  const [usage, setUsage] = useState<ShownUsage>(null);
  const shownRef = useRef(view);
  const lastOutputAtRef = useRef(0);
  const flushTimerRef = useRef<NodeJS.Timeout | null>(null);
  // The next frame's deadline on the grid, not the gap since the last frame: a frame that fires 2ms
  // late leaves the next one 31ms away, so the overshoot is paid back rather than accumulating.
  const nextFlushAtRef = useRef(0);
  // Measurement only (the `stream-frame` line, REIKA_DEBUG_FRAMES): when the last frame was
  // painted, and the arrival of the oldest text no frame has drawn yet — the two numbers that say
  // whether the cadence is even and whether anything is being held back.
  const lastPaintedAtRef = useRef<number | null>(null);
  const firstPendingAtRef = useRef<number | null>(null);
  const hideTimerRef = useRef<NodeJS.Timeout | null>(null);
  const typecheckShownRef = useRef(view.typechecking);
  const seenRef = useRef<LiveTurn>(controller.live);

  useEffect(() => {
    const publish = (next: LiveView): boolean => {
      if (sameView(shownRef.current, next)) return false;
      shownRef.current = next;
      setView(next);
      return true;
    };
    const cancelHide = (): boolean => {
      if (hideTimerRef.current === null) return false;
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
      return true;
    };
    // A frame that keeps landing inside Ink's window would be deferred forever, so the guard gives
    // up after this many waits and lets Ink place the frame.
    let deferrals = 0;
    // Debug lines waiting on their frame to reach the terminal, so unmount can drop them.
    const pendingLogs = new Set<() => void>();
    // How long until the next frame may be published: the earlier of the grid deadline and the
    // moment Ink's render window clears, or 0 when both have already passed. A delta arriving after
    // the grid has elapsed — a slow model, a stalled stream that just resumed — waits 0ms, so
    // nothing is ever held back longer than the cadence.
    const flushWait = (now: number): number => {
      let due = Math.max(now, nextFlushAtRef.current);
      const painted = lastFrameAtMs();
      if (painted > 0) due = Math.max(due, painted + INK_RENDER_WINDOW_MS);
      return Math.max(0, due - now);
    };
    const scheduleFlush = (): void => {
      if (flushTimerRef.current !== null) return;
      flushTimerRef.current = setTimeout(flush, flushWait(Date.now()));
    };
    function flush(): void {
      flushTimerRef.current = null;
      const now = Date.now();
      // Something repainted between the timer being armed and it firing — the spinner ticks every
      // 80ms, the cursor blinks every 530ms — so publishing now would be deferred by Ink to its
      // trailing edge instead of painting. Wait for the window to clear.
      const lastPaint = lastFrameAtMs();
      if (lastPaint + INK_RENDER_WINDOW_MS > now && deferrals < MAX_FLUSH_DEFERRALS) {
        deferrals++;
        scheduleFlush();
        return;
      }
      deferrals = 0;
      const started = now;
      // The deadline advances by a slot from where it was, not from this frame's own arrival, so a
      // late timer is paid back over the next frames. A stall — the deadline a whole slot behind —
      // re-anchors here instead, or the stream would burst frames to catch up after it.
      const slot = nextFlushAtRef.current + STREAM_FLUSH_MS;
      nextFlushAtRef.current = slot <= started ? started + STREAM_FLUSH_MS : slot;
      const shown = shownRef.current;
      const next = viewForFlush(shown, controller.live);
      const pending = firstPendingAtRef.current;
      firstPendingAtRef.current = null;
      // Measurement: the cadence this terminal actually saw — `gap` is paint to paint, `cost` what
      // it took from publishing to reaching the screen, `lag` how long the oldest text this frame
      // drew had been waiting (0ms on a slow model, ≤STREAM_FLUSH_MS on a fast one, plus at most
      // MAX_FLUSH_DEFERRALS windows when something else was repainting), and `chars` how many
      // characters the frame carried. Read it to compare the flush settings on a real stream rather
      // than trusting the arithmetic; nothing branches on it.
      //
      // Watched from before the publish, not after: a legacy root commits a setState synchronously,
      // and the unbatched writer (`REIKA_SYNC_OUTPUT=0`) writes inside that commit, so a watcher
      // registered afterwards misses this frame and reports the next one's paint — a `cost` of a
      // full cadence, which is what the report reads as a frame Ink deferred. Logged when the frame
      // reaches the terminal, not here: the batched publish only schedules React's render, and Ink
      // writes afterwards — a window later if it had to defer.
      const logging = debugFramesEnabled();
      const lag = pending === null ? 0 : started - pending;
      const chars = logging ? paintedChars(shown, next) : 0;
      let cancel: (() => void) | null = null;
      if (logging) {
        cancel = onNextFrame(at => {
          if (cancel) pendingLogs.delete(cancel);
          const was = lastPaintedAtRef.current;
          debugLog(
            `stream-frame gap=${was === null ? '?' : at - was} cost=${at - started}` +
              ` lag=${lag} chars=${chars}`,
          );
          lastPaintedAtRef.current = at;
        });
        pendingLogs.add(cancel);
      }
      const painted = publish(next);
      if (!painted && cancel) {
        // Nothing went to the terminal, so the watcher would otherwise claim the next repaint —
        // the spinner's, say — as this frame.
        cancel();
        pendingLogs.delete(cancel);
      }
    }
    // Output arrived: stamp it (the dialog hold's ease reads this) and note the oldest text no
    // frame has drawn yet, so the flush can say how long it waited.
    const noteOutput = (): void => {
      const at = Date.now();
      lastOutputAtRef.current = at;
      if (firstPendingAtRef.current === null) firstPendingAtRef.current = at;
      scheduleFlush();
    };
    // A check that starts shows at once; one that settles lingers, so a fast check still reads. A
    // new check cancels a pending hide, so back-to-back checks read as continuous.
    const followTypecheck = (was: boolean, now: boolean): void => {
      if (now === was) return;
      cancelHide();
      if (now) {
        typecheckShownRef.current = true;
        return;
      }
      hideTimerRef.current = setTimeout(() => {
        hideTimerRef.current = null;
        typecheckShownRef.current = false;
        publish({ ...shownRef.current, typechecking: false });
      }, TYPECHECK_LINGER_MS);
    };
    const unsubscribeLive = controller.subscribeLive(change => {
      // A delta needs nothing read: the text it carried is joined into `live` when the flush reads
      // it, so a fast stream pays one join per frame instead of one per token (controller.ts holds
      // the chunks for exactly this). Every field the rules below compare — phase, usage, the tool
      // block's name, `typechecking`, `promptProgress` — changes through a `live` change, so a
      // delta could never have moved one and the reference kept here is the one those rules want.
      if (change.type === 'delta') {
        noteOutput();
        return;
      }
      const seen = seenRef.current;
      const next = controller.live;
      seenRef.current = next;
      if (startsToolBlock(seen.tool, next.tool)) noteOutput();
      if (crossesTurnEdge(seen.phase, next.phase)) {
        // Un-lingered, and the estimate goes too: a request that threw never reported its count.
        cancelHide();
        typecheckShownRef.current = false;
        setUsage(null);
        if (next.phase === null && flushTimerRef.current !== null) {
          clearTimeout(flushTimerRef.current);
          flushTimerRef.current = null;
        }
      } else {
        followTypecheck(seen.typechecking, next.typechecking);
      }
      // The linger keeps a finished check on screen; a prefill worth naming — or a rate-limit wait,
      // which is a wait with a clock — is the newer fact, and holding it back made its label land
      // late (#914). A check still running keeps its label.
      const progressed = next.promptProgress !== seen.promptProgress;
      const waiting = next.rateLimitWait > 0 && next.rateLimitWait !== seen.rateLimitWait;
      if (
        ((progressed && prefillLabel(next.promptProgress ?? undefined)) || waiting) &&
        cancelHide()
      ) {
        typecheckShownRef.current = false;
      }
      if (showsEstimateAtOnce(seen.usage, next.usage)) {
        setUsage({ usage: next.usage, base: controller.getSnapshot().usage });
      }
      publish(
        viewForLiveChange(
          shownRef.current,
          next,
          controller.runningCall,
          typecheckShownRef.current,
        ),
      );
    });
    return () => {
      unsubscribeLive();
      cancelHide();
      for (const cancel of pendingLogs) cancel();
      pendingLogs.clear();
      if (flushTimerRef.current !== null) clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    };
  }, [controller]);

  const tick = useCallback(() => {
    const estimate = controller.live.usage;
    setUsage(estimate ? { usage: estimate, base: controller.getSnapshot().usage } : null);
  }, [controller]);

  return { view, usage, tick, lastOutputAtRef };
}
