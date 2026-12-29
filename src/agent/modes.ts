import type { Mode } from '../types.js';
import { parseCommand } from './turncommands.js';

// What a mode is to the harness: its place in the cycle, the history side it lives on, the tool
// list and prompt its turns get, and what switching to it by command comes to. A front end holds
// the current mode and carries a switch out.

// Shift+Tab cycling order: the model-driven modes first (agent → plan → minimal → vibe → grind),
// then the isolated ones (chat → basic → shell), wrapping back to agent. Minimal sits right after
// plan (#400): the three single-turn modes are adjacent, and vibe — the plan→implement chain —
// follows. Grind (#556) closes the group: it is the slowest mode, so a stray Shift+Tab from agent
// should not land on it first. Basic (#1474) sits beside chat: both keep a history of their own,
// and it is the quietest of them.
export const MODE_CYCLE: Mode[] = [
  'agent',
  'plan',
  'minimal',
  'vibe',
  'grind',
  'chat',
  'basic',
  'shell',
];

export function nextMode(current: Mode): Mode {
  return MODE_CYCLE[(MODE_CYCLE.indexOf(current) + 1) % MODE_CYCLE.length];
}

// The mode a turn is recorded under (stamped on its prompt, then summarized by /save). Normally
// the mode the turn runs with — including a one-turn override like /implement's, which really is
// an agent turn taken from plan mode. Vibe is the exception: it drives its two phases through
// 'plan' and 'agent' overrides, but the session was in vibe mode throughout, and a transcript
// reading "plan turn, agent turn" would misdescribe how the work was done.
export function turnMode(current: Mode, active: Mode): Mode {
  return current === 'vibe' ? 'vibe' : active;
}

// Which tool list and system prompt a mode's turn gets. Extracted from App, where both were
// three-armed ternaries duplicated across the warm path and the submit path — a fourth mode made
// four places to keep in agreement, and the two paths MUST agree or a warm request builds a prefix
// the submit then misses on (#69/#81).
//
// `vibe` maps to plan here because its first internal phase is a plan turn; its implement phase
// submits with an explicit 'agent' override, the same way /implement does.
export function turnTools<T>(
  mode: Mode,
  lists: { agent: T; plan: T; chat: T; basic: T; minimal: T; grind: T },
): T {
  if (mode === 'chat') return lists.chat;
  if (mode === 'basic') return lists.basic;
  if (mode === 'plan' || mode === 'vibe') return lists.plan;
  if (mode === 'minimal') return lists.minimal;
  if (mode === 'grind') return lists.grind;
  return lists.agent;
}

// The PromptMode a mode's turn runs under. Minimal is deliberately absent from the result type: it
// runs as an 'agent' turn and carries its difference in the prompt's `minimal` flag, so that every
// `promptMode === 'agent'` branch in the loop — plan-handoff distill, plan progress, the done-gates
// — keeps working for it. See agent/prompt.ts.
export function turnPromptMode(mode: Mode): 'agent' | 'plan' | 'chat' {
  if (mode === 'chat') return 'chat';
  if (mode === 'plan' || mode === 'vibe') return 'plan';
  return 'agent';
}

// Whether a mode's turn uses the minimal (no upfront context, shell-only) system prompt.
export function isMinimalPrompt(mode: Mode): boolean {
  return mode === 'minimal';
}

// Whether a mode's turn uses the grind (#556) system prompt. Same shape as minimal: an 'agent' turn
// with a different prompt and tool list.
export function isGrindPrompt(mode: Mode): boolean {
  return mode === 'grind';
}

// Whether a mode's turn uses the basic (#1474) system prompt: one line, and no tools at all. Same
// shape as minimal and grind — an 'agent' turn with a different prompt and an empty tool list, so
// everything the loop does for a conversation (compaction, aging, the empty-reply recovery) keeps
// running unchanged.
export function isBasicPrompt(mode: Mode): boolean {
  return mode === 'basic';
}

// Whether this turn may refine the plan above (#46). Vibe never refines: vibe's plan phase is a NEW
// task — it chains its own implementation off the same prompt, so a revision framing would carry
// the previous chain's steps into it. Keyed on the RECORDED mode because, as far as the loop is
// concerned, vibe's plan phase is an ordinary plan turn (turnPromptMode maps it to 'plan') and
// cannot tell the two apart itself — see RunTurnOptions.allowRefine in agent/loop.ts.
export function turnRefines(mode: Mode): boolean {
  return mode !== 'vibe';
}

