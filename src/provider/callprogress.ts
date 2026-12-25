import type { ToolCallProgress } from '../types.js';

export const CALL_PROGRESS_EVERY_MS = 1000;

// The call a reply is writing (#1367 follow-up). Its arguments are drawn nowhere until it commits,
// so a long one looks like a hang. Reported once a second, the first time after a full second: a
// quick call paints nothing.
export function trackCallProgress(
  report: (progress: ToolCallProgress | undefined) => void,
  now: () => number = Date.now,
): { add: (name: string, chars: number) => void; end: () => void } {
  let lastAt: number | undefined;
  let shown = false;
  return {
    add(name, chars) {
      const at = now();
      lastAt ??= at;
      if (!name || at - lastAt < CALL_PROGRESS_EVERY_MS) return;
      lastAt = at;
      shown = true;
      report({ name, chars });
    },
    end() {
      if (shown) report(undefined);
      shown = false;
    },
  };
}
