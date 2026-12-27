import { render } from 'ink';
import { exitAfterDrain } from '../drainexit.js';
import type { LaunchResume } from '../store/launchresume.js';
import { App } from './App.js';
import { createSyncedStdout } from './syncframe.js';

export function startTui(opts: { profile?: string; resume?: LaunchResume } = {}): void {
  let onLeave!: (work: Promise<unknown>) => void;
  const left = new Promise<unknown>(resolve => (onLeave = resolve));
  // Frames go out as one synchronized write each (#345) so a swapped-out process can't leave the
  // terminal painting a half-erased screen between Ink's writes.
  const app = render(
    <App onLeave={onLeave} launchProfile={opts.profile} launchResume={opts.resume} />,
    {
      exitOnCtrlC: false,
      stdout: createSyncedStdout(process.stdout),
    },
  );
  void exitOnceLeft(app.waitUntilExit(), left);
}

// Explicit, because waiting for the event loop to empty also waits for whatever is in flight: a
// startup probe on a model server that is still loading held the exit for up to two minutes.
export async function exitOnceLeft(
  unmounted: Promise<unknown>,
  left: Promise<unknown>,
  exit: (code: number) => Promise<void> | void = exitAfterDrain,
): Promise<void> {
  const code = await unmounted.then(
    () => 0,
    () => 1,
  );
  await left;
  await exit(code);
}
