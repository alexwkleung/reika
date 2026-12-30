import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runningSandboxed } from '../tools/_sandbox.js';
import {
  listWorktrees,
  makeWorktree,
  parseWorktreeArgs,
  worktreeDirName,
  worktreePathFor,
  worktreePromptOf,
} from './worktree.js';

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

// The marker in the base commit of a fresh fixture, so a test can assert which commit a new branch
// started from.
let base: string;
let remote: string;
let repo: string;

function seed(dir: string, file: string, text: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), text);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', `${file}: ${text.trim()}`);
  return git(dir, 'rev-parse', '--short', 'HEAD');
}

describe('parseWorktreeArgs', () => {
  it('takes the first word as the name and the rest as the prompt', () => {
    expect(parseWorktreeArgs('1418')).toEqual({ name: '1418', prompt: '' });
    expect(parseWorktreeArgs('  fix/foo  work on issue 1418 ')).toEqual({
      name: 'fix/foo',
      prompt: 'work on issue 1418',
    });
  });

  it('refuses a missing name and a name git would read as a flag or the ref grammar refuses', () => {
    expect(parseWorktreeArgs('   ')).toEqual({
      error: expect.stringContaining('Usage: /worktree'),
    });
    for (const bad of ['-x', 'a..b', 'foo/', '/foo', 'a//b', 'x.lock', '@', 'a~b']) {
      expect(parseWorktreeArgs(bad), bad).toEqual({ error: expect.any(String) });
    }
    const flag = parseWorktreeArgs('-x work');
    expect('error' in flag ? flag.error : '').toContain('cannot start with "-"');
  });

  it('names the folder with dashes and sits beside the main checkout', () => {
    expect(worktreeDirName('fix/foo')).toBe('fix-foo');
    expect(worktreePathFor('/a/repo', 'fix/foo')).toBe('/a/repo-fix-foo');
  });

  it('reads the prompt off a /worktree line for the questions asked before it runs', () => {
    expect(worktreePromptOf('/worktree 1418 work on issue 1418')).toBe('work on issue 1418');
    expect(worktreePromptOf('/worktree 1418')).toBeNull();
    expect(worktreePromptOf('/worktree')).toBeNull();
    expect(worktreePromptOf('/plan 1418 work')).toBeNull();
  });
});

