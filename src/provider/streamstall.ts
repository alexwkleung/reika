export const STREAM_STALL_MS = 1000;

// A reply that went quiet part-way (#1355): a hosted API can hold its stream for seconds and then
// send the rest at once, which looks like a hang. Reports how long it has been quiet, once a second
// from the first full second, then 0 when output resumes or the reply ends. `noDataMs` counts from the
// last bytes of any kind: a router's keep-alives carry no output but prove the connection (#1410).
export function trackStreamStall(report: (quietMs: number, noDataMs: number) => void): {
  heard: () => void;
  bytes: () => void;
  end: () => void;
} {
  let timer: NodeJS.Timeout | undefined;
  let quietMs = 0;
  let noDataMs = 0;
  let gotBytes = false;
  const wait = (): void => {
    timer = setTimeout(() => {
      quietMs += STREAM_STALL_MS;
      noDataMs = gotBytes ? 0 : noDataMs + STREAM_STALL_MS;
      gotBytes = false;
      wait();
      report(quietMs, noDataMs);
    }, STREAM_STALL_MS);
  };
  const end = (): void => {
    clearTimeout(timer);
    noDataMs = 0;
    gotBytes = false;
    if (quietMs === 0) return;
    quietMs = 0;
    report(0, 0);
  };
  return {
    heard() {
      end();
      wait();
    },
    bytes() {
      gotBytes = true;
    },
    end,
  };
}
