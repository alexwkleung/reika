import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { parseCommand } from './turncommands.js';

// `/worktree <name> [prompt]` (#1425): the worktree setup that otherwise took three hand-offs —
// ask the model to make one, approve its `git worktree add`, then `/cd` into it yourself — done
// with no model call. The git half lives here, so it can be tested against real repos; the
// controller does the `/cd` half, since only it holds the session.
//
// The worktree goes beside the repo (`../<repo>-<name>`) and the branch keeps the name, so a slash
// names a subfolder of the branch tree and becomes a dash in the folder: `fix/foo` → branch
// `fix/foo` at `../<repo>-fix-foo`. `<repo>` is the main checkout's name even when the session is
// already in a worktree, or the names would stack up (`reika-1418-1419`).

const GIT_TIMEOUT_MS = 10_000;
const FETCH_TIMEOUT_MS = 30_000;
// No bound on the checkout: its length is the repo's size and the disk's speed, and ctrl-c ends it.
const CHECKOUT_TIMEOUT_MS = 0;
const KILL_GRACE_MS = 5_000;
const CANCELLED = 'Cancelled. Nothing was created.';
// What a new checkout of this project would need installed. Only node's: `node_modules` is what
// the note names, and the lockfile is the signal — never an install, which runs third-party code.
const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'];

export const WORKTREE_USAGE = 'Usage: /worktree <name> [prompt]';

export type WorktreeArgs = { name: string; prompt: string } | { error: string };

// `/worktree <name> [prompt]`'s arguments: the name git gets as the branch, then whatever prompt
// follows. A bad name is refused before it reaches git, or it would be read as a flag.
export function parseWorktreeArgs(args: string): WorktreeArgs {
  const text = args.trim();
  if (!text) return { error: WORKTREE_USAGE };
  const space = text.search(/\s/);
  const name = space === -1 ? text : text.slice(0, space);
  const prompt = space === -1 ? '' : text.slice(space + 1).trim();
  const bad = badName(name);
  if (bad) return { error: bad };
  return { name, prompt };
}

// The prompt a `/worktree` line carries, for the questions asked about it before the worktree is
// made (`askSubmitAnswers`, as `modePromptOf` does for `/plan <text>`). Null for any other line.
export function worktreePromptOf(line: string): string | null {
  if (!line.startsWith('/')) return null;
  const { name, args } = parseCommand(line);
  if (name !== 'worktree') return null;
  const parsed = parseWorktreeArgs(args);
  return !('error' in parsed) && parsed.prompt ? parsed.prompt : null;
}

