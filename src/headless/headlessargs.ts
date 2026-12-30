import {
  LAUNCH_FLAGS_USAGE,
  RESUME_USAGE,
  readLaunchFlag,
  type LaunchFlags,
} from '../launchflags.js';
import type { DefaultMode } from '../types.js';

// The command line (#52), kept apart from the runner so cli.tsx can decide which front-end to
// start without loading the agent loop for a TUI session or Ink for a headless one.

export type HeadlessMode = DefaultMode;

export type HeadlessArgs = LaunchFlags & {
  // Absent when `-p` was given bare: the prompt is then read from stdin, so a run can be piped.
  prompt?: string;
  // Print every message the turn appended as a JSON array instead of the final reply text.
  json: boolean;
  // Print as the turn runs: reply text as it is generated, or with --json one message per line as
  // each is committed.
  stream: boolean;
  // Write the transcript to the history dir, the way /save does.
  save: boolean;
  // Ask the dialogs the TUI would open — approvals, ask_user, the skill and pasted-link confirms —
  // on the controlling terminal instead of declining them (#872).
  interactive: boolean;
  help: boolean;
  version: boolean;
};

export const USAGE = `usage: reika                  start the interactive TUI in the current directory
       reika -p [prompt] ...   run one turn without the TUI and print the reply
       reika web [--port <n>]  serve the agent to a browser tab on this machine (experimental;
                               reika web -h for more)
       reika debug [<id>]      follow a running session's debug log from a second terminal
                               (reika debug -h for more)
       reika search "<query>"  web search results as text, with no model (reika search -h for more)
       reika fetch <url>       a page's readable text, with no model (reika fetch -h for more)

${RESUME_USAGE}; with no id, pick from a list
${LAUNCH_FLAGS_USAGE}

  -p, --prompt [text]   run one turn headless; reads stdin when no text is given
  --json                with -p: print the turn's messages as a JSON array instead of the reply text
  --stream              with -p: print as the turn runs, the reply as it is generated, tool calls
                        on stderr; with --json, one message per line (NDJSON) as each is committed
  --save                with -p: save the transcript to ~/.config/reika/history like /save
  -i, --interactive     with -p: ask approvals, ask_user and confirms on the terminal
                        instead of declining them (needs a terminal; stdin may still be piped)

  -v, --version         print the version
  -h, --help            show this

Configuration is read from the environment, then ./.env, then ~/.config/reika/.env; REIKA_MODEL
is required and REIKA_BASE_URL defaults to http://localhost:9931/v1.

With -p: a prompt starting with /<skill> runs that skill. Approvals follow REIKA_AUTO_APPROVE
(default 'safe'): with no prompt to fall back on, anything 'safe' would have asked about is
declined, and 'off' declines every edit and command. ask_user is never offered. With -i each of
those is asked instead, as a numbered menu on the terminal. Exit status: 0 on a reply, 1 on an
error, 2 when Reika stopped the turn itself (a loop, the round limit), 130 when interrupted.`;

// `headless` is null when the argv asks for no headless run, so the caller starts the TUI. --help
// and --version count as requests: both answer without starting either front-end. Throws on
// a flag it doesn't know: silently ignoring one would run the wrong turn with no way to notice.
export function parseCommandLine(argv: string[]): {
  launch: LaunchFlags;
  headless: HeadlessArgs | null;
} {
  const launch: LaunchFlags = {};
  const args: HeadlessArgs = {
    json: false,
    stream: false,
    save: false,
    interactive: false,
    help: false,
    version: false,
  };
  let headless = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const taken = readLaunchFlag(argv, i, launch);
    if (taken > 0) {
      i += taken - 1;
      continue;
    }
    if (a === '-p' || a === '--prompt') {
      headless = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        args.prompt = next;
        i++;
      }
    } else if (a === '--json') {
      args.json = true;
    } else if (a === '--stream') {
      args.stream = true;
    } else if (a === '--save') {
      args.save = true;
    } else if (a === '-i' || a === '--interactive') {
      args.interactive = true;
    } else if (a === '-h' || a === '--help') {
      args.help = true;
      headless = true;
    } else if (a === '-v' || a === '--version') {
      args.version = true;
      headless = true;
    } else if (a.startsWith('-')) {
      throw new Error(`unknown flag ${a}\n${USAGE}`);
    } else if (headless && args.prompt === undefined) {
      // `reika -p --json "text"` — a positional after the flags is still the prompt.
      args.prompt = a;
    } else if (!headless) {
      // A bare positional is a prompt that lost its -p. The usual way: a package manager eats the
      // flag — npm takes -p as its own and passes only the text through. pnpm forwards both, so no
      // separator is needed there, and it forwards a `--` literally, which arrives here as an
      // unknown flag.
      throw new Error(
        `unexpected argument ${a} — a prompt needs -p (pnpm run dev -p "…"; npm: npm run dev -- -p "…")\n${USAGE}`,
      );
    } else {
      throw new Error(`unexpected argument ${a}\n${USAGE}`);
    }
  }
  // A headless run always starts fresh; dropping the flag would answer without the history.
  if (headless && launch.resume) {
    throw new Error(`--continue and --resume do not work with -p\n${USAGE}`);
  }
  // The TUI reads none of these, so starting one would drop the flag without a word.
  const headlessOnly = (['json', 'stream', 'save', 'interactive'] as const).find(k => args[k]);
  if (!headless && headlessOnly) {
    throw new Error(`--${headlessOnly} applies to a headless run; add -p\n${USAGE}`);
  }
  return { launch, headless: headless ? { ...args, ...launch } : null };
}
