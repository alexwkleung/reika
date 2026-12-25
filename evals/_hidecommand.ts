import { mkdir, readdir, symlink } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';

// PATH as it would be on a host without `command`. Dropping the directory that holds it would also
// drop its neighbors (`grep` sits beside `rg` in /usr/bin on Linux, `node` in Homebrew's bin), so
// that directory is replaced by one of symlinks to everything else in it.
export async function pathWithout(command: string, path: string, shimDir: string): Promise<string> {
  const out: string[] = [];
  for (const [i, dir] of path.split(delimiter).entries()) {
    const names = dir ? await readdir(dir).catch(() => []) : [];
    if (!names.includes(command)) {
      out.push(dir);
      continue;
    }
    const shim = join(shimDir, String(i));
    await mkdir(shim);
    for (const name of names) {
      if (name !== command) await symlink(resolve(dir, name), join(shim, name));
    }
    out.push(shim);
  }
  return out.join(delimiter);
}
