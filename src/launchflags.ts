import type { DefaultMode } from './types.js';

// Launch flags the front ends share. All but --profile and the resume pair spell an env var. Must not
// import config.ts, whose first import records which keys were set at launch.

// Which saved session to open on; `pick` is a bare --resume.
export type ResumeRequest = { kind: 'latest' } | { kind: 'pick' } | { kind: 'id'; id: string };

export type LaunchFlags = {
  yolo?: boolean;
  noSandbox?: boolean;
  mode?: DefaultMode;
  profile?: string;
  resume?: ResumeRequest;
};

export const RESUME_USAGE = `  -c, --continue        reopen this project's latest session
  -r, --resume [id]     reopen that session (the id is printed on exit)`;

export const LAUNCH_FLAGS_USAGE = `  --mode <mode>         agent | plan | vibe | minimal | grind | chat | basic (default: the last
                        session's; with -p, REIKA_DEFAULT_MODE, else agent)
  --profile <name>      use this profile (outranks REIKA_MODEL and REIKA_MODE_MODELS)
  --yolo, --bypass      run everything without asking (REIKA_AUTO_APPROVE=bypass); the sandbox
                        stays on, so installs and git push still fail
  --no-sandbox          run shell commands outside the sandbox (REIKA_SANDBOX=0)`;

const MODES: ReadonlySet<string> = new Set<DefaultMode>([
  'agent',
  'plan',
  'vibe',
  'minimal',
  'grind',
  'chat',
  'basic',
]);

// How many arguments the flag at `i` took, 0 when it is not a launch flag.
export function readLaunchFlag(argv: string[], i: number, flags: LaunchFlags): number {
  const value = argv[i + 1];
  switch (argv[i]) {
    case '--yolo':
    case '--bypass':
      flags.yolo = true;
      return 1;
    case '--no-sandbox':
      flags.noSandbox = true;
      return 1;
    case '--mode':
      if (!value || !MODES.has(value)) {
        throw new Error(`--mode needs one of ${[...MODES].join(', ')}`);
      }
      flags.mode = value as DefaultMode;
      return 2;
    case '--profile':
      // A flag-shaped value is a missing name: taking it would swallow the -p or --json after it.
      if (!value || value.startsWith('-')) throw new Error('--profile needs a profile name');
      flags.profile = value;
      return 2;
    case '-c':
    case '--continue':
      setResume(flags, { kind: 'latest' });
      return 1;
    case '-r':
    case '--resume':
      if (value === undefined || value.startsWith('-')) {
        setResume(flags, { kind: 'pick' });
        return 1;
      }
      setResume(flags, { kind: 'id', id: value });
      return 2;
    default:
      return 0;
  }
}

function setResume(flags: LaunchFlags, request: ResumeRequest): void {
  if (flags.resume) throw new Error('use one of --continue and --resume, once');
  flags.resume = request;
}

// Call before config.ts is first imported, so the keys count as set at launch: that is what beats
// the last session's mode and the .env files.
export function applyLaunchFlags(flags: LaunchFlags, env: NodeJS.ProcessEnv): void {
  if (flags.yolo) env.REIKA_AUTO_APPROVE = 'bypass';
  if (flags.noSandbox) env.REIKA_SANDBOX = '0';
  if (flags.mode) env.REIKA_DEFAULT_MODE = flags.mode;
}
