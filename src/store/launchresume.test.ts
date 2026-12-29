import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setDisplayRoot } from '../ui/paths.js';
import { resolveLaunchResume, resumeCommand } from './launchresume.js';
import { writeSession } from './sessions.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'reika-launchresume-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const save = async (stem: string, title: string, savedAt: string): Promise<string> => {
  const path = join(dir, `${stem}.jsonl`);
  await writeSession(
    path,
    { agent: [{ role: 'user', content: title }], chat: [], basic: [] },
    {
      version: 1,
      savedAt,
      model: 'm',
      baseURL: 'http://127.0.0.1:1/v1',
      cwd: '/repo/app',
      messageCount: 1,
      mode: 'agent',
    },
  );
  return path;
};
const resolve = (request: Parameters<typeof resolveLaunchResume>[0]) =>
  resolveLaunchResume(request, '/repo/app', dir);

describe('resolveLaunchResume', () => {
  it('continues the session saved last, not the one started last', async () => {
    const older = await save(
      '2026-12-01T00-00-00-000Z-aaaaaa',
      'older',
      '2026-12-03T00:00:00.000Z',
    );
    await save('2026-12-02T00-00-00-000Z-bbbbbb', 'newer', '2026-12-02T00:00:00.000Z');
    expect(await resolve({ kind: 'latest' })).toMatchObject({ entry: { path: older } });
  });

  it('starts fresh with a notice when there is nothing to continue', async () => {
    expect(await resolve({ kind: 'latest' })).toMatchObject({ kind: 'notice' });
  });

  it('takes the short id, the full name or the file name', async () => {
    const stem = '2026-12-01T00-00-00-000Z-8d90ed';
    const path = await save(stem, 'one', '2026-12-01T00:00:00.000Z');
    for (const id of ['8d90ed', '8D90ED', stem, `${stem}.jsonl`]) {
      expect(await resolve({ kind: 'id', id })).toMatchObject({ entry: { path } });
    }
  });

  it('refuses an unknown id, and one two sessions share, naming both', async () => {
    await expect(resolve({ kind: 'id', id: 'nope' })).rejects.toThrow(/no saved session "nope"/);
    await save('2026-12-01T00-00-00-000Z-8d90ed', 'first', '2026-12-01T00:00:00.000Z');
    await save('2026-12-02T00-00-00-000Z-8d90ed', 'second', '2026-12-02T00:00:00.000Z');
    await expect(resolve({ kind: 'id', id: '8d90ed' })).rejects.toThrow(
      /more than one[\s\S]*2026-12-02T\S+ {2}second[\s\S]*2026-12-01T\S+ {2}first/,
    );
  });
});

describe('resumeCommand', () => {
  const dirOf = (cwd: string) => `/history${cwd}`;
  const at = (cwd: string) => `/history${cwd}/2026-12-01T00-00-00-000Z-8d90ed.jsonl`;
  const dirs = { launch: '/repo/app', current: '/repo/other' };

  it('names the exact session', () => {
    expect(resumeCommand(at('/repo/app'), dirs, 'reika', dirOf)).toBe('reika --resume 8d90ed');
  });

  it('says where to run it for a session begun after /cd', () => {
    // The session's cwd is what `/cd` moved to, which a scrub against it would print as `.`.
    setDisplayRoot('/repo/other');
    expect(resumeCommand(at('/repo/other'), dirs, 'reika', dirOf)).toBe(
      'reika --resume 8d90ed  (in /repo/other)',
    );
  });

  it('is null when nothing was saved, or the project cannot be named', () => {
    expect(resumeCommand(null, dirs, 'reika', dirOf)).toBeNull();
    expect(resumeCommand(at('/repo/third'), dirs, 'reika', dirOf)).toBeNull();
  });

  it('names a session continued in another worktree’s history dir (#1426)', () => {
    const dirOfProjects = (cwd: string) => `/history/projects/${basename(cwd)}`;
    expect(
      resumeCommand(
        '/history/projects/app-one/2026-12-01T00-00-00-000Z-8d90ed.jsonl',
        { launch: '/repo/app', current: '/repo/app' },
        'reika',
        dirOfProjects,
      ),
    ).toBe('reika --resume 8d90ed');
    // After a /cd out of that repo, only the folder it moved to is sure to list it.
    expect(
      resumeCommand(
        '/history/projects/app-one/2026-12-01T00-00-00-000Z-8d90ed.jsonl',
        { launch: '/repo/app', current: '/repo/other' },
        'reika',
        dirOfProjects,
      ),
    ).toBe('reika --resume 8d90ed  (in /repo/other)');
  });
});
