import { formatDurationMs, toolVerb } from './format.js';

// One subagent of a round running several at once (#1140), as a front end draws it while it runs.
// Its messages are held until it finishes, so this row is all that says it is moving.
export type SubagentRow = {
  task: string;
  // Its latest call, null before the first. `returnedAt` is set while the model is writing again.
  call: { name: string; target: string; returnedAt?: number } | null;
  calls: number;
  since: number;
  ended?: { at: number; failed: boolean };
};

const TARGET_ARGS = ['path', 'pattern', 'command', 'query', 'url'];
const TARGET_CHARS = 28;

// Past this the row adds that the model is thinking. Added after the call rather than put in its
// place: most calls take milliseconds, and swapping the two every round flickered.
export const THINKING_AFTER_MS = 3000;

// What a returned call did, for the tools a parallel subagent has.
const PAST_VERBS: Record<string, string> = {
  read: 'Read',
  list: 'Listed',
  grep: 'Searched',
  glob: 'Searched',
  edit: 'Edited',
  write: 'Wrote',
  bash: 'Ran',
  fetch_url: 'Fetched',
  search: 'Searched',
};

export function callTarget(args: Record<string, unknown>): string {
  const key = TARGET_ARGS.find(k => typeof args[k] === 'string');
  if (!key) return '';
  const line = String(args[key]).trim().split('\n')[0];
  return key === 'path' ? (line.split('/').filter(Boolean).at(-1) ?? line) : line;
}

function activity(row: SubagentRow, now: number): string {
  if (row.ended) return row.ended.failed ? 'failed' : 'done';
  if (!row.call) return 'Thinking';
  const { name, target, returnedAt } = row.call;
  const shown = target.length > TARGET_CHARS ? `${target.slice(0, TARGET_CHARS - 1)}…` : target;
  const on = shown ? ` ${shown}` : '';
  if (returnedAt === undefined) return `${toolVerb(name)}${on}`;
  const thinking = now - returnedAt >= THINKING_AFTER_MS ? ', thinking' : '';
  return `${PAST_VERBS[name] ?? 'Called'}${on}${thinking}`;
}

// The activity goes last: its width changes every round, and ahead of them it moved the numbers.
export function subagentRowDetail(row: SubagentRow, now: number): string {
  const elapsed = formatDurationMs(Math.max(0, (row.ended?.at ?? now) - row.since));
  return `${row.calls} call${row.calls === 1 ? '' : 's'} · ${elapsed} · ${activity(row, now)}`;
}

export function subagentsHeader(rows: readonly SubagentRow[]): string {
  const ended = rows.filter(r => r.ended).length;
  const count = ended > 0 ? `${ended}/${rows.length} finished` : `${rows.length} subagents`;
  return `${toolVerb('subagent')}… ${count} in parallel`;
}
