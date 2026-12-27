import { isLocalEngine } from '../provider/templatekwargs.js';
import { readOnlyBashTool } from '../tools/bash.js';
import { claimedEditTool, type SubagentFiles } from './fileclaims.js';
import { callTarget, type SubagentRow } from '../display/subagentrows.js';
import type { Message, Tool, ToolCall, ToolResult } from '../types.js';

// Parallel subagents (#1140, default on; `REIKA_PARALLEL_SUBAGENTS=0` is the baseline arm). A round
// of two or more `subagent` calls runs them at the same time when their endpoint is not a local
// engine: one GPU gains little from it and usually splits its context between slots. Everything else,
// one subagent included, keeps the sequential path.
export function parallelSubagentsEnabled(): boolean {
  return process.env.REIKA_PARALLEL_SUBAGENTS !== '0';
}

// One GPU gains little from several requests at once (#1311). The tool's description and the dispatch
// both ask this, so a local session never carries wording for what it cannot do.
export function canRunSubagentsInParallel(subagentBaseURL: string): boolean {
  return parallelSubagentsEnabled() && !isLocalEngine(subagentBaseURL);
}

// Rides a parallel subagent's system prompt: the agent prompt is written for a model with a shell.
export const PARALLEL_FRAME = [
  'Other subagents are working in this project at the same time. Change files only with edit or write,',
  'and only the ones your task needs. An edit to a file another subagent is changing is refused: put',
  'that change in your report instead. bash runs inspection commands only, so no tests or builds: say',
  'in the report which ones your changes need. Do not look for a way around either rule.',
].join('\n');

export const PARALLEL_NOTE =
  '(reika: this subagent ran in parallel with the others in its round, so it could not run tests or ' +
  'builds, and nothing it changed has been tested. For a task that must run them, call subagent in a ' +
  'round by itself.)';

// By name, not by removing the unsafe ones: an MCP tool is opaque, so it must not pass.
const READ_ONLY_TOOLS = new Set(['read', 'list', 'grep', 'glob', 'fetch_url', 'search']);
const CLAIMED_TOOLS = new Set(['edit', 'write']);

// bash stays read-only: it could write past the claims, and a test run would see another
// subagent's half-made edit.
export function parallelSubagentTools(
  tools: Tool[],
  files: SubagentFiles,
  beforeEdit: (name: string, args: Record<string, unknown>) => Promise<void>,
): Tool[] {
  return tools.flatMap(t => {
    if (t.name === 'bash') return [readOnlyBashTool];
    if (CLAIMED_TOOLS.has(t.name)) return [claimedEditTool(t, files, beforeEdit)];
    return READ_ONLY_TOOLS.has(t.name) ? [t] : [];
  });
}

// The round's subagent calls when they may run together, else null. A sibling that would really run
// keeps the round sequential, since starting the subagents first would reorder it.
export function parallelSubagentCalls(
  calls: ToolCall[],
  subagentBaseURL: string,
  siblingIsHeld: (call: ToolCall) => boolean,
): ToolCall[] | null {
  if (!canRunSubagentsInParallel(subagentBaseURL)) return null;
  const subagents = calls.filter(c => c.name === 'subagent');
  if (subagents.length < 2) return null;
  if (subagents.some(c => !String(c.args.task ?? '').trim())) return null;
  if (calls.some(c => c.name !== 'subagent' && !siblingIsHeld(c))) return null;
  return subagents;
}

// The front end holds one approval dialog, so a second request waits for the first answer. Requests
// still waiting when the turn is aborted are declined rather than opened after it.
export function queueApprovals<Req, Answer>(
  ask: (req: Req) => Promise<Answer>,
  declined: Answer,
  signal?: AbortSignal,
): (req: Req) => Promise<Answer> {
  let last: Promise<unknown> = Promise.resolve();
  return req => {
    const answer = last.then(() => (signal?.aborted ? declined : ask(req)));
    last = answer.catch(() => {});
    return answer;
  };
}