// The same shape `git check-ref-format --branch` refuses, without a process: a leading dash is
// git's to read as a flag, and the rest is the ref grammar's own disallow list.
function badName(name: string): string | null {
  if (name.startsWith('-')) {
    return `${WORKTREE_USAGE} — a name cannot start with "-": git would read it as a flag.`;
  }
  if (
    name === '@' ||
    name.includes('..') ||
    name.includes('@{') ||
    name.endsWith('.lock') ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.includes('//') ||
    /[\s~^:?*[\\\x00-\x1f\x7f]/.test(name)
  ) {
    return `"${name}" is not a valid branch name.`;
  }
  return null;
}

// `fix/foo` → `fix-foo`: a slash in the branch is a subfolder there, a dash in the folder here.
export function worktreeDirName(name: string): string {
  return name.replace(/\//g, '-');
}

export function worktreePathFor(mainRoot: string, name: string): string {
  return resolve(dirname(mainRoot), `${basename(mainRoot)}-${worktreeDirName(name)}`);
}

// One entry of `git worktree list --porcelain`.
export type WorktreeEntry = {
  path: string;
  // The branch checked out there, short (`fix/foo`); absent at a detached HEAD.
  branch?: string;
  // git's reason when the folder is gone (`prunable`): it still lists the worktree.
  prunable?: string;
};

export type WorktreeBase = {
  // What `git worktree add` starts from (a ref name).
  startRef: string;
  // How the receipt names it: `origin/main`, `main`, `HEAD`.
  label: string;
  // The short commit the base resolves to.
  commit: string;
  // Why this base and not the remote's default, when it is not.
  note?: string;
};

// One scrollback row of the receipt. Only the row that carries the news is colored: `info` for where
// the worktree is, `warn` for a refusal or something left behind.
export type WorktreeLine = { content: string; tone?: 'info' | 'warn'; emphasis?: 'lead' };

const plain = (content: string): WorktreeLine => ({ content });
const warn = (content: string): WorktreeLine => ({ content, tone: 'warn' });
// The text must open with a short label ending in a colon: `noticeLead` tints nothing past 40
// characters, so a label with the path in it would lose its color on a long one.
const headline = (content: string): WorktreeLine => ({ content, tone: 'info', emphasis: 'lead' });

export type WorktreeOutcome =
  // Nothing was moved and nothing was made: `lines` says why, git's own error included.
  | { kind: 'stop'; lines: WorktreeLine[] }
  // The session's folder should move to `path`; `lines` is the receipt, `back` its last line.
  | { kind: 'ready'; path: string; created: boolean; lines: WorktreeLine[]; back: string };

type GitRun = { ok: true; out: string } | { ok: false; error: string };

type GitOptions = { timeout?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv };

// Two of `tools/_treediff.ts`'s guards (#706): a planted `core.fsmonitor` or hook must not run in
// reika's own process. Its filter guard is left out on purpose: this makes a checkout the user
// works in, and a blanked driver (LFS, a decrypting filter) would write the wrong file contents.
//
// `detached` does two jobs. The child has no controlling terminal, so ssh cannot ask for a
// passphrase over the TUI and fails instead; and a kill reaches the whole group, since
// `worktree add` checks out in a child of its own.
function git(args: string[], cwd: string, opts: GitOptions = {}): Promise<GitRun> {
  const { timeout = GIT_TIMEOUT_MS, signal, env } = opts;
  return new Promise(done => {
    if (signal?.aborted) return done({ ok: false, error: 'cancelled' });
    const proc = spawn(
      'git',
      ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
      {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
        detached: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    let stopped: string | null = null;
    let killId: NodeJS.Timeout | undefined;
    proc.stdout.setEncoding('utf8').on('data', (s: string) => (stdout += s));
    proc.stderr.setEncoding('utf8').on('data', (s: string) => (stderr += s));
    const kill = (sig: NodeJS.Signals): void => {
      if (proc.pid === undefined) return;
      try {
        process.kill(-proc.pid, sig);
      } catch {
        proc.kill(sig);
      }
    };
    const stop = (why: string): void => {
      if (stopped !== null) return;
      stopped = why;
      // SIGTERM first: git removes a half-made worktree on it.
      kill('SIGTERM');
      killId = setTimeout(() => kill('SIGKILL'), KILL_GRACE_MS);
    };
    const onAbort = (): void => stop('cancelled');
    const onExit = (): void => kill('SIGTERM');
    const timer =
      timeout > 0 ? setTimeout(() => stop(`git timed out after ${timeout}ms`), timeout) : undefined;
    signal?.addEventListener('abort', onAbort, { once: true });
    process.once('exit', onExit);
    const settle = (run: GitRun): void => {
      clearTimeout(timer);
      clearTimeout(killId);
      signal?.removeEventListener('abort', onAbort);
      process.removeListener('exit', onExit);
      done(run);
    };
    proc.on('error', e => settle({ ok: false, error: e.message }));
    proc.on('close', code => {
      if (code === 0 && stopped === null) return settle({ ok: true, out: stdout });
      settle({
        ok: false,
        error: stopped ?? (firstLine(stderr) || `git exited with ${code ?? 'a signal'}`),
      });
    });
  });
}

// git's own line for the failure: a `fatal:`/`error:` line, since a command can print progress
// before it (`Preparing worktree …`), else whatever it did print.
function firstLine(s: string): string {
  const lines = s
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0);
  return lines.find(l => /^(fatal|error):/.test(l)) ?? lines[0] ?? '';
}

// What `git worktree list --porcelain` says, or null when this is not a repository.
export async function listWorktrees(cwd: string): Promise<WorktreeEntry[] | null> {
  const run = await git(['worktree', 'list', '--porcelain'], cwd);
  if (!run.ok) return null;
  const entries: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const line of run.out.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: realPath(line.slice('worktree '.length)) };
      entries.push(cur);
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    } else if (cur && (line === 'prunable' || line.startsWith('prunable '))) {
      const why = line.slice('prunable'.length).trim();
      cur.prunable = why || 'the folder is gone';
    }
  }
  return entries;
}

