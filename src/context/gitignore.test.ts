import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { globTool } from '../tools/glob.js';
import { grepTool } from '../tools/grep.js';
import { runningSandboxed } from '../tools/_sandbox.js';
import type { ToolContext } from '../types.js';
import { buildFileIndex } from './files.js';
import { loadGitignore, scopeGitignore } from './gitignore.js';

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'reika-gitignore-'));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe('scopeGitignore', () => {
  it('re-roots unanchored patterns to any depth below the directory', () => {
    expect(scopeGitignore('pkg', '*.log\ntmp/')).toEqual(['pkg/**/*.log', 'pkg/**/tmp/']);
  });

  it('anchors patterns that contain a slash to the directory', () => {
    expect(scopeGitignore('pkg', '/gen\nsrc/out\n**/deep')).toEqual([
      'pkg/gen',
      'pkg/src/out',
      'pkg/**/deep',
    ]);
  });

  it('keeps negation, drops comments and blanks, trims unescaped trailing spaces', () => {
    expect(scopeGitignore('pkg', '# c\n\n!keep.log  \n  \r\n')).toEqual(['!pkg/**/keep.log']);
  });
});

// Laid out by hand, so no git process is needed. The sandbox still refuses to create a `.git`.
async function registerWorktree(gitDir: string, name: string, path: string): Promise<void> {
  const entry = join(gitDir, 'worktrees', name);
  await mkdir(entry, { recursive: true });
  await mkdir(path, { recursive: true });
  await writeFile(join(entry, 'gitdir'), `${join(path, '.git')}\n`, 'utf8');
  await writeFile(join(entry, 'commondir'), '../..\n', 'utf8');
  await writeFile(join(entry, 'index'), '', 'utf8');
  await writeFile(join(path, '.git'), `gitdir: ${entry}\n`, 'utf8');
}

describe.skipIf(runningSandboxed())('loadGitignore with worktrees inside the project', () => {
  const git = () => join(cwd, '.git');

  beforeEach(async () => {
    await mkdir(git());
    await writeFile(join(git(), 'index'), '', 'utf8');
  });

  it('hides the worktree and nothing beside it', async () => {
    await registerWorktree(git(), 'feat', join(cwd, 'worktrees/feat'));
    const ig = await loadGitignore(cwd);
    expect(ig.ignores('worktrees/feat/')).toBe(true);
    expect(ig.ignores('worktrees/feat/src/a.ts')).toBe(true);
    expect(ig.ignores('worktrees/notes.md')).toBe(false);
    expect(ig.ignores('src/worktrees/feat/a.ts')).toBe(false);
  });

  it('takes pattern characters in the folder name literally', async () => {
    await registerWorktree(git(), 'x', join(cwd, 'wt [a] !b'));
    const ig = await loadGitignore(cwd);
    expect(ig.ignores('wt [a] !b/a.ts')).toBe(true);
    expect(ig.ignores('wt a !b/a.ts')).toBe(false);
  });

  it('keeps a submodule searchable', async () => {
    await mkdir(join(git(), 'modules/lib'), { recursive: true });
    await mkdir(join(cwd, 'lib'));
    await writeFile(join(cwd, 'lib/.git'), 'gitdir: ../.git/modules/lib\n', 'utf8');
    expect((await loadGitignore(cwd)).ignores('lib/a.ts')).toBe(false);
  });

  it('keeps an ordinary folder where a deleted worktree used to be', async () => {
    await registerWorktree(git(), 'feat', join(cwd, 'feat'));
    await rm(join(cwd, 'feat/.git'));
    expect((await loadGitignore(cwd)).ignores('feat/a.ts')).toBe(false);
  });

  it('hides nothing in a bare repo whose worktrees are its subfolders', async () => {
    await rm(join(git(), 'index'));
    await registerWorktree(git(), 'main', join(cwd, 'main'));
    expect((await loadGitignore(cwd)).ignores('main/a.ts')).toBe(false);
  });

  it('does not hide the worktree the session runs in, only one inside it', async () => {
    const here = join(cwd, 'feat');
    await registerWorktree(git(), 'feat', here);
    await registerWorktree(git(), 'inner', join(here, 'inner'));
    const ig = await loadGitignore(here);
    expect(ig.ignores('a.ts')).toBe(false);
    expect(ig.ignores('inner/a.ts')).toBe(true);
  });

  it('leaves the walkers one copy of a file, and both when the worktree is named', async () => {
    await registerWorktree(git(), 'feat', join(cwd, 'worktrees/feat'));
    for (const dir of [cwd, join(cwd, 'worktrees/feat')]) {
      await writeFile(join(dir, 'a.ts'), 'export function findMe() {}\n', 'utf8');
    }
    const ig = await loadGitignore(cwd);
    const ctx = { cwd, ignore: ig } as ToolContext;
    expect(await buildFileIndex(cwd, ig)).toEqual(['a.ts']);
    const grep = await grepTool.run({ pattern: 'findMe' }, ctx);
    expect(grep.payload).toContain('a.ts');
    expect(grep.payload).not.toContain('worktrees');
    expect((await globTool.run({ pattern: '**/*.ts' }, ctx)).payload).not.toContain('worktrees');
    const named = await grepTool.run({ pattern: 'findMe', path: 'worktrees/feat' }, ctx);
    expect(named.payload).toContain('worktrees/feat/a.ts');
  });
});

