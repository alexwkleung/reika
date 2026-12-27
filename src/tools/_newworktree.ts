import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import type { ToolContext, ToolResult } from '../types.js';
import { underSandboxWritePath } from './_sandboxpaths.js';
import { homeRelative } from './_treediff.js';

const WORKTREE_ADD_RE = /\bworktree\s+add\b/;
const LIST_TIMEOUT_MS = 5_000;

// A worktree an approved `git worktree add` makes beside the project is one this session can barely
// write to, and only the user can `/cd` into it. Unsaid, the model met that as one refused write
// after another. Found by comparing git's own list, not by reading the path out of the command.
export async function withNewWorktreeNote(
  command: string,
  ctx: Pick<ToolContext, 'cwd' | 'sandboxWritePaths'>,
  run: () => Promise<ToolResult>,
): Promise<ToolResult> {
  if (!WORKTREE_ADD_RE.test(command)) return run();
  const before = await worktreePaths(ctx.cwd);
  const result = await run();
  if (before === null) return result;
  const after = (await worktreePaths(ctx.cwd)) ?? [];
  const created = after.filter(p => !before.includes(p));
  const outside = await unwritable(created, ctx);
  if (outside.length === 0) return result;
  const lines = outside.map(p => {
    const shown = homeRelative(p);
    // The colon ends the lead both front ends tint (`noticeLead`).
    return `Worktree created: ${shown}. To have the model work there, type \`/cd ${shown}\`, then send your next message.`;
  });
  return {
    ...result,
    payload: (result.payload ?? '') + modelNote(outside),
    notice: {
      ...(result.notice ?? { emphasis: 'lead' }),
      tone: result.notice?.tone ?? 'info',
      content: [result.notice?.content, ...lines].filter(Boolean).join('\n'),
    },
  };
}

function modelNote(paths: string[]): string {
  return (
    `\n\n(reika: the new worktree ${paths.join(', ')} is outside this session's project, so writes ` +
    'there need the user to approve them or are refused. Only the user can move the session: ask ' +
    `them to type \`/cd ${paths[0]}\` before you change files there. Reading it works from here.)`
  );
}

// Temp dirs are left out: the sandbox lets commands write there, and a worktree in one is usually a
// throwaway check, not a place to move the session to.
async function unwritable(
  paths: string[],
  ctx: Pick<ToolContext, 'cwd' | 'sandboxWritePaths'>,
): Promise<string[]> {
  if (paths.length === 0) return [];
  const writable = await Promise.all(
    [ctx.cwd, tmpdir(), '/tmp', '/var/tmp'].map(d => realpath(d).catch(() => d)),
  );
  return paths.filter(
    p =>
      !writable.some(d => p === d || p.startsWith(`${d}/`)) &&
      !underSandboxWritePath(p, ctx.sandboxWritePaths ?? []),
  );
}

function worktreePaths(cwd: string): Promise<string[] | null> {
  return new Promise(resolve => {
    execFile(
      'git',
      ['worktree', 'list', '--porcelain'],
      { cwd, timeout: LIST_TIMEOUT_MS },
      (err, stdout) => {
        if (err) return resolve(null);
        resolve([...stdout.matchAll(/^worktree (.+)$/gm)].map(m => m[1]));
      },
    );
  });
}
