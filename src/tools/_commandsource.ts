import { relative, isAbsolute } from 'node:path';
import { scanHeredocs } from './_heredoc.js';
import { writeTargets } from './_writetargets.js';
import { spillResult } from './_spill.js';
import type { CommandSource } from '../types.js';

// EXPERIMENT (REIKA_AGE_RAN_SUMMARY, #1177, default off). A bash result's summary carries the whole
// command (`Ran: <command> (…)`), so once #1126 stubs the call's arguments the summary is the last
// copy of a heredoc, and it rides every request until a fold: 10–15% of the request at a fold in
// the aging replay. Shortening it alone took the template away from models that rewrite a file
// through `cat > f <<'EOF'` with small changes (108 replay cases with no other copy), so a stub
// always says where the full text still is: the one file a heredoc wrote, or the command saved to
// the spill dir. A command with neither is never stubbed.
export const AGE_RAN_SUMMARY = process.env.REIKA_AGE_RAN_SUMMARY === '1';

// Matches stubCallArgs' own floor (AGED_ARGS_MIN_CHARS): below it the call's arguments are never
// stubbed, so the summary is not the last copy of anything.
export const RAN_SUMMARY_STUB_MIN_CHARS = 300;

// Where the full text of a long command can be read again. Async because the spill arm writes a
// file; null when the flag is off, the command is short, or nothing could be pointed at.
export async function commandSource(command: string, cwd: string): Promise<CommandSource | null> {
  if (!AGE_RAN_SUMMARY || command.length < RAN_SUMMARY_STUB_MIN_CHARS) return null;
  const file = heredocTarget(command, cwd);
  if (file) return { kind: 'file', path: file };
  const ref = await spillResult('cmd', command);
  return ref ? { kind: 'spill', path: ref.path } : null;
}

// The one project file a heredoc wrote. A heredoc with several targets, or one outside the project,
// gets the spill copy instead: a pointer at a file the model does not own reads as an invitation.
function heredocTarget(command: string, cwd: string): string | undefined {
  if (scanHeredocs(command).heredocs.length === 0) return undefined;
  const targets = writeTargets(command, cwd);
  if (targets.length !== 1) return undefined;
  const rel = relative(cwd, targets[0]);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  return rel;
}
