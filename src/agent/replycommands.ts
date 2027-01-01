import { buildSummary, hasActivity, type Approvals } from '../ui/summary.js';
import type { Skill } from '../skills/skills.js';
import type { Message, Usage } from '../types.js';

// The slash commands that only print: this module writes the reply, a front end shows it.

export type ReplyCommandContext = {
  cwd: string | undefined;
  skills: Skill[];
  // The scrollback and the session's counters, for /tokens and /stats.
  messages: Message[];
  usage: Usage;
  startedAt: number;
  approvals: Approvals;
  shrink?: { sheds: number; folds: number };
  // `/mcp`'s listing, or undefined where the session has no MCP manager.
  mcpList: () => string | undefined;
  // The key rows `/help` ends with, which differ by front end; the TUI's when absent.
  helpKeys?: readonly string[];
};

// The reply for a command that only prints, or null when `name` is not one of them.
export function resolveReplyCommand(name: string, ctx: ReplyCommandContext): string | null {
  switch (name) {
    case 'help':
      return helpText(ctx.helpKeys);
    case 'cwd':
      return ctx.cwd ?? '(unknown)';
    case 'tokens': {
      const approx = ctx.usage.estimated ? '~' : '';
      return `prompt:     ${approx}${ctx.usage.promptTokens}\ncompletion: ${approx}${ctx.usage.completionTokens}`;
    }
    case 'stats':
      return hasActivity(ctx.messages)
        ? buildSummary(ctx.messages, ctx.usage, ctx.startedAt, ctx.approvals, ctx.shrink)
        : 'No activity yet.';
    case 'skills':
      return skillsText(ctx.skills);
    case 'mcp':
      return ctx.mcpList() ?? 'MCP is not available in this session.';
    default:
      return null;
  }
}

export function unknownCommandText(name: string): string {
  return `Unknown command: /${name}. Try /help.`;
}

function skillsText(skills: Skill[]): string {
  if (skills.length === 0) {
    return 'No skills loaded. Drop *.md files or SKILL.md folders in ~/.config/reika/skills/, <cwd>/.reika/skills/, ~/.agents/skills/ or <cwd>/.agents/skills/.';
  }
  return [
    'Available skills (invoke as /<name>):',
    ...skills.map(
      s =>
        `  /${s.name.padEnd(16)} ${s.description} ${s.from ? `(${s.from})` : s.source === 'project' ? '(project)' : ''}`,
    ),
  ].join('\n');
}

// Every command in COMMANDS (ui/commands.ts) has a row here; App.render.test.tsx checks it.
// The TUI's keys. A front end with other keys hands its own rows to the controller (`helpKeys`).
export const TUI_HELP_KEYS: readonly string[] = [
  '  enter              send (while a turn runs, queue for after it)',
  '  ctrl-j             new line (so do shift+enter, where the terminal sends it, and a trailing \\)',
  '  ↑ / ↓              move between lines; past the first or last, the lines you sent',
  '  esc                stop the running turn (from an empty box)',
  '  ctrl-c             stop the turn; clear the box (↑ brings it back); twice when empty to exit',
  '  shift+tab          cycle mode (agent → plan → minimal → vibe → grind → chat → basic → shell)',
  '  ctrl-v / alt-v     paste an image (alt-v in Windows Terminal, which takes ctrl-v)',
  '  ctrl-a / ctrl-e    start / end of the line',
  '  ctrl-b / ctrl-f    back / forward one character',
  '  alt-← / alt-→      back / forward one word (alt-b / alt-f too)',
  '  ctrl-w / alt-d     delete the word before / after the cursor',
  '  ctrl-u / ctrl-k    delete to the start / end of the line',
  '  ctrl-d / fn-delete delete the character under the cursor',
];

export function helpText(keys: readonly string[] = TUI_HELP_KEYS): string {
  return [
    'Commands:',
    '  /help              show this list',
    '  /new, /clear       reset conversation, tokens, mode',
    '  /cd <path>         change cwd (re-indexes repo map)',
    '  /worktree <name> [prompt]',
    '                     make ../<repo>-<name> on a new branch <name> and move the session there (no model call);',
    '                     a prompt after the name is sent from there, and may be a skill command',
    '  /shell             enter shell mode (raw bash, no model)',
    '  ! <command>        run one shell command and stay in this mode (not in chat or basic)',
    '  /chat [prompt]     enter chat mode (reads files and the web; isolated)',
    '  /basic [prompt]    enter basic mode (plain conversation, no tools; isolated)',
    '  /plan [prompt]     enter plan mode (read-only exploration; ends with a written plan)',
    '  /vibe [prompt]     enter vibe mode (every prompt plans first, then implements)',
    '  /minimal [prompt]  enter minimal mode (shell only, no upfront project context)',
    '  /grind [prompt]    enter grind mode (verify-everything procedure; slower, checks its work)',
    '  /agent [prompt]    return to agent mode',
    '                     text after a mode command is sent as its first prompt there',
    '  /implement         execute the plan above (from plan mode: pick the mode to run it in)',
    '  /compact           compact older context now (compaction note, then a fold)',
    '  /model [name]      pick a model/profile (interactive without a name; a name not in your config switches ad-hoc)',
    '  /anon              show/toggle anonymized display (on|off; bare command opens the picker)',
    '  /approvals         show/toggle session auto-approve (on|off; bare command opens the picker)',
    '  /unattended        show/toggle unattended: decline instead of prompting (on|off; bare command opens the picker)',
    '  /cwd               show working directory',
    '  /tokens            show token usage this session',
    '  /stats             show full session summary',
    '  /copy [n|code]     copy the last reply (or the nth back, or its last code block) as markdown',
    '  /save              save the full conversation to history, even mid-turn (--raw skips redaction)',
    '  /bg [id]           stop the background tasks the running turn is waiting on (or one), without ending it',
    '  /resume [all|root] resume a saved session of this project (chat and basic modes list that side only;',
    '                     all lists every session; root lists the /save files)',
    '  /skills            list available skills (loaded from your skill directories)',
    '  /mcp               list MCP servers and their tools (REIKA_MCP_SERVERS)',
    '  /<server>:<tool>   call an MCP tool directly (JSON args, or the bare string for a one-arg tool)',
    '  /search <query>    search the web: the model runs one search and answers from the results',
    '  /exit, /quit       exit reika (prints summary)',
    '  @<path>            outside shell mode, inline a file as context',
    '',
    'Keys:',
    ...keys,
  ].join('\n');
}