function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

// Makes the worktree or finds the one that already has that name, and hands the controller what
// to print. Never makes a name up (`foo-2`): every "taken" case either switches to the worktree
// that is there or says what is in the way.
export async function makeWorktree(
  cwd: string,
  name: string,
  signal?: AbortSignal,
): Promise<WorktreeOutcome> {
  const common = await git(['rev-parse', '--git-common-dir'], cwd);
  if (!common.ok) {
    return {
      kind: 'stop',
      lines: [warn(`/worktree needs a git repository — ${common.error || 'not a repository'}`)],
    };
  }
  // git answers relative to the real folder, so a symlinked cwd is resolved first.
  const gitDir = resolve(realPath(cwd), common.out.trim());
  // The main checkout, whichever worktree the session is in: the common git dir's parent.
  const mainRoot = dirname(gitDir);
  const listed = await listWorktrees(cwd);
  if (listed === null) {
    return {
      kind: 'stop',
      lines: [warn('/worktree needs a git repository — git worktree list failed')],
    };
  }
  const wantPath = worktreePathFor(mainRoot, name);
  const back = `/cd ${cwd}`;

  // Match on the branch, not the folder: git will not check `fix/foo` out a second time, so a
  // worktree already on the branch is the one to switch to wherever it sits.
  const onBranch = listed.find(w => w.branch === name);
  if (onBranch) {
    if (onBranch.prunable !== undefined) {
      return {
        kind: 'stop',
        lines: [
          warn(
            `Branch ${name} is listed at ${onBranch.path}, but its folder is gone (${onBranch.prunable}).`,
          ),
          plain('Run `git worktree prune` to clear it, then try again.'),
        ],
      };
    }
    return {
      kind: 'ready',
      path: onBranch.path,
      created: false,
      lines: await switched(onBranch),
      back,
    };
  }

  // A submodule's git dir is inside the parent repo's `.git`, and a bare or separate one is beside
  // no checkout, so its parent folder says nothing about where a worktree belongs.
  if (basename(gitDir) !== '.git') {
    return {
      kind: 'stop',
      lines: [
        warn(
          `/worktree cannot tell where to put the folder: this repository's git dir (${gitDir}) is not in its main checkout (a submodule, a bare repository or a separate git dir).`,
        ),
        plain(`Make it with \`git worktree add <path> -b ${name}\`, then \`/cd <path>\`.`),
      ],
    };
  }

  // A slash in the name can collide: `fix/foo` and `fix-foo` are both `../<repo>-fix-foo`.
  const atPath = listed.find(w => samePath(w.path, wantPath));
  if (atPath) {
    if (atPath.prunable !== undefined) {
      return {
        kind: 'stop',
        lines: [
          warn(
            `The worktree at ${atPath.path} is marked prunable — its folder is gone (${atPath.prunable}).`,
          ),
          plain('Run `git worktree prune` to clear it, then try again.'),
        ],
      };
    }
    const on = atPath.branch ? `branch ${atPath.branch}` : 'a detached HEAD';
    return {
      kind: 'stop',
      lines: [
        warn(`${atPath.path} is already a worktree, on ${on} — not branch ${name}.`),
        plain(`Nothing was created. Pick another name, or \`/cd ${atPath.path}\` to move there.`),
      ],
    };
  }
  if (existsSync(wantPath)) {
    return {
      kind: 'stop',
      lines: [warn(`${wantPath} already exists and is not a worktree of this repository.`)],
    };
  }

  const base = await pickBase(cwd, signal);
  if (signal?.aborted) return { kind: 'stop', lines: [plain(CANCELLED)] };
  if (base === null) {
    return { kind: 'stop', lines: [warn('Could not work out what to start the branch from.')] };
  }

  // The branch itself, after the fetch: local first, then on any remote. A remote-only branch is
  // refused rather than shadowed by a new local branch of the same name.
  const local = await git(['show-ref', '--verify', '--quiet', `refs/heads/${name}`], cwd);
  if (local.ok) {
    return {
      kind: 'stop',
      lines: [
        warn(`Branch ${name} already exists, and no worktree has it checked out.`),
        plain(`Attach it with: git worktree add ${wantPath} ${name}`),
      ],
    };
  }
  const remote = await remoteWithBranch(cwd, name);
  if (remote !== null) {
    return {
      kind: 'stop',
      lines: [
        warn(
          `Branch ${name} exists on ${remote} (as ${remote}/${name}) and there is no local branch.`,
        ),
        plain(`Attach it with: git worktree add ${wantPath} ${name}`),
      ],
    };
  }

  // --no-track: starting from `origin/main` must not set the new branch's upstream to it.
  const added = await git(
    ['worktree', 'add', '--no-track', '-b', name, wantPath, base.startRef],
    mainRoot,
    { timeout: CHECKOUT_TIMEOUT_MS, signal },
  );
  if (!added.ok) {
    const left = await undoBranch(mainRoot, name, wantPath, base.startRef);
    if (signal?.aborted)
      return { kind: 'stop', lines: left ? [plain('Cancelled.'), warn(left)] : [plain(CANCELLED)] };
    return {
      kind: 'stop',
      lines: [warn(`git worktree add failed — ${added.error}`), ...(left ? [warn(left)] : [])],
    };
  }

  const lines: WorktreeLine[] = [
    headline(
      `Worktree created: ${wantPath} — new branch ${name} from ${base.label} at ${base.commit}.`,
    ),
  ];
  if (base.note) lines.push(plain(base.note));
  const dirty = await isDirty(cwd);
  if (dirty) {
    lines.push(warn(`Uncommitted changes stay in the old checkout (${cwd}).`));
  }
  const lock = await lockfileIn(wantPath);
  if (lock) {
    lines.push(
      plain(
        `No node_modules here yet (${lock} is in the new worktree) — nothing was installed; run your install there if you need one.`,
      ),
    );
  }
  return { kind: 'ready', path: wantPath, created: true, lines, back };
}

