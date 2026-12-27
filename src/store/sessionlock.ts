// One Reika per session file (#1444). An auto-save rewrites the whole .jsonl each time, so two
// processes on one file overwrite each other's turns and the last to save wins — silently, and
// with real history gone. `/resume` has always allowed this; `reika -c` (#1443) put it one flag
// away. So opening a session leaves a marker beside its file holding this process's pid, and a
// second process that finds a live owner's marker loads the history but continues in a copy of
// its own. A marker whose process is gone is ignored: a crash never locks a session, and the next
// open takes it over. Same liveness rule as the spill directories (`sweepStaleSpills`, #224).
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pidAlive } from '../debug.js';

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

// Markers this process holds, so one exit handler can hand them all back. A set of paths rather
// than one: a process can release a session and open another, and tests run several controllers
// at once.
const held = new Set<string>();
let exitHook = false;

// Take the marker on a session file, or find out who has it. Never throws: a session that cannot
// write a marker (a read-only history directory, a filesystem without the flags) continues in
// place as it did before this existed, which is the behaviour it would have had anyway.
export function claimSession(sessionPath: string): SessionClaim {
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
    const owner = markerOwner(marker);
    // Our own marker, from resuming a session this process already holds: ours to keep.
    if (owner === process.pid) return { kind: 'held' };
    if (owner === null) {
      if (isFresh(marker)) return { kind: 'copy', pid: null };
    } else if (pidAlive(owner)) {
      return { kind: 'copy', pid: owner };
    }
    // Stale: the process that wrote it is gone, so it never locks a session. Clear it and retry
    // the exclusive create — if another Reika got there first, the next round sees its pid.
    try {
      unlinkSync(marker);
    } catch {
      // Gone already, or not ours to remove. The next attempt finds out which.
    }
  }
  return { kind: 'copy', pid: markerOwner(marker) };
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
  try {
    if (markerOwner(marker) !== process.pid) return;
    unlinkSync(marker);
  } catch {
    // Already gone, or not ours to remove. Either way nothing is left to do about it.
  }
}

// The pid a marker names, or null when there is none to read: no file, an empty one, or something
// that is not a pid.
function markerOwner(marker: string): number | null {
  try {
    const pid = Number(readFileSync(marker, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isFresh(marker: string): boolean {
  try {
    return Date.now() - statSync(marker).mtimeMs < UNREADABLE_FRESH_MS;
  } catch {
    return false;
  }
}
