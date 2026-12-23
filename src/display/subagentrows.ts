import { formatDurationMs, toolVerb } from './format.js';

// One subagent of a round running several at once (#1140), as a front end draws it while it runs.
// Its messages are held until it finishes, so this row is all that says it is moving.
export type SubagentRow = {
  task: string;
  // The call it is in, null while the model is writing.
  call: { name: string; target: string } | null;
  calls: number;
  since: number;
  ended?: { at: number; failed: boolean };
};

const TARGET_ARGS = ['path', 'pattern', 'command', 'query', 'url'];
const TARGET_CHARS = 28;

export function callTarget(args: Record<string, unknown>): string {
  const key = TARGET_ARGS.find(k => typeof args[k] === 'string');
  if (!key) return '';
  const line = String(args[key]).trim().split('\n')[0];
  return key === 'path' ? (line.split('/').filter(Boolean).at(-1) ?? line) : line;
}

export function subagentRowDetail(row: SubagentRow, now: number): string {
  const elapsed = formatDurationMs(Math.max(0, (row.ended?.at ?? now) - row.since));
  const calls = `${row.calls} call${row.calls === 1 ? '' : 's'}`;
  if (row.ended) return `${row.ended.failed ? 'failed' : 'done'} · ${calls} · ${elapsed}`;
  if (!row.call) return `Thinking · ${calls} · ${elapsed}`;
  const { name, target } = row.call;
  const shown = target.length > TARGET_CHARS ? `${target.slice(0, TARGET_CHARS - 1)}…` : target;
  return `${toolVerb(name)}${shown ? ` ${shown}` : ''} · ${calls} · ${elapsed}`;
}

export function subagentsHeader(rows: readonly SubagentRow[]): string {
  const ended = rows.filter(r => r.ended).length;
  return `${toolVerb('subagent')}… ${rows.length} subagents${ended > 0 ? ` · ${ended} finished` : ''}`;
}
