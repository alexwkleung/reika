import {
  LAUNCH_FLAGS_USAGE,
  RESUME_USAGE,
  readLaunchFlag,
  type LaunchFlags,
} from '../launchflags.js';

// Apart from command.ts, which loads config.ts: the flags have to be applied before that.

export type WebArgs = LaunchFlags & { port: number; window: boolean; help: boolean };

export const WEB_USAGE = `usage: reika web [--port <n>] [--window] ...   serve the agent to a browser tab on this machine (experimental)

  --port <n>            listen on this port (default: a free one)
  --window              open it in an app window (Chrome, Edge, Brave or Chromium); closing the
                        window stops reika. Without one of those, a tab in the default browser
${RESUME_USAGE}
${LAUNCH_FLAGS_USAGE}
  -h, --help            show this

Prints a link that works once and for ten minutes; open it in a browser. Press Enter for a new
link (a second tab, or after it expires). ctrl-c stops the server.`;

// Null unless the first word is `web`, so every other command line falls through to the TUI and
// headless parsers. Throws on what it does not know, as parseCommandLine does.
export function parseWebArgs(argv: string[]): WebArgs | null {
  if (argv[0] !== 'web') return null;
  const args: WebArgs = { port: 0, window: false, help: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const taken = readLaunchFlag(argv, i, args);
    if (taken > 0) {
      i += taken - 1;
      continue;
    }
    if (a === '--port') {
      const value = argv[++i];
      const n = Number(value);
      if (value === undefined || !/^\d+$/.test(value) || !(n >= 1 && n <= 65535)) {
        throw new Error(`--port needs a whole number from 1 to 65535\n${WEB_USAGE}`);
      }
      args.port = n;
    } else if (a === '--window') {
      args.window = true;
    } else if (a === '-h' || a === '--help') {
      args.help = true;
    } else {
      throw new Error(`unexpected argument ${a}\n${WEB_USAGE}`);
    }
  }
  if (args.resume?.kind === 'pick') {
    throw new Error('reika web --resume needs a session id; the page lists sessions under History');
  }
  return args;
}
