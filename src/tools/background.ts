import type { Tool } from '../types.js';
import { clearBashCommand, execStream, withTreeChanges } from './bash.js';
import { snapshotTree } from './_treediff.js';

// #1174: on by default, REIKA_BACKGROUND_TASK=0 takes this tool out of agent mode's list.
// Read per call like REIKA_ASK, and only ever at session start by the tool list, which is part of
// the round-0 prefix (#69/#81): with the flag off the list is byte-identical.
export function backgroundTaskEnabled(): boolean {
  return process.env.REIKA_BACKGROUND_TASK !== '0';
}

// The same gate as `bash` (clearBashCommand: danger scan, exfil check, approval, sandbox) and the
// same spawn (execStream: both bounds, process-group kill, spill), returning at once. No tree
// snapshot: the model keeps editing while the task runs, so a diff around it would credit the
// model's own edits to the command. No status tool: the result is pushed to the model when it
// finishes (agent/backgroundtasks.ts), because a small model handed a poll calls it every round.
// The description says the turn waits for it: told nothing, one A/B run waited with `sleep 45`.
export const backgroundTaskTool: Tool = {
  name: 'background_task',
  description:
    'Start a long shell command (a full test suite, a slow build) and keep working while it runs. ' +
    'Its output is sent to you when it finishes; do not poll, sleep or start it again. If nothing ' +
    'else is left to do, finish your reply: the turn waits for the result and gives it to you. ' +
    'Use bash for anything quick, and for anything your next step needs the output of.',
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'Shell command to run in the background. Single string, run via /bin/sh.',
      },
    },
    required: ['command'],
  },
  async run(args, ctx) {
    const command = String(args.command ?? '').trim();
    if (!command) return { summary: 'Background task failed: empty command' };
    const tasks = ctx.background;
    if (!tasks) {
      return { summary: `Background task not started: ${command} (not available here; use bash)` };
    }
    const refusal =
      tasks.alreadyRunning(command, ctx.cwd) ?? tasks.sleepRefusal(command) ?? tasks.refusal();
    if (refusal) return { summary: refusal };
    const cleared = await clearBashCommand(command, ctx);
    if ('declined' in cleared) return cleared.declined;
    // No onProgress: the live region belongs to whatever the model does next.
    const snapshot = await snapshotTree(ctx.cwd, command, ctx.sandboxWritePaths);
    const id = tasks.start(command, signal =>
      withTreeChanges(
        execStream(command, { ...ctx, onProgress: undefined, signal }, cleared.sandbox),
        snapshot,
      ),
    );
    return {
      summary: `Started background task ${id}: ${command}`,
      payload:
        `Background task ${id} is running. Its output will be sent to you in a later message ` +
        'when it finishes. Continue with work that does not depend on it.',
    };
  },
};
