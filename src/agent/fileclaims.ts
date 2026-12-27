import { relative } from 'node:path';
import { realTarget, resolveUserPath } from '../tools/_paths.js';
import type { ChangedFile, Tool, ToolResult } from '../types.js';

// Subagents running at the same time share one working tree (#1329). The first to edit a file owns
// it until the round ends, and another's edit to it is refused and handed to the parent. Claims, not
// a worktree or folder copy each: those need git or a merge step, and a task that names a file by
// its absolute path would reach the original from inside a copy anyway.
type Claim = { owner: number; landed: boolean };

export type SubagentFiles = {
  // Null when the file is this subagent's to edit, else the number of the one that has it.
  claim: (key: string, path: string) => number | null;
  // `edit` is what landed, null when nothing did.
  settle: (key: string, path: string, edit: Omit<ChangedFile, 'path'> | null) => void;
  changed: () => ChangedFile[];
  refused: () => string[];
};

export function createFileClaims(): (owner: number) => SubagentFiles {
  const claims = new Map<string, Claim>();
  return owner => {
    const changed = new Map<string, ChangedFile>();
    const refused = new Map<string, string>();
    return {
      claim: (key, path) => {
        const held = claims.get(key);
        if (held && held.owner !== owner) {
          refused.set(key, path);
          return held.owner;
        }
        if (!held) claims.set(key, { owner, landed: false });
        return null;
      },
      // A failed or declined first edit gives the file back, or a guess at a path would lock it.
      settle: (key, path, edit) => {
        const held = claims.get(key);
        if (held?.owner !== owner) return;
        if (edit) {
          held.landed = true;
          const before = changed.get(key);
          changed.set(key, {
            path,
            added: (before?.added ?? 0) + edit.added,
            removed: (before?.removed ?? 0) + edit.removed,
          });
          refused.delete(key);
        } else if (!held.landed) claims.delete(key);
      },
      changed: () => [...changed.values()],
      refused: () => [...refused.values()],
    };
  };
}

// Lowercased because macOS and Windows volumes usually ignore case. Where one does not, two names
// differing only in case share a claim, which costs a refusal and never an overwrite.
function claimKey(full: string): string {
  return realTarget(full).normalize('NFC').toLowerCase();
}

export function claimedEditTool(
  tool: Tool,
  files: SubagentFiles,
  beforeEdit: (name: string, args: Record<string, unknown>) => Promise<void>,
): Tool {
  return {
    ...tool,
    run: async (args, ctx): Promise<ToolResult> => {
      if (typeof args.path !== 'string' || !args.path) return tool.run(args, ctx);
      const full = resolveUserPath(ctx.cwd, args.path);
      const path = relative(ctx.cwd, full) || args.path;
      const key = claimKey(full);
      const other = files.claim(key, path);
      if (other !== null) {
        return {
          summary:
            `${tool.name === 'write' ? 'Write' : 'Edit'} refused: subagent ${other} is changing ` +
            `${path}. Do not retry it. Put the exact change it needs in your report, and carry on ` +
            'with your other files.',
        };
      }
      let landed: ToolResult['diff'];
      try {
        await beforeEdit(tool.name, args);
        const result = await tool.run(args, ctx);
        landed = result.diff;
        return result;
      } finally {
        files.settle(key, path, landed ?? null);
      }
    },
  };
}

export function buildRefusedEditsNote(paths: string[]): string {
  return (
    `(reika: this subagent's edits to ${paths.join(', ')} were refused, because another subagent ` +
    'was changing the same file. Read the file as it is now and make the missing change yourself.)'
  );
}
