import { basename, dirname } from 'node:path';
import { scrubPaths } from '../ui/paths.js';
import type { ResumeRequest } from '../launchflags.js';
import {
  listProjectSessions,
  listSessions,
  projectHistoryDir,
  type SessionEntry,
} from './sessions.js';

// `--continue` and `--resume` (launchflags.ts): what the request comes to in this project, settled
// before a front end starts so an unknown id is an error in the shell.

export type LaunchResume =
  | { kind: 'entry'; entry: SessionEntry }
  | { kind: 'pick' }
  | { kind: 'notice'; text: string };

const stemOf = (path: string): string => basename(path, '.jsonl');

// The random tail of `2026-12-27T05-56-52-284Z-8d90ed`: short enough to retype.
export function shortSessionId(path: string): string {
  return stemOf(path).split('-').at(-1)!;
}

// Throws on an id that names no session here, or more than one. With no `dir` this reads the
// whole repo's sessions (#1426), as `/resume` does; `dir` names one directory to list instead.
export async function resolveLaunchResume(
  request: ResumeRequest,
  cwd: string,
  dir?: string,
): Promise<LaunchResume> {
  if (request.kind === 'pick') return { kind: 'pick' };
  const entries = dir ? await listSessions(dir) : await listProjectSessions(cwd);
  if (request.kind === 'latest') {
    return entries.length > 0
      ? { kind: 'entry', entry: entries[0] }
      : {
          kind: 'notice',
          text: 'No saved session in this project to continue, so this is a new one.',
        };
  }
  const id = stemOf(request.id).toLowerCase();
  const matches = entries.filter(
    e => stemOf(e.path).toLowerCase() === id || shortSessionId(e.path).toLowerCase() === id,
  );
  if (matches.length === 1) return { kind: 'entry', entry: matches[0] };
  if (matches.length === 0) {
    throw new Error(
      `no saved session "${request.id}" in this project; reika --resume lists the ones it has`,
    );
  }
  const list = matches.map(e => `  ${stemOf(e.path)}  ${e.title ?? 'untitled'}`).join('\n');
  throw new Error(`"${request.id}" matches more than one session; use the full name:\n${list}`);
}

// The command that reopens a session, or null when nothing was saved. It is looked up by project,
// so a session begun after a `/cd` says which directory to run it in. A session continued in
// another worktree's history directory (#1426) is still found by `--resume <id>` from either
// folder, since the lookup covers the repo; its file stays in the old directory.
export function resumeCommand(
  sessionPath: string | null,
  dirs: { launch: string; current: string },
  program = 'reika',
  dirOf: (cwd: string) => string = projectHistoryDir,
): string | null {
  if (!sessionPath) return null;
  const command = `${program} --resume ${shortSessionId(sessionPath)}`;
  const saved = dirname(sessionPath);
  if (saved === dirOf(dirs.launch)) return command;
  const inCurrent = `${command}  (in ${scrubPaths(dirs.current, dirs.launch)})`;
  if (saved === dirOf(dirs.current)) return inCurrent;
  // os.homedir()/.config/reika/history/projects/<slug>-<hash>: any project dir's session is
  // reachable from any folder of its repo, which after a `/cd` is the current one's and may not be
  // the launch folder's. Another history root's dirs are not named here.
  if (basename(dirname(saved)) !== 'projects') return null;
  return dirs.current === dirs.launch ? command : inCurrent;
}
