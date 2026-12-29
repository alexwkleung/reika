import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { modeSwitchProfile, resolveDefaultMode, setAtLaunch } from './config.js';
import type { Config, DefaultMode, Mode } from './types.js';

// The last session's mode and profile (#365), so a restart lands where the user left off. A launch
// flag still wins — `REIKA_DEFAULT_MODE=plan reika` or `REIKA_MODEL=x reika` says what THIS session
// should be — while a .env value is only the default the saved state overrides.

export type LastState = { mode?: DefaultMode; profile?: string };

export const LAST_STATE_PATH = join(homedir(), '.config', 'reika', 'state.json');

const DEFAULT_MODES: readonly DefaultMode[] = [
  'agent',
  'plan',
  'vibe',
  'minimal',
  'grind',
  'chat',
  'basic',
];

// Shell bypasses the model, so it is not a mode a session opens in (see DefaultMode) — switching
// to it leaves the last mode on record instead.
export function persistableMode(mode: Mode): DefaultMode | null {
  return (DEFAULT_MODES as readonly string[]).includes(mode) ? (mode as DefaultMode) : null;
}

// Fail-open: a missing, unreadable or malformed file is an empty state, never an error at startup.
export function loadLastState(path = LAST_STATE_PATH): LastState {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object') return {};
    const { mode, profile } = raw as Record<string, unknown>;
    const state: LastState = {};
    if (typeof mode === 'string' && (DEFAULT_MODES as readonly string[]).includes(mode)) {
      state.mode = mode as DefaultMode;
    }
    if (typeof profile === 'string' && profile.trim() !== '') state.profile = profile;
    return state;
  } catch {
    return {};
  }
}

// Merges `patch` over what is on disk. Written via a temp file + rename so a crash mid-write
// leaves the old state rather than half a document; a failed write is dropped silently — the
// session is unaffected, only the next launch's starting point.
export function saveLastState(patch: LastState, path = LAST_STATE_PATH): void {
  try {
    const next = { ...loadLastState(path), ...patch };
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
    renameSync(tmp, path);
  } catch {
    // fail-open
  }
}

// Launch flag > last session > .env default. REIKA_PLAN_EXPERIMENT counts as the flag too, since
// it is the legacy spelling of REIKA_DEFAULT_MODE=plan.
export function startMode(
  state: LastState,
  launched: (name: string) => boolean = setAtLaunch,
): Mode {
  if (launched('REIKA_DEFAULT_MODE') || launched('REIKA_PLAN_EXPERIMENT'))
    return resolveDefaultMode();
  return state.mode ?? resolveDefaultMode();
}

// Same order for the profile. A REIKA_MODEL given at launch redefines the default profile, which
// is then what the user asked for; a saved name the config no longer has (a removed profile, or an
// ad-hoc /model target that was never in .env) falls back to default rather than being recreated.
export function startProfile(
  config: Config,
  state: LastState,
  launched: (name: string) => boolean = setAtLaunch,
): string {
  if (launched('REIKA_MODEL')) return 'default';
  const name = state.profile?.toLowerCase();
  return name && config.profiles[name] ? name : 'default';
}

// Where a session opens, and the profile it falls back to when a mode has no model of its own.
export type StartProfiles = {
  // The profile the session opens on: the start mode's own model where REIKA_MODE_MODELS gives it
  // one, else `own`.
  profile: string;
  // The session's own model — the last session's profile (or a launch REIKA_MODEL's default). Held
  // for the session so that leaving a mode with a model of its own comes back here (#616) instead
  // of stranding the session on that mode's model.
  own: string;
};

// The per-mode map (#616) outranks the saved profile: a mode configured to run a given model is
// what that mode IS, and the saved profile is only where the last session happened to be. A
// REIKA_MODEL given at launch still wins over both — it redefines the default profile, which is
// the launch env saying what THIS session should be (see startProfile).
export function startProfiles(
  config: Config,
  mode: Mode,
  state: LastState,
  launched: (name: string) => boolean = setAtLaunch,
): StartProfiles {
  const own = startProfile(config, state, launched);
  if (launched('REIKA_MODEL')) return { profile: own, own };
  return { profile: modeSwitchProfile(config, mode, own) ?? own, own };
}

// `--profile` is the user naming the profile outright, so it outranks a launch REIKA_MODEL and the
// mode's own model alike (#710). Matched case-insensitively like /model; a name no profile defines
// keeps the run going on the profile it would have used anyway, and says so — passed through raw,
// it reached the session as a profile nothing defines and lost the default's probed window.
export function launchProfiles(
  config: Config,
  mode: Mode,
  state: LastState,
  named: string | undefined,
): StartProfiles & { named: boolean; notice?: string } {
  const fallback = startProfiles(config, mode, state);
  if (named === undefined) return { ...fallback, named: false };
  const key = named.toLowerCase();
  if (config.profiles[key]) return { profile: key, own: key, named: true };
  const known = Object.keys(config.profiles).join(', ');
  return {
    ...fallback,
    named: false,
    notice: `no profile named "${named}" (defined: ${known}); using "${fallback.profile}"`,
  };
}
