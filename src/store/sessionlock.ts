// One Reika per session file (#1444). An auto-save rewrites the whole .jsonl each time, so two
// processes on one file overwrite each other's turns and the last to save wins — silently, and
// with real history gone. `/resume` has always allowed this; `reika -c` (#1443) put it one flag
// away. So opening a session leaves a marker beside its file holding this process's pid, and a
// second process that finds a live owner's marker loads the history but continues in a copy of
// its own. A marker whose process is gone is ignored: a crash never locks a session, and the next
// open takes it over. A live pid alone does not prove an owner, since closing the terminal window
// leaves the marker behind and pids are reused: its process must also predate the marker.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pidAlive } from '../debug.js';
import { parseElapsedMs } from '../logview/sessions.js';

// Beside the session file, and deliberately not a .jsonl: `listSessions` reads every .jsonl in the
// directory, so `.jsonl.lock` is invisible to `/resume` and the web History pane by construction.
export function markerPath(sessionPath: string): string {
  return `${sessionPath}.lock`;
}

export type SessionClaim =
  // This process holds the marker and writes the session file.
  | { kind: 'held' }
  // Another live process holds it: turns would overwrite that one's, so this Reika works in a
  // copy. `pid` is null only for a marker readable as nothing at all — see `isFresh`.
  | { kind: 'copy'; pid: number | null };

// How recently an unreadable marker must have been written to count as somebody mid-create. The
// exclusive create and the write that follows it are microseconds apart in the same process, so
// only that instant looks like this; erring towards "live" costs a copy, erring the other way
// costs turns.
const UNREADABLE_FRESH_MS = 5000;

// A marker can be stale when we read it and live by the time we try to take it: another Reika
// opening the same session at the same moment. Each attempt re-reads it.
const MAX_CLAIM_ATTEMPTS = 4;

// A process that started this long after the marker was written cannot have written it. Wide,
// because a clock correction read as pid reuse would cost the owner's turns.
const PID_REUSE_SLACK_MS = 60_000;

// Markers this process holds, so one exit handler can hand them all back. A set of paths rather
// than one: a process can release a session and open another, and tests run several controllers
// at once.
const held = new Set<string>();
let exitHook = false;

// Take the marker on a session file, or find out who has it. Never throws: a session that cannot
// write a marker (a read-only history directory, a filesystem without the flags) continues in
// place as it did before this existed, which is the behaviour it would have had anyway.
export function claimSession(
  sessionPath: string,
  startedAt: (pid: number) => number | null = processStartedAt,
): SessionClaim {
  const marker = markerPath(sessionPath);
  try {
    mkdirSync(dirname(marker), { recursive: true });
  } catch {
    return { kind: 'held' };
  }
  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt++) {
    try {
      // 'wx': the creator wins the race, so two Reikas opening one session at the same moment
      // cannot both claim it. Owner-only, like the spill files: this is nobody else's business.
      writeFileSync(marker, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
      holdMarker(marker);
      return { kind: 'held' };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return { kind: 'held' };
    }
    const seen = readMarker(marker);
    if (!seen) continue;
    const { owner } = seen;
    if (owner === process.pid) {
      // Ours to keep, from resuming a session this process already holds. One we never took is a
      // dead process's that had our pid, and falls through to be replaced.
      if (held.has(marker)) return { kind: 'held' };
    } else if (owner === null) {
      if (isFresh(seen.mtimeMs)) return { kind: 'copy', pid: null };
    } else if (pidAlive(owner)) {
      const started = startedAt(owner);
      if (started === null || started <= seen.mtimeMs + PID_REUSE_SLACK_MS) {
        return { kind: 'copy', pid: owner };
      }
    }
    const taken = replaceStale(marker, seen);
    if (taken === 'held') return { kind: 'held' };
    if (taken === 'contended') return { kind: 'copy', pid: null };
  }
  return { kind: 'copy', pid: markerOwner(marker) };
}

// Two Reikas can judge the same marker stale, and an unlink by path would let the second delete the
// marker the first had just taken. So one at a time, under an exclusive file of its own, and only
// while the marker is still the one that was judged.
function replaceStale(marker: string, seen: Marker): 'held' | 'retry' | 'contended' {
  const guard = `${marker}.takeover`;
  try {
    writeFileSync(guard, '', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return 'held';
    const other = readMarker(guard);
    if (other && isFresh(other.mtimeMs)) return 'contended';
    // Left by a crash inside the few calls below.
    removeQuietly(guard);
    return 'retry';
  }
  try {
    const now = readMarker(marker);
    if (now?.owner !== seen.owner || now.ino !== seen.ino || now.mtimeMs !== seen.mtimeMs) {
      return 'retry';
    }
    unlinkSync(marker);
    writeFileSync(marker, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
    holdMarker(marker);
    return 'held';
  } catch {
    return 'retry';
  } finally {
    removeQuietly(guard);
  }
}

// Hand back a session file's marker: `/new`, a resume into another session, or the end of the
// process. Only ever removes our own, so a marker another Reika took over in the meantime stays.
export function releaseSession(sessionPath: string): void {
  const marker = markerPath(sessionPath);
  held.delete(marker);
  unlinkIfOurs(marker);
}

function holdMarker(marker: string): void {
  held.add(marker);
  if (exitHook) return;
  exitHook = true;
  // A clean exit gives the marker back, so the directory holds one per running session rather
  // than one per session ever opened. A killed process cannot; that is what the liveness check
  // above is for, and the next open of that session takes its marker over.
  process.on('exit', () => {
    for (const m of held) unlinkIfOurs(m);
    held.clear();
  });
}

function unlinkIfOurs(marker: string): void {
  if (markerOwner(marker) === process.pid) removeQuietly(marker);
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone, or not ours to remove. Either way nothing is left to do about it.
  }
}

// `owner` is null when the file names no pid: empty, or something else entirely.
type Marker = { owner: number | null; ino: number; mtimeMs: number };

function readMarker(marker: string): Marker | null {
  try {
    // Stat first: a marker swapped before the read then fails `replaceStale`'s identity check.
    const { ino, mtimeMs } = statSync(marker);
    const pid = Number(readFileSync(marker, 'utf8').trim());
    return { owner: Number.isInteger(pid) && pid > 0 ? pid : null, ino, mtimeMs };
  } catch {
    return null;
  }
}

function markerOwner(marker: string): number | null {
  return readMarker(marker)?.owner ?? null;
}

function isFresh(mtimeMs: number): boolean {
  return Date.now() - mtimeMs < UNREADABLE_FRESH_MS;
}

// Null where `ps` cannot say (Windows, the sandbox): the live pid alone then decides, which errs
// towards a copy. Only runs when a marker names a live process, so an ordinary open never pays it.
function processStartedAt(pid: number): number | null {
  try {
    const etime = execFileSync('ps', ['-o', 'etime=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const elapsed = parseElapsedMs(etime);
    return Number.isNaN(elapsed) ? null : Date.now() - elapsed;
  } catch {
    return null;
  }
}
