import type { Message } from '../types.js';
import { parsePlanSteps } from '../agent/plantrack.js';

export type CommandSpec = {
  name: string;
  desc: string;
  // What to type after the name: `<x>` required, `[x]` when the bare command does something useful.
  // Unset means it takes nothing.
  args?: string;
};

export const COMMANDS: CommandSpec[] = [
  { name: 'help', desc: 'show this list' },
  { name: 'new', desc: 'reset conversation, tokens, mode' },
  { name: 'clear', desc: 'alias of /new' },
  { name: 'cd', args: '<path>', desc: 'change cwd (re-indexes repo map)' },
  {
    name: 'worktree',
    args: '<name> [prompt]',
    desc: 'make a worktree beside the repo on branch <name>, move the session there, then send the prompt if there is one',
  },
  { name: 'shell', desc: 'enter shell mode (raw bash, no model)' },
  {
    name: 'chat',
    args: '[prompt]',
    desc: 'enter chat mode (reads files and the web, changes nothing; isolated context)',
  },
  {
    name: 'basic',
    args: '[prompt]',
    desc: 'enter basic mode (plain conversation, no tools; isolated context)',
  },
  {
    name: 'plan',
    args: '[prompt]',
    desc: 'enter plan mode (read-only exploration; ends with a written plan — send another message to refine it)',
  },
  {
    name: 'vibe',
    args: '[prompt]',
    desc: 'enter vibe mode (every prompt plans first, then implements the plan)',
  },
  {
    name: 'minimal',
    args: '[prompt]',
    desc: 'enter minimal mode (shell only; no repo map, project summary, or AGENTS.md loaded)',
  },
  {
    name: 'grind',
    args: '[prompt]',
    desc: 'enter grind mode (works through a verify-everything procedure; bash, read, edit)',
  },
  {
    name: 'agent',
    args: '[prompt]',
    desc: 'return to agent mode',
  },
  {
    name: 'implement',
    args: '[guidance]',
    desc: 'execute the plan above (from plan mode: pick agent, minimal, or grind to run it in)',
  },
  { name: 'compact', desc: 'fold older context into a recap now (compaction note, then fold)' },
  {
    name: 'model',
    args: '[name]',
    desc: 'pick a model/profile interactively (a name switches directly, even to a model not in your config)',
  },
  {
    name: 'approvals',
    args: '[on|off]',
    desc: 'toggle session auto-approve (bare command opens the picker)',
  },
  {
    name: 'unattended',
    args: '[on|off]',
    desc: 'toggle unattended — decline instead of prompting while you are away (bare command opens the picker)',
  },
  {
    name: 'anon',
    args: '[on|off]',
    desc: 'toggle anonymized display — hides your name, email, and account slugs (bare command opens the picker)',
  },
  { name: 'cwd', desc: 'show working directory' },
  { name: 'tokens', desc: 'show token usage this session' },
  { name: 'skills', desc: 'list available skills (loaded from skills dirs)' },
  {
    name: 'mcp',
    desc: 'list MCP servers and their tools (each tool is also a /<server>:<tool> command)',
  },
  {
    name: 'search',
    args: '<query>',
    desc: 'search the web for a query (needs a search provider; the model runs it and answers from the results)',
  },
  {
    name: 'copy',
    args: '[n|code]',
    desc: 'copy the last reply to the clipboard as markdown (/copy <n> for an earlier one, /copy code for the last code block)',
  },
  { name: 'stats', desc: 'show full session summary' },
  {
    name: 'save',
    args: '[--raw]',
    desc: 'save the full conversation to ~/.config/reika/history, even mid-turn (--raw skips redaction)',
  },
  {
    name: 'bg',
    args: '[id]',
    desc: 'stop the background tasks the running turn is waiting on (or one, by id), without ending the turn',
  },
  {
    name: 'resume',
    args: '[all|root]',
    desc: 'resume a saved session — this project auto-saves as you go (chat mode: chats; all; root: the /save files)',
  },
  { name: 'exit', desc: 'exit Reika' },
  { name: 'quit', desc: 'alias of /exit' },
];

// Whether a turn produced a plan worth acting on. The `planFinal` marker alone is not that:
// loop.ts stamps it on ANY final plan-mode message, including a force-write that ended a spiral,
// so "the plan turn finished" and "there is a plan" are different claims (#126). Requiring at
// least one parsed step is the same 0-step definition `seedPlanProgress` has always used — a
// message with no steps yields no checklist, and it should not yield an implementation either.
//
// Deliberately no stricter than that (a step naming no file is still a step): a plan can be
// legitimate without quoting paths, and the failure this guards is a spiral's output, which has
// no numbered steps at all.
export function planWritten(messages: Message[]): boolean {
  return messages.some(
    m => m.role === 'assistant' && !!m.planFinal && parsePlanSteps(m.content ?? '').length > 0,
  );
}

// Whether a submitted line is `/save` (with or without its `--raw` flag). App routes exactly this
// command past the busy queue (#226); it is a whole-word match so `/saved` or a skill named
// `/save-notes` still queue like anything else.
export function isSaveCommand(input: string): boolean {
  return /^\/save(?:\s|$)/i.test(input.trim());
}

// Whether a submitted line is `/bg` (with or without a task id), the same whole-word match: it runs at once for `/save`'s
// reason (#1520) — a turn held for a background task is exactly when the user needs it, and queued
// behind that turn it would act on a task the turn has already stopped.
export function isBackgroundStopCommand(input: string): boolean {
  return /^\/bg(?:\s|$)/i.test(input.trim());
}
