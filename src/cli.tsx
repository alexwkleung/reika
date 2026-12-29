#!/usr/bin/env node
import { sweepDebugLogs } from './debug.js';
import { exitAfterDrain } from './drainexit.js';
import { sweepStaleSpills } from './tools/_spill.js';
import { USAGE, parseCommandLine } from './headless/headlessargs.js';
import { applyLaunchFlags, type LaunchFlags } from './launchflags.js';
import { loadWithProductionReact } from './ui/reactbuild.js';
import { VERSION } from './version.js';
import { WEB_USAGE, parseWebArgs } from './web/webargs.js';

// Lowercase like the command: ps/top/Activity Monitor otherwise list every session as `node`, and
// pgrep/pkill match case-sensitively.
process.title = 'reika';

// Spill directories are removed on a normal exit, but SIGHUP (closing the terminal window),
// SIGTERM, SIGKILL and hard crashes never reach that handler (#224). The sweep is the cleanup
// path for those, and it belongs here rather than in a React effect: it is a property of the
// process starting, not of anything the UI mounts. Fire-and-forget — cleaning up after a session
// that is already gone must never delay first paint, and it fails open on its own.
void sweepStaleSpills();
// Debug-log retention (#761), the same shape: per-session logs past their age or size budget.
void sweepDebugLogs();

// Settled before a front end starts, so an unknown id is a plain error in the shell. Imported after
// the launch flags are applied: the session store reaches config.ts.
async function launchResume({ resume }: LaunchFlags) {
  if (!resume) return undefined;
  const { resolveLaunchResume } = await import('./store/launchresume.js');
  return resolveLaunchResume(resume, process.cwd()).catch((e: Error) => {
    process.stderr.write(`reika: ${e.message}\n`);
    process.exit(2);
  });
}

