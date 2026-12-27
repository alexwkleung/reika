import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import type * as NodeOs from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noticeLead } from '../display/scrollbackrules.js';
import type { ToolResult } from '../types.js';
import { withNewWorktreeNote } from './_newworktree.js';
import { runningSandboxed } from './_sandbox.js';

// The fixtures live in the real temp dir, which the note leaves out, so `tmpdir()` points elsewhere.
const temp = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async original => {
  const os = await original<typeof NodeOs>();
  return { ...os, tmpdir: () => temp.dir || os.tmpdir() };
});

let base: string;
let cwd: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
const add = (path: string, result: ToolResult = { summary: 'Ran', payload: 'out' }) =>
  withNewWorktreeNote(`git worktree add ${path}`, { cwd }, async () => {
    git('worktree', 'add', path);
    return result;
  });

// Creates git repos, which the sandbox refuses: skipped when a model runs the suite (#1176). Linux's
// temp dir is `/tmp` itself, which the note always leaves out.
describe.skipIf(runningSandboxed() || realpathSync(tmpdir()) === '/tmp')(
  'withNewWorktreeNote',
  () => {
    beforeEach(() => {
      base = realpathSync(mkdtempSync(join(tmpdir(), 'reika-newwt-')));
      cwd = join(base, 'main');
      temp.dir = join(base, 'temp');
      mkdirSync(cwd);
      mkdirSync(temp.dir);
      git('init', '-q');
      git(
        '-c',
        'user.name=a',
        '-c',
        'user.email=a@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'i',
      );
    });
    afterEach(() => {
      temp.dir = '';
      rmSync(base, { recursive: true, force: true });
    });

    it('tells the user how to move there, and the model that it cannot', async () => {
      const result = await add('../wt');
      const wt = join(base, 'wt');
      expect(result.notice).toEqual({
        tone: 'info',
        emphasis: 'lead',
        content: `Worktree created: ${wt}. To have the model work there, type \`/cd ${wt}\`, then send your next message.`,
      });
      expect(noticeLead(result.notice?.content ?? '')).toBe('Worktree created:');
      expect(result.payload).toMatch(/^out\n\n\(reika: the new worktree /);
      expect(result.payload).toContain('Only the user can move the session');
    });

    it('keeps a notice the run already carried', async () => {
      const notice = { tone: 'warn' as const, content: 'first' };
      const result = await add('../wt', { summary: 'Ran', notice });
      expect(result.notice?.tone).toBe('warn');
      expect(result.notice?.content).toMatch(/^first\nWorktree created: /);
    });

    it('says nothing for one inside the project or in temp', async () => {
      for (const path of ['nested', '../temp/wt']) {
        expect(await add(path), path).toEqual({ summary: 'Ran', payload: 'out' });
      }
    });

    it('says nothing when no worktree was made', async () => {
      const failed: ToolResult = { summary: 'Ran', payload: 'fatal' };
      const run = async () => failed;
      expect(await withNewWorktreeNote('git worktree add ../wt', { cwd }, run)).toBe(failed);
    });
  },
);
