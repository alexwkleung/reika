import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimSession, markerPath, releaseSession } from './sessionlock.js';

// A pid far above any real one, as the spill sweep's tests use: the liveness probe reports ESRCH
// for it rather than finding a live stranger, and nothing has to be spawned and waited on.
const DEAD_PID = 999_999_999;
// A process that is running right now and is not this one: a second Reika has that session open.
const OTHER_LIVE_PID = process.ppid;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'reika-sessionlock-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const session = (): string => join(dir, 'session.jsonl');
const exists = async (path: string): Promise<boolean> => !!(await stat(path).catch(() => null));

describe('claimSession', () => {
  it('takes a free session, stamping the process that holds it', async () => {
    expect(claimSession(session())).toEqual({ kind: 'held' });
    const marker = markerPath(session());
    expect(Number((await readFile(marker, 'utf8')).trim())).toBe(process.pid);
    expect((await stat(marker)).mode & 0o777).toBe(0o600);
    releaseSession(session());
    expect(await exists(marker)).toBe(false);
  });

  // /resume and the web History pane list every .jsonl in the directory, so the marker cannot be
  // one: a session would appear twice in the picker.
  it('puts the marker beside the file, not in its place', () => {
    expect(markerPath('/h/session.jsonl')).toBe('/h/session.jsonl.lock');
    expect(markerPath('/h/session.jsonl').endsWith('.jsonl')).toBe(false);
  });

  it('makes the history directory when it is not there yet', async () => {
    const path = join(dir, 'not', 'yet', 'session.jsonl');
    expect(claimSession(path)).toEqual({ kind: 'held' });
    expect(await exists(markerPath(path))).toBe(true);
  });

  it('reports a session another live process has open, and leaves its marker alone', async () => {
    const marker = markerPath(session());
    await writeFile(marker, `${OTHER_LIVE_PID}\n`);
    expect(claimSession(session())).toEqual({ kind: 'copy', pid: OTHER_LIVE_PID });
    expect(Number((await readFile(marker, 'utf8')).trim())).toBe(OTHER_LIVE_PID);
  });

  // A crash never locks a session: the pid is gone, so the marker is noise and the next open of
  // that session takes it over.
  it('takes over a marker whose process is gone', async () => {
    const marker = markerPath(session());
    await writeFile(marker, `${DEAD_PID}\n`);
    expect(claimSession(session())).toEqual({ kind: 'held' });
    expect(Number((await readFile(marker, 'utf8')).trim())).toBe(process.pid);
  });

  // A marker caught between its exclusive create and its write. Only microseconds separate them,
  // so a fresh one is a live owner mid-create; guessing "gone" there would lose the turns of
  // whoever is writing it.
  it('treats a marker it cannot read yet as a live owner', async () => {
    await writeFile(markerPath(session()), '');
    expect(claimSession(session())).toEqual({ kind: 'copy', pid: null });
  });

  it('takes over a marker that never said who wrote it, once it is old', async () => {
    const marker = markerPath(session());
    await writeFile(marker, 'not a pid');
    const old = new Date(Date.now() - 60_000);
    await utimes(marker, old, old);
    expect(claimSession(session())).toEqual({ kind: 'held' });
    expect(Number((await readFile(marker, 'utf8')).trim())).toBe(process.pid);
  });

  // Resuming a session this process already holds — nothing to do, and nothing to lose.
  it('keeps a marker that is this process already', async () => {
    await writeFile(markerPath(session()), `${process.pid}\n`);
    expect(claimSession(session())).toEqual({ kind: 'held' });
    releaseSession(session());
    expect(await exists(markerPath(session()))).toBe(false);
  });
});

describe('releaseSession', () => {
  it('leaves a marker another process has taken over', async () => {
    const path = join(dir, 'taken.jsonl');
    await writeFile(markerPath(path), `${OTHER_LIVE_PID}\n`);
    releaseSession(path);
    expect(Number((await readFile(markerPath(path), 'utf8')).trim())).toBe(OTHER_LIVE_PID);
  });

  it('shrugs at a session it never held', () => {
    expect(() => releaseSession(join(dir, 'nothing.jsonl'))).not.toThrow();
  });
});
