// What each slash command takes, by name. A command that takes nothing has no entry.
export type CommandHints = Record<string, string>;

// The hint drawn after `/command ` until an argument is typed.
export function argumentHint(text: string, hints: CommandHints): string | null {
  const name = /^\/(\S+) $/.exec(text)?.[1].toLowerCase();
  // hasOwn: `/constructor ` must not find Object's.
  return name && Object.hasOwn(hints, name) ? hints[name] : null;
}
