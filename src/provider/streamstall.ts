export const STREAM_STALL_MS = 1000;

// A reply that went quiet part-way (#1355): a hosted API can hold its stream for seconds and then
// send the rest at once, which looks like a hang. Reports how long it has been quiet, once a second
// from the first full second, then 0 when output resumes or the reply ends.
export function trackStreamStall(report: (quietMs: number) => void): {
  heard: () => void;
  end: () => void;
} {
  let timer: NodeJS.Timeout | undefined;
  let quietMs = 0;
  const wait = (): void => {
    timer = setTimeout(() => {
      quietMs += STREAM_STALL_MS;
      wait();
      report(quietMs);
    }, STREAM_STALL_MS);
  };
  const end = (): void => {
    clearTimeout(timer);
    if (quietMs === 0) return;
    quietMs = 0;
    report(0);
  };
  return {
    heard() {
      end();
      wait();
    },
    end,
  };
}
