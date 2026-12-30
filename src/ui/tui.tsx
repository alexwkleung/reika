import { render } from 'ink';
import { exitAfterDrain } from '../drainexit.js';
import type { LaunchResume } from '../store/launchresume.js';
import { App } from './App.js';
import { createSyncedStdout } from './syncframe.js';
import { theme, themeChalk } from './theme.js';

export function startTui(opts: { profile?: string; resume?: LaunchResume } = {}): void {
  let resumeWith: string | null = null;
  let onLeave!: (work: Promise<unknown>, resume: string | null) => void;
  const left = new Promise<unknown>(resolve => {
    onLeave = (work, resume) => {
      resumeWith = resume;
      resolve(work);
    };
  });
  // Frames go out as one synchronized write each (#345) so a swapped-out process can't leave the
  // terminal painting a half-erased screen between Ink's writes.
  const app = render(
    <App onLeave={onLeave} launchProfile={opts.profile} launchResume={opts.resume} />,
    {
      exitOnCtrlC: false,
      stdout: createSyncedStdout(process.stdout),
    },
  );
  // Written once Ink has let go of the screen: its last frame leaves the input box and status bar
  // behind, so a line in the scrollback ends up above both.
  void exitOnceLeft(app.waitUntilExit(), left, code => {
    if (resumeWith) process.stdout.write(resumeLine(resumeWith));
    return exitAfterDrain(code);
  });
}

export function resumeLine(command: string): string {
  return `\n${themeChalk(theme.secondary)('Resume this session:')} ${command}\n`;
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
