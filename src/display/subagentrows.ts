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

// How long a returned call stays named. Most calls take milliseconds, so a row that said "Thinking"
// the moment one returned flashed its name for a frame every round.
export const CALL_LINGER_MS = 5000;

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
  if (returnedAt !== undefined && now - returnedAt >= CALL_LINGER_MS) return 'Thinking';
  const shown = target.length > TARGET_CHARS ? `${target.slice(0, TARGET_CHARS - 1)}…` : target;
  return `${toolVerb(name)}${shown ? ` ${shown}` : ''}`;
}

// The activity goes last: its width changes every round, and ahead of them it moved the numbers.
export function subagentRowDetail(row: SubagentRow, now: number): string {
  const elapsed = formatDurationMs(Math.max(0, (row.ended?.at ?? now) - row.since));
  return `${row.calls} call${row.calls === 1 ? '' : 's'} · ${elapsed} · ${activity(row, now)}`;
}

export function subagentsHeader(rows: readonly SubagentRow[]): string {
  const ended = rows.filter(r => r.ended).length;
  return `${toolVerb('subagent')}… ${rows.length} subagents${ended > 0 ? ` · ${ended} finished` : ''}`;
}