// A failed `worktree add` removes its folder but keeps the branch it made, and that branch would
// refuse the retry. Deleted only while it is still at the commit it started from. When the folder
// is still there nothing is removed, and the returned line names it.
async function undoBranch(
  mainRoot: string,
  name: string,
  path: string,
  startRef: string,
): Promise<string | null> {
  if (existsSync(path)) {
    return `A partial checkout is at ${path}. Remove it with: git worktree remove --force ${path}`;
  }
  const at = await git(['rev-parse', '--verify', '--quiet', `${startRef}^{commit}`], mainRoot);
  if (at.ok) await git(['update-ref', '-d', `refs/heads/${name}`, at.out.trim()], mainRoot);
  return null;
}

// Switching to a worktree that already has the branch: useful, but it may be behind the default
// branch, so the receipt says which branch it is and whether anything is uncommitted there.
async function switched(w: WorktreeEntry): Promise<WorktreeLine[]> {
  const dirty = await isDirty(w.path);
  const state = dirty ? 'with uncommitted changes' : 'clean';
  return [
    headline(`Switched to worktree: ${w.path} — branch ${w.branch ?? '(detached)'}, ${state}.`),
    plain('It may be behind the default branch — that checkout was already there.'),
  ];
}

function samePath(a: string, b: string): boolean {
  return realPath(a) === realPath(b) || resolve(a) === resolve(b);
}