// `reika debug` (#1343) reads another session's log: no config, no model, no front end.
if (process.argv[2] === 'debug') {
  const { DEBUG_USAGE, parseDebugArgs, runDebug } = await import('./logview/command.js');
  let args;
  try {
    args = parseDebugArgs(process.argv.slice(2))!;
  } catch (e) {
    process.stderr.write(`reika: ${(e as Error).message}\n`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write(`${DEBUG_USAGE}\n`);
    await exitAfterDrain(0);
  }
  // `reika debug | head` closes the pipe early.
  process.stdout.on('error', () => process.exit(0));
  const code = await runDebug(args, {
    stdout: text => void process.stdout.write(text),
    stderr: text => void process.stderr.write(text),
    columns: () => process.stdout.columns ?? Number.POSITIVE_INFINITY,
    ask: process.stdin.isTTY
      ? async question => {
          const { createInterface } = await import('node:readline/promises');
          const rl = createInterface({ input: process.stdin, output: process.stderr });
          return rl.question(question).finally(() => rl.close());
        }
      : undefined,
  }).catch((e: Error) => {
    process.stderr.write(`reika: ${e.message}\n`);
    return 1;
  });
  await exitAfterDrain(code);
}

// `reika search` and `reika fetch` (#1427): the web with no model. Checked before headless for the
// same reason as `web`, and answer without a config, a model or a terminal.
if (process.argv[2] === 'search' || process.argv[2] === 'fetch') {
  const { EXIT, FETCH_USAGE, SEARCH_USAGE, parseSearchFetchCliArgs } =
    await import('./searchfetchcli/args.js');
  let args;
  try {
    args = parseSearchFetchCliArgs(process.argv.slice(2))!;
  } catch (e) {
    process.stderr.write(`reika: ${(e as Error).message}\n`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write(`${args.command === 'search' ? SEARCH_USAGE : FETCH_USAGE}\n`);
    await exitAfterDrain(0);
  }
  // `reika fetch <url> | head` closes the pipe early.
  process.stdout.on('error', () => process.exit(0));
  const { runFetch, runSearch } = await import('./searchfetchcli/command.js');
  const { terminalSafeWriter } = await import('./ui/termtext.js');
  const io = {
    stdout: terminalSafeWriter(process.stdout),
    stderr: terminalSafeWriter(process.stderr),
  };
  if (args.command === 'search') {
    // Default signal death skips the exit hook that closes Chrome, and that hook leaves a browser
    // with an open tab alone, so this run's tabs go first. A second signal exits at once.
    const { closeOwnTabs } = await import('./search/_chrome.js');
    let stopping = false;
    const stop = (code: number) => () => {
      if (stopping) process.exit(code);
      stopping = true;
      void closeOwnTabs().finally(() => process.exit(code));
    };
    process.on('SIGINT', stop(130));
    process.on('SIGTERM', stop(143));
  }
  const code = await (args.command === 'search' ? runSearch(args, io) : runFetch(args, io)).catch(
    (e: Error) => {
      io.stderr(`reika: ${e.message}\n`);
      return EXIT.failed;
    },
  );
  await exitAfterDrain(code);
}

// `reika web` (#584) is checked before headless, since its argv would read as a stray positional to the
// headless parser. Lazily imported like the others, and Ink-free.
let web = null;
if (process.argv[2] === 'web') {
  try {
    web = parseWebArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`reika: ${(e as Error).message}\n`);
    process.exit(2);
  }
}
if (web) {
  if (web.help) {
    process.stdout.write(`${WEB_USAGE}\n`);
    process.exit(0);
  }
  applyLaunchFlags(web, process.env);
  const resume = await launchResume(web);
  const { runWeb, terminalLink } = await import('./web/command.js');
  const { loadConfig } = await import('./config.js');
  const { loadLastState, saveLastState } = await import('./laststate.js');
  const run = await runWeb(web, {
    stdout: text => void process.stdout.write(text),
    stderr: text => void process.stderr.write(text),
    cwd: process.cwd(),
    loadConfig,
    loadLastState,
    saveLastState,
    resume,
  }).catch((e: Error) => {
    process.stderr.write(`reika: ${e.message}\n`);
    return 1;
  });
  if (typeof run === 'number') process.exit(run);
  // Unlike the TUI (#224), nothing here owns ctrl-c, and default signal death skips the exit hooks
  // that end MCP servers and a running bash group, so the orderly shutdown runs first.
  let signalled = false;
  const onSignal = (code: number) => () => {
    if (signalled) process.exit(code);
    signalled = true;
    void run.shutdown(code);
  };
  // Enter prints a fresh link: the first one works once, and a second tab needs its own.
  if (process.stdin.isTTY) {
    process.stdin.on('data', () => {
      process.stdout.write(`\n  ${terminalLink(run.newLink())}\n\n`);
    });
    // Not a reason to stay alive once the server has shut down.
    process.stdin.unref();
  }
  process.on('SIGINT', onSignal(130));
  process.on('SIGTERM', onSignal(143));
  process.exit(await run.done);
}

// Both front-ends are imported lazily: the headless path (#52) never loads Ink, and the TUI
// never loads the headless runner.
let commandLine;
try {
  commandLine = parseCommandLine(process.argv.slice(2));
} catch (e) {
  process.stderr.write(`reika: ${(e as Error).message}\n`);
  process.exit(2);
}

const { headless, launch } = commandLine;

// Answered before either front-end loads, so neither needs a model, a config or a terminal — the
// shape a package manager's install check runs them in.
if (headless?.version) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}
if (headless?.help) {
  process.stdout.write(`${USAGE}\n`);
  await exitAfterDrain(0);
}

applyLaunchFlags(launch, process.env);
if (headless) {
  const { runHeadless } = await import('./headless/headless.js');
  const { terminalSafeWriter } = await import('./ui/termtext.js');
  const code = await runHeadless(headless, {
    stdout: terminalSafeWriter(process.stdout),
    stderr: terminalSafeWriter(process.stderr),
    readStdin: async () => {
      if (process.stdin.isTTY) {
        process.stderr.write(`reika: -p needs a prompt or piped stdin\n${USAGE}\n`);
        return '';
      }
      let text = '';
      for await (const chunk of process.stdin) text += chunk;
      return text;
    },
  }).catch((e: Error) => {
    // Anything that fails before the turn starts (config, bootstrap, an unknown /skill) — the
    // turn's own failures are already reported inside.
    process.stderr.write(`reika: ${e.message}\n`);
    return 1;
  });
  await exitAfterDrain(code);
} else {
  const resume = await launchResume(launch);
  const { startTui } = await loadWithProductionReact(() => import('./ui/tui.js'));
  startTui({ profile: launch.profile, resume });
}