export type ParallelRun = {
  // Rethrows what the subagent threw, so a failure becomes that call's own `Tool error`.
  result: () => ToolResult;
  durationMs: number;
};

// Changes inside this window reach the front end as one: a round of quick reads otherwise painted
// each file's name for a frame.
export const ROWS_COALESCE_MS = 150;
// A call is named as running only once it has lasted this long; a quicker one is named when it
// returns. Per subagent, or another one's update would show a read that is about to return.
export const RUNNING_AFTER_MS = 150;

const TASK_LABEL_CHARS = 80;

function taskLabel(call: ToolCall): string {
  const line = String(call.args.task).trim().split('\n')[0];
  return line.length > TASK_LABEL_CHARS ? `${line.slice(0, TASK_LABEL_CHARS - 1)}…` : line;
}

function named(call: ToolCall): { name: string; target: string } {
  return { name: call.name, target: callTarget(call.args) };
}

// Starts every call, and resolves once all have settled. Each run's messages are held and handed
// over as one block when it finishes, so two runs never interleave in the scrollback.
export async function runSubagentsInParallel(
  calls: ToolCall[],
  onMessage: (m: Message) => void,
  onRows: (rows: SubagentRow[] | null) => void,
  spawn: (task: string, hold: (m: Message) => void, number: number) => Promise<ToolResult>,
): Promise<Map<ToolCall, ParallelRun>> {
  const rows = calls.map((call): SubagentRow => ({
    task: taskLabel(call),
    call: null,
    calls: 0,
    since: Date.now(),
  }));
  let pendingRows: NodeJS.Timeout | undefined;
  const sendRows = (): void => {
    clearTimeout(pendingRows);
    pendingRows = undefined;
    onRows([...rows]);
  };
  const update = (index: number, change: Partial<SubagentRow>): void => {
    rows[index] = { ...rows[index], ...change };
    pendingRows ??= setTimeout(sendRows, ROWS_COALESCE_MS);
  };
  onRows([...rows]);
  const runs = await Promise.all(
    calls.map(async (call, index): Promise<[ToolCall, ParallelRun]> => {
      const held: Message[] = [];
      const start = Date.now();
      // The round's calls run in order, so each result means the next one has started.
      let queued: ToolCall[] = [];
      let naming: NodeJS.Timeout | undefined;
      const hold = (m: Message): void => {
        held.push(m);
        if (m.role !== 'assistant' && m.role !== 'tool') return;
        clearTimeout(naming);
        if (m.role === 'assistant') queued = [...(m.toolCalls ?? [])];
        else {
          const returned = queued.shift();
          update(index, {
            calls: rows[index].calls + 1,
            ...(returned ? { call: { ...named(returned), returnedAt: Date.now() } } : {}),
          });
        }
        const running = queued[0];
        if (!running) return;
        naming = setTimeout(() => update(index, { call: named(running) }), RUNNING_AFTER_MS);
      };
      let failed = false;
      let result: () => ToolResult;
      try {
        const value = await spawn(String(call.args.task).trim(), hold, index + 1);
        result = () => value;
      } catch (e) {
        failed = true;
        result = () => {
          throw e;
        };
      }
      clearTimeout(naming);
      const durationMs = Date.now() - start;
      if (held.length > 0) {
        onMessage({
          role: 'system',
          tone: 'info',
          nested: true,
          content:
            `Subagent ${index + 1} of ${calls.length} · ${Math.round(durationMs / 1000)}s: ` +
            taskLabel(call),
        });
        for (const m of held) onMessage(m);
      }
      update(index, { ended: { at: start + durationMs, failed } });
      // At once: the block it describes was just committed above.
      sendRows();
      return [call, { result, durationMs }];
    }),
  );
  onRows(null);
  // The live header says this while they run; this is what the scrollback keeps.
  onMessage({
    role: 'system',
    tone: 'info',
    nested: true,
    content: `Ran ${calls.length} subagents in parallel (no tests or builds)`,
  });
  return new Map(runs);
}