// `git status --porcelain` with nothing of its own to run: untracked files count (they stay in
// the old checkout like any other change), a submodule's status is not ours to walk.
async function isDirty(cwd: string): Promise<boolean> {
  const run = await git(['status', '--porcelain', '--ignore-submodules=all'], cwd, {
    env: { GIT_LFS_SKIP_SMUDGE: '1' },
  });
  return run.ok && run.out.trim().length > 0;
}

// The project's lockfile, as the new checkout has it.
async function lockfileIn(path: string): Promise<string | null> {
  return LOCKFILES.find(f => existsSync(resolve(path, f))) ?? null;
}

// The branch a new worktree starts from: the remote's default branch after a fetch, so branching
// off another feature branch by accident cannot happen. When the fetch fails (offline), the copy
// of it the last fetch left, then the local branch of that name. Only a repo with none of those
// starts from the current HEAD, and every base but a freshly fetched one comes with a note.
async function pickBase(cwd: string, signal?: AbortSignal): Promise<WorktreeBase | null> {
  const remotes = await git(['remote'], cwd);
  const list = remotes.ok
    ? remotes.out
        .split('\n')
        .map(s => s.trim())
        .filter(Boolean)
    : [];
  const remote = list.includes('origin') ? 'origin' : list[0];
  let failed: string | null = null;
  if (remote !== undefined) {
    const fetched = await git(['fetch', '--no-tags', remote], cwd, {
      timeout: FETCH_TIMEOUT_MS,
      signal,
    });
    if (!fetched.ok) failed = fetched.error;
  }
  const why =
    remote === undefined
      ? 'the repository has no remote'
      : failed !== null
        ? `the fetch of ${remote} failed (${failed})`
        : `${remote} has no default branch ref`;

  // What the remote calls its default, then the usual two names; on the remote, then locally.
  const names = ['main', 'master'];
  const found: { ref: string; label: string; remoteRef: boolean }[] = [];
  if (remote !== undefined) {
    const prefix = `refs/remotes/${remote}/`;
    const head = await git(['symbolic-ref', '--quiet', `${prefix}HEAD`], cwd);
    const named = head.ok ? head.out.trim() : '';
    if (named.startsWith(prefix)) names.unshift(named.slice(prefix.length));
    for (const n of names) {
      found.push({ ref: `${prefix}${n}`, label: `${remote}/${n}`, remoteRef: true });
    }
  }
  for (const n of names) found.push({ ref: `refs/heads/${n}`, label: n, remoteRef: false });
  for (const cand of found) {
    const commit = await shortCommit(cwd, cand.ref);
    if (commit === null) continue;
    const note = !cand.remoteRef
      ? `Started from the local ${cand.label}: ${why}.`
      : failed !== null
        ? `Started from the last fetched ${cand.label}, which may be behind: ${why}.`
        : undefined;
    return { startRef: cand.ref, label: cand.label, commit, ...(note ? { note } : {}) };
  }
  const commit = await shortCommit(cwd, 'HEAD');
  if (commit === null) return null;
  return {
    startRef: 'HEAD',
    label: 'HEAD',
    commit,
    note: `Started from the current HEAD: ${why}, and there is no main or master.`,
  };
}

async function shortCommit(cwd: string, ref: string): Promise<string | null> {
  const run = await git(['rev-parse', '--short', '--verify', '--quiet', `${ref}^{commit}`], cwd);
  const out = run.ok ? run.out.trim() : '';
  return out ? out : null;
}

// The remote (if any) that has `refs/remotes/<remote>/<name>`: a branch that exists only there is
// refused too, or the new branch of the same name would be an unrelated one.
async function remoteWithBranch(cwd: string, name: string): Promise<string | null> {
  const run = await git(['for-each-ref', '--format=%(refname)', `refs/remotes/*/${name}`], cwd);
  if (!run.ok) return null;
  const ref = run.out
    .split('\n')
    .map(s => s.trim())
    .find(Boolean);
  if (!ref) return null;
  return ref.slice('refs/remotes/'.length, ref.length - name.length - 1);
}
