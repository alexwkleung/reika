import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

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
