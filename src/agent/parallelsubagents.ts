import { isLocalEngine } from '../provider/templatekwargs.js';
import { readOnlyBashTool } from '../tools/bash.js';
import { callTarget, type SubagentRow } from '../display/subagentrows.js';
import type { Message, Tool, ToolCall, ToolResult } from '../types.js';

// EXPERIMENT: parallel subagents (#1140, `REIKA_PARALLEL_SUBAGENTS=1`, default off). A round of two
// or more `subagent` calls runs them at the same time when their endpoint is not a local engine: one
// GPU gains little from it and usually splits its context between slots. Everything else, one
// subagent included, keeps the sequential path.
export function parallelSubagentsEnabled(): boolean {
  return process.env.REIKA_PARALLEL_SUBAGENTS === '1';
}

// Rides a parallel subagent's system prompt: the agent prompt is written for a model that can edit.
export const PARALLEL_READ_ONLY_FRAME = [
  'This run is read-only: you have no edit or write tool, and bash runs inspection commands only,',
  'so no tests or builds. Do not look for a way around it. If the task needs a change or a command',
  'you cannot run, say in the report exactly what is needed and where.',
].join('\n');

export const PARALLEL_READ_ONLY_NOTE =
  '(reika: this subagent ran in parallel with the others in its round, so it was read-only and ' +
  'changed nothing. For a task that must edit files or run tests, call subagent with edits: true.)';

// By name, not by removing the mutating ones: an MCP tool is opaque, so it must not pass.
const READ_ONLY_TOOLS = new Set(['read', 'list', 'grep', 'glob', 'fetch_url', 'search']);

export function readOnlySubagentTools(tools: Tool[]): Tool[] {
  return tools.flatMap(t =>
    t.name === 'bash' ? [readOnlyBashTool] : READ_ONLY_TOOLS.has(t.name) ? [t] : [],
  );
}

// `'true'` too: a model without a native tool template sends its arguments as text.
function asksToEdit(call: ToolCall): boolean {
  return call.args.edits === true || call.args.edits === 'true';
}

// The round's subagent calls when they may run together, else null. A sibling that would really run
// keeps the round sequential, since starting the subagents first would reorder it.
export function parallelSubagentCalls(
  calls: ToolCall[],
  subagentBaseURL: string,
  siblingIsHeld: (call: ToolCall) => boolean,
): ToolCall[] | null {
  if (!parallelSubagentsEnabled() || isLocalEngine(subagentBaseURL)) return null;
  const subagents = calls.filter(c => c.name === 'subagent');
  if (subagents.length < 2) return null;
  if (subagents.some(c => asksToEdit(c) || !String(c.args.task ?? '').trim())) return null;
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
  spawn: (task: string, hold: (m: Message) => void) => Promise<ToolResult>,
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
        const value = await spawn(String(call.args.task).trim(), hold);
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
    content: `Ran ${calls.length} subagents in parallel (read-only)`,
  });
  return new Map(runs);
}
