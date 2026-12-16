import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  describeSandboxWritePath,
  parseSandboxWritePaths,
  sandboxWritePathsNotice,
  underSandboxWritePath,
} from './_sandboxpaths.js';

describe('parseSandboxWritePaths (#1135)', () => {
  let root: string;
  let home: string;

  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sandbox-paths-')));
    home = join(root, 'home');
    mkdirSync(join(home, 'Library', 'Application Support', 'MyApp'), { recursive: true });
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'link'));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('is empty when unset or blank', () => {
    expect(parseSandboxWritePaths(undefined, home)).toEqual({ paths: [], errors: [] });
    expect(parseSandboxWritePaths(' , ', home)).toEqual({ paths: [], errors: [] });
  });

  it('splits on commas, trims around each entry, and keeps the spaces inside a path', () => {
    const { paths, errors } = parseSandboxWritePaths(
      `~/Library/Application Support/MyApp, ${join(root, 'real')} `,
      home,
    );
    expect(errors).toEqual([]);
    expect(paths).toEqual([
      { path: join(home, 'Library', 'Application Support', 'MyApp'), prefix: false },
      { path: join(root, 'real'), prefix: false },
    ]);
  });

  // Seatbelt matches the path the kernel sees, so a symlinked entry would otherwise match nothing.
  it('resolves a symlink to its real path, and drops the duplicate it makes', () => {
    const { paths } = parseSandboxWritePaths(`${join(root, 'link')},${join(root, 'real')}`, home);
    expect(paths).toEqual([{ path: join(root, 'real'), prefix: false }]);
  });

  it('takes a trailing * as a name prefix, keeping a space before it', () => {
    const { paths, errors } = parseSandboxWritePaths(` ${join(root, 'link')}/My App * `, home);
    expect(errors).toEqual([]);
    expect(paths).toEqual([{ path: `${join(root, 'real')}/My App `, prefix: true }]);
  });

  it('takes dir/* as everything in the dir', () => {
    const { paths } = parseSandboxWritePaths(`${join(root, 'real')}/*`, home);
    expect(paths).toEqual([{ path: `${join(root, 'real')}/`, prefix: true }]);
  });

  it('skips, and names, what it cannot allow', () => {
    const { paths, errors } = parseSandboxWritePaths(
      ['relative/dir', join(root, 'missing'), '/', '/*', `${root}/a*b`, `${root}/nope/x*`].join(
        ',',
      ),
      home,
    );
    expect(paths).toEqual([]);
    expect(errors).toHaveLength(6);
    expect(errors[0]).toContain('not an absolute path');
    expect(errors[1]).toContain('does not exist');
    expect(errors[2]).toContain('filesystem root');
    expect(errors[3]).toContain('whole filesystem');
    expect(errors[4]).toContain('not its last character');
    expect(errors[5]).toContain('does not exist');
    for (const e of errors) expect(e).toMatch(/^REIKA_SANDBOX_WRITE_PATHS: .*; skipped\.$/);
  });

  it('writes the notice with home as ~ and the * restored', () => {
    const p = { path: join(home, 'Library', 'Caches2'), prefix: false };
    expect(describeSandboxWritePath(p, home)).toBe('~/Library/Caches2');
    expect(describeSandboxWritePath({ path: '/Volumes/MyApp ', prefix: true }, home)).toBe(
      '/Volumes/MyApp *',
    );
    expect(sandboxWritePathsNotice([p, { path: '/Volumes/MyApp ', prefix: true }], home)).toBe(
      'Sandbox: shell commands may also write to ~/Library/Caches2, /Volumes/MyApp * (REIKA_SANDBOX_WRITE_PATHS). ' +
        'A shell edit there shows a diff only for files the command names directly; a formatter or script writing there shows nothing.',
    );
  });

  it('matches a path under a dir entry or starting a prefix entry, and nothing beside them', () => {
    const paths = [
      { path: '/Users/x/git', prefix: false },
      { path: '/Volumes/MyApp ', prefix: true },
    ];
    for (const p of ['/Users/x/git', '/Users/x/git/a/b.md', '/Volumes/MyApp 1.2/f']) {
      expect(underSandboxWritePath(p, paths), p).toBe(true);
    }
    for (const p of ['/Users/x/github/a', '/Users/x', '/Volumes/MyAppX/f', '/Volumes/Other']) {
      expect(underSandboxWritePath(p, paths), p).toBe(false);
    }
  });
});