// Chat and basic each keep a history of their own; every other mode shares the agent side's, which
// is how a plan carries into its implementation.
export function modeSide(mode: Mode): 'agent' | 'chat' | 'basic' {
  return mode === 'chat' ? 'chat' : mode === 'basic' ? 'basic' : 'agent';
}

// The line a mode command prints once the switch is made. Unlike the web menu's MODE_DETAILS
// (web/protocol.ts) it has room for a sentence, and it carries the way back — the banner is the
// only thing that confirms the switch — but it opens in the same words, so a mode described in one
// front end reads the same in the other.
export const MODE_BANNERS: Record<Mode, string> = {
  agent: 'Agent mode — reads, edits and runs commands.',
  shell: 'Shell mode — commands run in your folder. /agent to return.',
  chat: 'Chat mode — reads files and the web, changes nothing, its own history. /agent to return.',
  basic: 'Basic mode — plain conversation, no tools, its own history. /agent to return.',
  plan: 'Plan mode — read-only, ends in a plan. Send another message to refine it, or /implement (agent, minimal or grind) to run it.',
  vibe: 'Vibe mode — plans first, then implements the plan automatically. Approvals apply as usual. /agent to return.',
  minimal:
    'Minimal mode — shell only, no repo context in the prompt (no repo map, project summary or AGENTS.md); the model works from what commands show it. /agent to return.',
  grind:
    'Grind mode — slow, and checks its own work: pin down the task, explore, change, prove it by running checks, review the diff, report what was verified. Tools: bash, read, edit. /agent to return.',
};

// Whether text typed after a mode command is submitted as that mode's first prompt (#1437):
// `/plan add a dark mode` switches and sends. Shell is the one mode that does not — its input is a
// shell command, and `!<command>` already runs one from any mode — so its text is reported as not
// run rather than dropped.
export function modeTakesPrompt(mode: Mode): boolean {
  return mode !== 'shell';
}

// The prompt a typed mode command carries and the mode it will run in, or null for any other line.
// Read before the command runs, so its questions are asked while the user is there (#1437).
export function modePromptOf(line: string): { mode: Mode; prompt: string } | null {
  if (!line.startsWith('/')) return null;
  const { name, args } = parseCommand(line);
  const mode = MODE_CYCLE.find(m => m === name);
  const prompt = args.trim();
  return mode && prompt && modeTakesPrompt(mode) ? { mode, prompt } : null;
}

export type ModeCommand =
  | { kind: 'refuse'; content: string }
  // `prompt` is the text after the mode name, submitted as the mode's first prompt (#1437);
  // `notice` is a `warn` line that follows the banner (`/shell <text>`: the text was not run).
  | { kind: 'switch'; to: Mode; banner: string; prompt?: string; notice?: string }
  // Already in that mode, so `/plan <text>` is only the prompt: no banner and no switch.
  | { kind: 'submit'; prompt: string };

const BUSY_SWITCH = 'Cannot switch modes while busy. Wait or ctrl-c to abort.';
const BUSY_PROMPT = 'Cannot submit while busy. Wait or ctrl-c to abort.';
const SHELL_NO_PROMPT = `/shell takes no prompt — the text after it was not run. Type it at the shell prompt, or use !<command> in any other mode.`;

// `/agent`, `/plan` and the rest: null when `name` is not a mode. A mode picks the running turn's
// tools and prompt, so a switch waits for the turn to end. Text after the name is submitted as the
// first prompt in the mode, so one line does what `/plan` then the prompt took two for.
export function resolveModeCommand(
  name: string,
  ctx: { mode: Mode; busy: boolean; prompt?: string },
): ModeCommand | null {
  const to = MODE_CYCLE.find(m => m === name);
  if (!to) return null;
  const text = ctx.prompt?.trim() ?? '';
  const submit = text !== '' && modeTakesPrompt(to);
  if (to === ctx.mode) {
    // Nothing to switch to, so the text is only a prompt — "Already in plan mode." would drop it.
    if (!submit) {
      // `/shell <text>` while already in shell still says its text was not run, not just that the
      // mode is unchanged.
      return {
        kind: 'refuse',
        content:
          text !== '' ? `Already in ${to} mode. ${SHELL_NO_PROMPT}` : `Already in ${to} mode.`,
      };
    }
    return ctx.busy ? { kind: 'refuse', content: BUSY_PROMPT } : { kind: 'submit', prompt: text };
  }
  if (ctx.busy) return { kind: 'refuse', content: BUSY_SWITCH };
  const banner = MODE_BANNERS[to];
  if (submit) return { kind: 'switch', to, banner, prompt: text };
  if (text !== '') return { kind: 'switch', to, banner, notice: SHELL_NO_PROMPT };
  return { kind: 'switch', to, banner };
}
