import type { DefaultMode } from '../types.js';

// The command line (#52), kept apart from the runner so cli.tsx can decide which front-end to
// start without loading the agent loop for a TUI session or Ink for a headless one.

export type HeadlessMode = DefaultMode | 'chat';

export type HeadlessArgs = {
  // Absent when `-p` was given bare: the prompt is then read from stdin, so a run can be piped.
  prompt?: string;
  mode?: HeadlessMode;
  profile?: string;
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

  -p, --prompt [text]   run one turn headless; reads stdin when no text is given
  --profile <name>      with -p: use this profile (outranks REIKA_MODEL and REIKA_MODE_MODELS)
  --mode <mode>         agent | plan | vibe | minimal | grind | chat (default: REIKA_DEFAULT_MODE, else agent)
  --json                print the turn's messages as a JSON array instead of the reply text
  --stream              print as the turn runs: the reply as it is generated, tool calls on
                        stderr; with --json, one message per line (NDJSON) as each is committed
  --save                save the transcript to ~/.config/reika/history like /save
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

const MODES: ReadonlySet<string> = new Set(['agent', 'plan', 'vibe', 'minimal', 'grind', 'chat']);

// Returns null when the argv holds no headless request, so the caller starts the TUI. --help and
// --version count as requests: both answer without starting either front-end. Throws on
// a flag it doesn't know: silently ignoring one would run the wrong turn with no way to notice.
export function parseHeadlessArgs(argv: string[]): HeadlessArgs | null {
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
    if (a === '-p' || a === '--prompt') {
      headless = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        args.prompt = next;
        i++;
      }
    } else if (a === '--mode') {
      const value = argv[++i];
      if (!value || !MODES.has(value)) {
        throw new Error(`--mode needs one of ${[...MODES].join(', ')}`);
      }
      args.mode = value as HeadlessMode;
    } else if (a === '--profile') {
      // A flag-shaped value is a missing name: taking it would swallow the -p or --json after it.
      const value = argv[++i];
      if (!value || value.startsWith('-')) throw new Error('--profile needs a profile name');
      args.profile = value;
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
  // The TUI does not read it, so starting one would drop the flag without a word.
  if (!headless && args.profile !== undefined) {
    throw new Error(`--profile applies to a headless run; add -p\n${USAGE}`);
  }
  if (!headless && args.interactive) {
    throw new Error(`--interactive applies to a headless run; add -p\n${USAGE}`);
  }
  return headless ? args : null;
}
