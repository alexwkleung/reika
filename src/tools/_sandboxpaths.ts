import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

// Extra sandbox-writable paths the user names in REIKA_SANDBOX_WRITE_PATHS (#1135). Resolved once,
// at config load: the set is fixed for the session, and the startup line names exactly what the
// profile will allow.

// `prefix` matches every path starting with `path` (a mounted DMG's name changes per build:
// `/Volumes/MyApp 1.2.0-arm64`); otherwise the dir and everything under it.
export type SandboxWritePath = { path: string; prefix: boolean };

export type ParsedSandboxWritePaths = { paths: SandboxWritePath[]; errors: string[] };

// Comma-separated like every other REIKA_* list. A path holding a comma cannot be listed; the
// pieces then name nothing and each is skipped with a startup warning, never allowed silently.
export function parseSandboxWritePaths(
  raw: string | undefined,
  home = homedir(),
): ParsedSandboxWritePaths {
  const paths: SandboxWritePath[] = [];
  const errors: string[] = [];
  for (const entry of (raw ?? '').split(',')) {
    if (entry.trim() === '') continue;
    const result = resolveEntry(entry, home);
    if ('error' in result) {
      errors.push(`REIKA_SANDBOX_WRITE_PATHS: ${result.error}; skipped.`);
      continue;
    }
    if (!paths.some(p => p.path === result.path && p.prefix === result.prefix)) paths.push(result);
  }
  return { paths, errors };
}

function resolveEntry(entry: string, home: string): SandboxWritePath | { error: string } {
  // A space before a trailing `*` is inside the entry, so trimming keeps it (`/Volumes/MyApp *`).
  const text = entry.trim();
  const expanded = text === '~' ? home : text.startsWith('~/') ? join(home, text.slice(2)) : text;
  if (!isAbsolute(expanded)) return { error: `"${entry}" is not an absolute path` };
  const star = expanded.indexOf('*');
  if (star !== -1 && star !== expanded.length - 1) {
    return { error: `"${entry}" has a * that is not its last character` };
  }
  // Seatbelt matches the real path the kernel sees, so a symlinked entry (`/tmp/x`, `/var/…`)
  // would otherwise match nothing — the WORKDIR rule in `sandboxPlan`.
  if (star === -1) {
    const real = realOrNull(expanded);
    if (!real) return { error: `"${entry}" does not exist` };
    if (dirname(real) === real) return { error: `"${entry}" is the filesystem root` };
    return { path: real, prefix: false };
  }
  // A prefix names no file, so its parent is what resolves. A parent ending in `/` (`/Volumes/*`)
  // is the parent itself, and its whole contents.
  const stem = expanded.slice(0, -1);
  const parent = stem.endsWith('/') ? stem.slice(0, -1) || '/' : dirname(stem);
  const name = stem.endsWith('/') ? '' : basename(stem);
  const realParent = realOrNull(parent);
  if (!realParent) return { error: `"${entry}": ${parent} does not exist` };
  if (dirname(realParent) === realParent && name === '') {
    return { error: `"${entry}" is the whole filesystem` };
  }
  return { path: `${realParent === '/' ? '' : realParent}/${name}`, prefix: true };
}

function realOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/** Whether an absolute real path is one a sandboxed command may write through `paths`. */
export function underSandboxWritePath(path: string, paths: SandboxWritePath[]): boolean {
  return paths.some(p =>
    p.prefix ? path.startsWith(p.path) : path === p.path || path.startsWith(`${p.path}/`),
  );
}

/** How a path reads in a notice: home as `~`, a prefix with its `*` back on. */
export function describeSandboxWritePath(p: SandboxWritePath, home = homedir()): string {
  const shown =
    p.path === home || p.path.startsWith(`${home}/`) ? `~${p.path.slice(home.length)}` : p.path;
  return p.prefix ? `${shown}*` : shown;
}

/** The launch line naming the extra paths, so a widened sandbox is never silent. Its second
 *  sentence is the diff's coverage there (#1198): only files a command names, as without a repo. */
export function sandboxWritePathsNotice(paths: SandboxWritePath[], home = homedir()): string {
  return (
    `Sandbox: shell commands may also write to ${paths.map(p => describeSandboxWritePath(p, home)).join(', ')} (REIKA_SANDBOX_WRITE_PATHS). ` +
    'A shell edit there shows a diff only for files the command names directly; a formatter or script writing there shows nothing.'
  );
}
