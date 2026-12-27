import type { Message, Usage } from '../types.js';
import { scrubPaths } from './paths.js';
import { formatElapsed } from '../display/format.js';

export type Approvals = {
  approved: number;
  declined: number;
};

export function buildSummary(
  messages: Message[],
  usage: Usage,
  startedAt: number,
  approvals: Approvals,
  // How often the session's context was trimmed and compacted. The status bar used to carry these;
  // the scrollback has a line for each event, and this is the running total.
  shrink?: { sheds: number; folds: number },
  // The command that reopens the session, on the exit summary only.
  resume?: string | null,
): string {
  const elapsed = Math.floor((Date.now() - startedAt) / 1000);
  const userTurns = messages.filter(m => m.role === 'user' && !m.nested && !m.meta).length;
  const assistantTurns = messages.filter(
    m => m.role === 'assistant' && !m.nested && !m.compactionNote && !m.discarded,
  ).length;

  const toolCounts: Record<string, number> = {};
  const files = new Set<string>();

  for (const m of messages) {
    // A file a bash command changed counts the same as one the edit tool changed (#278).
    if (m.role === 'tool' && m.changes) {
      for (const f of m.changes.files) files.add(f.path);
      continue;
    }
    if (m.role !== 'assistant' || !m.toolCalls) continue;
    for (const tc of m.toolCalls) {
      toolCounts[tc.name] = (toolCounts[tc.name] ?? 0) + 1;
      if (tc.name === 'edit' || tc.name === 'write') {
        const p = tc.args.path;
        if (typeof p === 'string') files.add(p);
      }
    }
  }

  const totalTools = Object.values(toolCounts).reduce((a, b) => a + b, 0);
  const subagentCount = toolCounts.subagent ?? 0;
  const breakdownEntries = Object.entries(toolCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([n, c]) => `${c} ${n}`);
  const breakdown = breakdownEntries.length > 0 ? `  (${breakdownEntries.join(', ')})` : '';
  const filesText =
    files.size === 0
      ? '(none)'
      : Array.from(files)
          .sort()
          .map(f => scrubPaths(f))
          .join(', ');

  const approx = usage.estimated ? '~' : '';
  return [
    'Session summary',
    '─'.repeat(40),
    `Duration:        ${formatElapsed(elapsed)}`,
    `Turns:           ${userTurns} user · ${assistantTurns} assistant`,
    `Tools:           ${totalTools}${breakdown}`,
    `Subagents:       ${subagentCount}`,
    `Tokens:          ${approx}${usage.promptTokens.toLocaleString()} ↑  ${approx}${usage.completionTokens.toLocaleString()} ↓`,
    ...(usage.cachedTokens && usage.promptTokens > 0
      ? [
          `Cache hits:      ${usage.cachedTokens.toLocaleString()} (${Math.round(
            (usage.cachedTokens / usage.promptTokens) * 100,
          )}% of prompt)`,
        ]
      : []),
    ...(shrink && (shrink.sheds > 0 || shrink.folds > 0)
      ? [`Context:         ${contextEvents(shrink.sheds, shrink.folds)}`]
      : []),
    `Files modified:  ${filesText}`,
    `Approvals:       ${approvals.approved} approved, ${approvals.declined} declined`,
    ...(resume ? [`Resume:          ${resume}`] : []),
  ].join('\n');
}

// `3 trims, 1 compaction`: the scrollback's own words for a shed and a fold.
function contextEvents(sheds: number, folds: number): string {
  const parts: string[] = [];
  if (sheds > 0) parts.push(`${sheds} trim${sheds === 1 ? '' : 's'}`);
  if (folds > 0) parts.push(`${folds} compaction${folds === 1 ? '' : 's'}`);
  return parts.join(', ');
}

export function hasActivity(messages: Message[]): boolean {
  // Slash-command echoes (meta) aren't real work — a session that only ran commands has no summary.
  return messages.some(m => m.role === 'user' && !m.nested && !m.meta);
}
