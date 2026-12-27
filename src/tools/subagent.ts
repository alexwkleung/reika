import type { Tool } from '../types.js';

export const subagentTool: Tool = {
  name: 'subagent',
  description:
    "Spawn a subagent to handle a focused exploration or task in an isolated conversation. Use this when the task requires reading many files (>3) or chasing a long chain of references — the subagent's exploration stays out of your context. The subagent has its own conversation history (no parent context) and runs with read/grep/list/edit/write/bash. It cannot spawn its own subagents. It has a fixed round budget and always returns a report; the report ends with a note naming any file from the task it did not get to read, which you can hand to a second subagent.",
  parameters: {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description:
          'A specific, self-contained task description. The subagent has no parent context, so include any relevant file paths, symbols, or constraints explicitly.',
      },
    },
    required: ['task'],
  },
  async run(args, ctx) {
    if (!ctx.spawnSubagent) {
      return { summary: 'Subagent not available in this context' };
    }
    const task = String(args.task ?? '').trim();
    if (!task) return { summary: 'Subagent failed: empty task' };
    return await ctx.spawnSubagent({ task });
  },
};

// #1140: offered only under REIKA_PARALLEL_SUBAGENTS=1 on an API endpoint, so anywhere else the tool list in the round-0
// prefix is byte-identical. No argument picks the sequential path (#1329): a subagent sent by itself
// already takes it, so there is nothing for a model to forget or misspell.
export const parallelSubagentTool: Tool = {
  ...subagentTool,
  description:
    `${subagentTool.description} Independent tasks can go in one round as several subagent calls: ` +
    'they may run at the same time. Give each its own files to edit. While they run together they ' +
    'cannot run tests, builds or other commands that change files, so send a task that needs those ' +
    'in a round by itself.',
};