// The fixtures create git repos, which the sandbox refuses: skipped when a model runs the suite.
describe.skipIf(runningSandboxed())('makeWorktree', () => {
  // A bare remote, and a clone of it: one project in temp with a real `origin` and `origin/HEAD`.
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'reika-worktree-')));
    const seedDir = join(base, 'seed');
    seed(seedDir, 'README.md', 'base\n');
    remote = join(base, 'remote.git');
    git(base, 'clone', '-q', '--bare', seedDir, remote);
    repo = join(base, 'app');
    git(base, 'clone', '-q', remote, repo);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });
  it('makes ../<repo>-<name> on a new branch from the remote default, not the current branch', async () => {
    // The current branch is a feature with its own commit; origin/main moves on independently.
    git(repo, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(repo, 'f.txt'), 'feature\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'feature work');
    const elsewhere = join(base, 'elsewhere');
    git(base, 'clone', '-q', remote, elsewhere);
    writeFileSync(join(elsewhere, 'm.txt'), 'main moved\n');
    git(elsewhere, 'add', '.');
    git(elsewhere, 'commit', '-q', '-m', 'main moved');
    git(elsewhere, 'push', '-q');
    const mainSha = git(elsewhere, 'rev-parse', '--short', 'HEAD');

    const out = await makeWorktree(repo, '1418');

    const path = join(base, 'app-1418');
    expect(out).toEqual({
      kind: 'ready',
      path,
      created: true,
      lines: [
        {
          content: `Worktree created: ${path} — new branch 1418 from origin/main at ${mainSha}.`,
          tone: 'info',
          emphasis: 'lead',
        },
      ],
      back: `/cd ${repo}`,
    });
    expect(git(path, 'branch', '--show-current')).toBe('1418');
    expect(git(path, 'rev-parse', '--short', 'HEAD')).toBe(mainSha);
    expect(existsSync(join(path, 'f.txt'))).toBe(false);
    // The fetch is what made origin/main current: the branch is at the remote's commit, not the
    // clone's stale one.
    expect(git(repo, 'rev-parse', '--short', 'origin/main')).toBe(mainSha);
  });

  it('starts from the last fetched default branch when the fetch fails, and says so', async () => {
    // The default is neither main nor master, and the session is on a feature branch.
    git(repo, 'push', '-q', 'origin', 'main:develop');
    git(repo, 'fetch', '-q');
    git(repo, 'remote', 'set-head', 'origin', 'develop');
    const sha = git(repo, 'rev-parse', '--short', 'origin/develop');
    git(repo, 'checkout', '-q', '-b', 'feature');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'feature work');
    git(repo, 'branch', '-q', '-D', 'main');
    git(repo, 'remote', 'set-url', 'origin', join(base, 'gone.git'));

    const out = await makeWorktree(repo, '1418');

    expect(out.kind).toBe('ready');
    if (out.kind !== 'ready') return;
    expect(out.lines[0]?.content).toBe(
      `Worktree created: ${join(base, 'app-1418')} — new branch 1418 from origin/develop at ${sha}.`,
    );
    expect(out.lines[1]?.content).toMatch(
      /^Started from the last fetched origin\/develop, which may be behind: the fetch of origin failed \(/,
    );
    expect(git(join(base, 'app-1418'), 'rev-parse', '--short', 'HEAD')).toBe(sha);
  });

  it('starts from the local default branch when there is no remote', async () => {
    git(repo, 'remote', 'remove', 'origin');
    const out = await makeWorktree(repo, '1418');
    expect(out.kind === 'ready' && out.lines[1]?.content).toBe(
      'Started from the local main: the repository has no remote.',
    );
  });

  // A smudge driver that never finishes stands in for a long checkout.
  const slowCheckout = (): string => {
    const started = join(base, 'started');
    writeFileSync(join(repo, '.gitattributes'), '*.big filter=slow\n');
    writeFileSync(join(repo, 'a.big'), 'x\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'big');
    git(repo, 'push', '-q');
    git(repo, 'config', 'filter.slow.smudge', `touch '${started}'; sleep 60`);
    return started;
  };

  it('cancels mid-checkout and leaves neither the folder nor the branch, so a retry works', async () => {
    const started = slowCheckout();
    const ac = new AbortController();
    const making = makeWorktree(repo, '1418', ac.signal);
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 10_000 });
    ac.abort();

    expect(await making).toEqual({
      kind: 'stop',
      lines: [{ content: 'Cancelled. Nothing was created.' }],
    });
    expect(existsSync(join(base, 'app-1418'))).toBe(false);
    expect(git(repo, 'branch', '--list', '1418')).toBe('');
    git(repo, 'config', '--unset', 'filter.slow.smudge');
    expect(await makeWorktree(repo, '1418')).toMatchObject({ kind: 'ready', created: true });
  });

  it('creates nothing when cancelled before the checkout', async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await makeWorktree(repo, '1418', ac.signal)).toEqual({
      kind: 'stop',
      lines: [{ content: 'Cancelled. Nothing was created.' }],
    });
    expect(git(repo, 'branch', '--list', '1418')).toBe('');
  });

  it('checks files out through the filters, with the LFS download left on', async () => {
    writeFileSync(join(repo, '.gitattributes'), '*.big filter=env\n');
    writeFileSync(join(repo, 'a.big'), 'pointer\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'big');
    git(repo, 'push', '-q');
    git(repo, 'config', 'filter.env.smudge', 'echo "skip=$GIT_LFS_SKIP_SMUDGE"');
    await makeWorktree(repo, '1418');
    expect(readFileSync(join(base, 'app-1418', 'a.big'), 'utf8')).toBe('skip=\n');
  });

  it('gives ssh no terminal to ask for a passphrase on', async () => {
    const tty = join(base, 'tty');
    git(repo, 'remote', 'set-url', 'origin', 'ssh://git@example.com/app.git');
    git(
      repo,
      'config',
      'core.sshCommand',
      `sh -c '(: < /dev/tty) 2>/dev/null && echo yes > "${tty}" || echo no > "${tty}"; exit 1' --`,
    );
    await makeWorktree(repo, '1418');
    expect(readFileSync(tty, 'utf8')).toBe('no\n');
  });

  it('resolves a symlinked session folder before finding the main checkout', async () => {
    mkdirSync(join(repo, 'packages', 'web'), { recursive: true });
    mkdirSync(join(base, 'links'));
    const link = join(base, 'links', 'web');
    symlinkSync(join(repo, 'packages', 'web'), link);
    expect(await makeWorktree(link, '1418')).toMatchObject({
      kind: 'ready',
      path: join(base, 'app-1418'),
    });
  });

  it('refuses a submodule, a bare repository and a separate git dir', async () => {
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', remote, 'sub');
    const separate = join(base, 'separate');
    git(base, 'clone', '-q', '--separate-git-dir', join(base, 'store'), remote, separate);
    for (const cwd of [join(repo, 'sub'), remote, separate]) {
      const out = await makeWorktree(cwd, '1418');
      expect(out, cwd).toMatchObject({
        kind: 'stop',
        lines: [
          { content: expect.stringContaining('cannot tell where to put the folder'), tone: 'warn' },
          { content: expect.any(String) },
        ],
      });
      expect(git(cwd, 'branch', '--list', '1418'), cwd).toBe('');
    }
  });

  it('keeps a slash in the branch and turns it into a dash in the folder', async () => {
    const out = await makeWorktree(repo, 'fix/foo');
    expect(out).toMatchObject({ kind: 'ready', path: join(base, 'app-fix-foo'), created: true });
    expect(git(join(base, 'app-fix-foo'), 'branch', '--show-current')).toBe('fix/foo');
  });

  it('leaves the old checkout dirty and says the changes stay there', async () => {
    writeFileSync(join(repo, 'wip.txt'), 'not committed\n');
    const out = await makeWorktree(repo, '1418');
    expect(out.kind).toBe('ready');
    if (out.kind !== 'ready') return;
    expect(out.lines).toContainEqual({
      content: `Uncommitted changes stay in the old checkout (${repo}).`,
      tone: 'warn',
    });
    expect(existsSync(join(repo, 'wip.txt'))).toBe(true);
    expect(existsSync(join(base, 'app-1418', 'wip.txt'))).toBe(false);
  });

  it('says a new worktree has no node_modules when the project has a lockfile', async () => {
    writeFileSync(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'lockfile');
    git(repo, 'push', '-q');
    const out = await makeWorktree(repo, '1418');
    expect(out.kind).toBe('ready');
    if (out.kind !== 'ready') return;
    expect(out.lines.map(l => l.content).join('\n')).toMatch(
      /No node_modules here yet \(pnpm-lock\.yaml/,
    );
    expect(out.lines.map(l => l.content).join('\n')).toMatch(/nothing was installed/);
    expect(existsSync(join(base, 'app-1418', 'node_modules'))).toBe(false);
  });

  it('names the main checkout even when the session is already in a worktree', async () => {
    const first = await makeWorktree(repo, '1418');
    expect(first.kind).toBe('ready');
    // From inside ../app-1418, the next one is ../app-1419 — never ../app-1418-1419.
    const nested = await makeWorktree(join(base, 'app-1418'), '1419');
    expect(nested).toMatchObject({ kind: 'ready', path: join(base, 'app-1419'), created: true });
    expect(existsSync(join(base, 'app-1419'))).toBe(true);
    expect(existsSync(join(base, 'app-1418-1419'))).toBe(false);
  });

  it('switches to the worktree that already has the branch, wherever it sits', async () => {
    // A worktree somewhere else entirely, on that branch.
    const held = join(base, 'held');
    git(repo, 'worktree', 'add', '-q', '-b', 'fix/foo', held);
    const out = await makeWorktree(repo, 'fix/foo');
    expect(out).toEqual({
      kind: 'ready',
      path: held,
      created: false,
      lines: [
        {
          content: `Switched to worktree: ${held} — branch fix/foo, clean.`,
          tone: 'info',
          emphasis: 'lead',
        },
        { content: 'It may be behind the default branch — that checkout was already there.' },
      ],
      back: `/cd ${repo}`,
    });
    expect(existsSync(join(base, 'app-fix-foo'))).toBe(false);
  });

  it('says whether the existing worktree has uncommitted changes', async () => {
    const held = join(base, 'held');
    git(repo, 'worktree', 'add', '-q', '-b', 'wip', held);
    writeFileSync(join(held, 'dirty.txt'), 'x\n');
    const out = await makeWorktree(repo, 'wip');
    expect(out.kind).toBe('ready');
    if (out.kind !== 'ready') return;
    expect(out.created).toBe(false);
    expect(out.lines[0]?.content).toContain('branch wip, with uncommitted changes');
  });

  it('refuses a folder that is a worktree on another branch, naming that branch', async () => {
    // fix-foo and fix/foo both map to ../app-fix-foo.
    git(repo, 'worktree', 'add', '-q', '-b', 'fix-foo', join(base, 'app-fix-foo'));
    const out = await makeWorktree(repo, 'fix/foo');
    expect(out.kind).toBe('stop');
    if (out.kind !== 'stop') return;
    expect(out.lines[0]?.content).toBe(
      `${join(base, 'app-fix-foo')} is already a worktree, on branch fix-foo — not branch fix/foo.`,
    );
    expect(out.lines[1]?.content).toContain('Nothing was created');
    expect(git(repo, 'branch', '--list', 'fix/foo')).toBe('');
  });

  it('refuses a folder that exists and is not a worktree', async () => {
    mkdirSync(join(base, 'app-1418'));
    const out = await makeWorktree(repo, '1418');
    expect(out).toEqual({
      kind: 'stop',
      lines: [
        {
          content: `${join(base, 'app-1418')} already exists and is not a worktree of this repository.`,
          tone: 'warn',
        },
      ],
    });
  });

  it('says so and suggests a prune when the worktree folder was removed by hand', async () => {
    const gone = join(base, 'app-1418');
    git(repo, 'worktree', 'add', '-q', '-b', '1418', gone);
    rmSync(gone, { recursive: true, force: true });
    expect((await listWorktrees(repo))?.some(w => w.prunable !== undefined)).toBe(true);

    const out = await makeWorktree(repo, '1418');
    expect(out.kind).toBe('stop');
    if (out.kind !== 'stop') return;
    expect(out.lines[0]?.content).toContain(
      `Branch 1418 is listed at ${gone}, but its folder is gone`,
    );
    expect(out.lines[1]?.content).toContain('git worktree prune');
  });

  it('refuses a branch that exists with no worktree, and gives the attach command', async () => {
    git(repo, 'branch', 'only-branch');
    const out = await makeWorktree(repo, 'only-branch');
    expect(out).toEqual({
      kind: 'stop',
      lines: [
        {
          content: 'Branch only-branch already exists, and no worktree has it checked out.',
          tone: 'warn',
        },
        {
          content: `Attach it with: git worktree add ${join(base, 'app-only-branch')} only-branch`,
        },
      ],
    });
  });

  it('refuses a branch that exists only on the remote', async () => {
    const elsewhere = join(base, 'elsewhere');
    git(base, 'clone', '-q', remote, elsewhere);
    git(elsewhere, 'checkout', '-q', '-b', 'from-remote');
    writeFileSync(join(elsewhere, 'r.txt'), 'r\n');
    git(elsewhere, 'add', '.');
    git(elsewhere, 'commit', '-q', '-m', 'remote branch');
    git(elsewhere, 'push', '-q', 'origin', 'from-remote');

    const out = await makeWorktree(repo, 'from-remote');
    expect(out.kind).toBe('stop');
    if (out.kind !== 'stop') return;
    expect(out.lines[0]?.content).toBe(
      'Branch from-remote exists on origin (as origin/from-remote) and there is no local branch.',
    );
    expect(git(repo, 'branch', '--list', 'from-remote')).toBe('');
  });

  it('reports git’s own error when worktree add fails', async () => {
    // A component starting with a dot: git refuses the ref, after our own check let it through.
    const out = await makeWorktree(repo, 'foo/.bar');
    expect(out.kind).toBe('stop');
    if (out.kind !== 'stop') return;
    expect(out.lines).toHaveLength(1);
    expect(out.lines[0]?.content).toMatch(/^git worktree add failed — fatal: /);
    expect(existsSync(join(base, 'app-foo-.bar'))).toBe(false);
  });

  it('says what is in the way when the session is not in a git repo', async () => {
    const plain = join(base, 'plain');
    mkdirSync(plain);
    const out = await makeWorktree(plain, '1418');
    expect(out.kind).toBe('stop');
    if (out.kind !== 'stop') return;
    expect(out.lines[0]?.content).toMatch(/^\/worktree needs a git repository — fatal: /);
  });
});
