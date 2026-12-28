import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// The git dir of a checkout rooted exactly at `dir`: its `.git` directory, or where a worktree's or
// submodule's `.git` file points. Null when `dir` is not a checkout's root.
async function gitDirAt(dir: string): Promise<string | null> {
  const dotGit = join(dir, '.git');
  try {
    if ((await stat(dotGit)).isDirectory()) return dotGit;
    const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, 'utf8'));
    return pointer ? resolve(dir, pointer[1].trim()) : null;
  } catch {
    return null;
  }
}

// `config` and `info/exclude` live in the common dir, which every worktree of a repo shares.
async function commonDirOf(gitDir: string): Promise<string> {
  try {
    const common = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim();
    if (common) return isAbsolute(common) ? common : resolve(gitDir, common);
  } catch {
    // an ordinary repo has no commondir
  }
  return gitDir;
}

export async function commonGitDirAt(dir: string): Promise<string | null> {
  const gitDir = await gitDirAt(dir);
  return gitDir && commonDirOf(gitDir);
}

// Walks up from `start`, for a cwd below the checkout's root (a monorepo package).
export async function findCommonGitDir(start: string): Promise<string | null> {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    const found = await commonGitDirAt(dir);
    if (found) return found;
    if (dirname(dir) === dir) return null;
  }
}

// Where a folder sits in its repository (#1426): the shared git dir, which every worktree of a
// repo has in common, and the folder's path inside its own checkout ('' at its root, `packages/a`
// below it). A session is listed under this place, so worktrees join while two monorepo packages
// stay apart. Null outside a git checkout, or when the folder no longer exists.
export type RepoPlace = { repo: string; rel: string };

export async function repoPlace(start: string): Promise<RepoPlace | null> {
  const from = resolve(start);
  for (let dir = from; ; dir = dirname(dir)) {
    const gitDir = await gitDirAt(dir);
    if (gitDir) {
      const common = await commonDirOf(gitDir);
      // realpath, so a worktree reached through a symlink and the main checkout name one repo.
      const repo = await realpath(common).catch(() => common);
      return { repo, rel: relative(dir, from).split(sep).join('/') };
    }
    if (dirname(dir) === dir) return null;
  }
}

// Worktrees of the repo checked out at `root` that sit inside it, as `/`-separated relative paths.
// Read from git's own registry, so a submodule (also a `.git` file) is never one of them.
export async function worktreesInside(root: string): Promise<string[]> {
  const gitDir = await gitDirAt(root);
  // No index means nothing is checked out at `root`: a bare repo with its worktrees as subfolders,
  // where they are the only copy of the files and not a second one.
  if (!gitDir || !(await isFile(join(gitDir, 'index')))) return [];
  const registry = join(await commonDirOf(gitDir), 'worktrees');
  const names = await readdir(registry).catch(() => [] as string[]);
  const realRoot = await realpath(root).catch(() => root);
  const found = await Promise.all(names.map(n => worktreePathIn(join(registry, n), realRoot)));
  return found.filter(path => path !== null).sort();
}

async function worktreePathIn(entry: string, realRoot: string): Promise<string | null> {
  try {
    const dotGit = resolve(entry, (await readFile(join(entry, 'gitdir'), 'utf8')).trim());
    // Git keeps the entry after the folder is deleted, and an ordinary one may have taken its place.
    if (!(await isFile(dotGit))) return null;
    const rel = relative(realRoot, await realpath(dirname(dotGit)));
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return rel.split(sep).join('/');
  } catch {
    return null;
  }
}

async function isFile(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isFile() ?? false;
}
