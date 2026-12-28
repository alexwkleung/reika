// What each slash command takes, by name. A command that takes nothing has no entry.
export type CommandHints = Record<string, string>;

// The hint drawn after `/command `, and after each argument's space while the hint names another:
// `/worktree ` → `<name> [prompt]`, `/worktree 1418 ` → `[prompt]`.
export function argumentHint(text: string, hints: CommandHints): string | null {
  const typed = /^\/(\S+) ((?:\S+ )*)$/.exec(text);
  const name = typed?.[1].toLowerCase();
  // hasOwn: `/constructor ` must not find Object's.
  if (!typed || !name || !Object.hasOwn(hints, name)) return null;
  if (!typed[2]) return hints[name];
  // Only bracketed arguments can be counted off: a JSON hint has spaces of its own.
  const args = /^[<[]/.test(hints[name]) ? (hints[name].match(/<[^<>]+>|\[[^[\]]+\]/g) ?? []) : [];
  return args.slice(typed[2].trim().split(' ').length).join(' ') || null;
}