describe('loadGitignore', () => {
  it.skipIf(runningSandboxed())(
    'reads info/exclude from the shared git dir in a worktree',
    async () => {
      const common = join(cwd, 'main/.git');
      const wt = join(cwd, 'wt');
      await mkdir(join(common, 'worktrees/wt'), { recursive: true });
      await mkdir(join(common, 'info'));
      await mkdir(wt);
      await writeFile(join(common, 'info/exclude'), 'local.ts\n', 'utf8');
      await writeFile(join(common, 'worktrees/wt/commondir'), '../..\n', 'utf8');
      await writeFile(join(wt, '.git'), `gitdir: ${join(common, 'worktrees/wt')}\n`, 'utf8');
      expect((await loadGitignore(wt)).ignores('local.ts')).toBe(true);
    },
  );

  it('applies a nested .gitignore only inside its own directory', async () => {
    await mkdir(join(cwd, 'pkg', 'deep'), { recursive: true });
    await writeFile(join(cwd, 'pkg', '.gitignore'), '*.gen\n', 'utf8');
    const ig = await loadGitignore(cwd);
    expect(ig.ignores('pkg/a.gen')).toBe(true);
    expect(ig.ignores('pkg/deep/a.gen')).toBe(true);
    expect(ig.ignores('a.gen')).toBe(false);
    expect(ig.ignores('other/a.gen')).toBe(false);
  });

  it('lets a nested negation re-include what the root ignored', async () => {
    await mkdir(join(cwd, 'pkg'), { recursive: true });
    await writeFile(join(cwd, '.gitignore'), '*.log\n', 'utf8');
    await writeFile(join(cwd, 'pkg', '.gitignore'), '!keep.log\n', 'utf8');
    const ig = await loadGitignore(cwd);
    expect(ig.ignores('pkg/keep.log')).toBe(false);
    expect(ig.ignores('pkg/other.log')).toBe(true);
    expect(ig.ignores('keep.log')).toBe(true);
  });

  it('does not read a .gitignore inside an already-ignored or skipped directory', async () => {
    await mkdir(join(cwd, 'vendor'), { recursive: true });
    await mkdir(join(cwd, 'node_modules', 'x'), { recursive: true });
    await writeFile(join(cwd, '.gitignore'), 'vendor/\n', 'utf8');
    // Git never consults these, so a negation here must not leak out.
    await writeFile(join(cwd, 'vendor', '.gitignore'), '!*\n', 'utf8');
    await writeFile(join(cwd, 'node_modules', 'x', '.gitignore'), '!*\n', 'utf8');
    const ig = await loadGitignore(cwd);
    expect(ig.ignores('vendor/a.ts')).toBe(true);
  });

  it('spends the directory cap breadth-first, so shallow nested files win over deep ones', async () => {
    await mkdir(join(cwd, 'a'), { recursive: true });
    await mkdir(join(cwd, 'b', 'deep'), { recursive: true });
    await mkdir(join(cwd, 'c'), { recursive: true });
    await writeFile(join(cwd, 'b', 'deep', '.gitignore'), '*.deep\n', 'utf8');
    await writeFile(join(cwd, 'c', '.gitignore'), '*.shallow\n', 'utf8');
    // Root, a, b, c fit in four visits; b/deep is listed after every top-level directory even
    // though `b` sorts before `c`, so it is the one the cap cuts.
    const ig = await loadGitignore(cwd, { depth: 8, files: 200, dirs: 4 });
    expect(ig.ignores('c/x.shallow')).toBe(true);
    expect(ig.ignores('b/deep/x.deep')).toBe(false);
    const full = await loadGitignore(cwd);
    expect(full.ignores('b/deep/x.deep')).toBe(true);
  });

  it('stops descending at the depth cap', async () => {
    await mkdir(join(cwd, 'l1', 'l2'), { recursive: true });
    await writeFile(join(cwd, 'l1', '.gitignore'), '*.one\n', 'utf8');
    await writeFile(join(cwd, 'l1', 'l2', '.gitignore'), '*.two\n', 'utf8');
    const ig = await loadGitignore(cwd, { depth: 2, files: 200, dirs: 2000 });
    expect(ig.ignores('l1/x.one')).toBe(true);
    expect(ig.ignores('l1/l2/x.two')).toBe(false);
  });
});
