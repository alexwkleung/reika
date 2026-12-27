import type { CommandHints } from '../display/commandhint.js';
import { COMMANDS } from './commands.js';

export type Suggestion = {
  value: string;
  display: string;
  // The command does nothing without an argument, so accepting it leaves room to type one.
  needsArgument?: boolean;
};

export type SuggestionState = {
  kind: 'command' | 'file';
  items: Suggestion[];
  partial: string;
};

const MAX_FILE_SUGGESTIONS = 8;

// A slash command that is neither a built-in nor a mode: a skill, or an MCP tool (#265). Both are
// completed and hinted the same way.
export type SkillEntry = {
  name: string;
  description: string;
  argumentHint?: string;
  // The hint says what to type, not whether the command needs it: `<number>` does, `[pr]` does not.
  // A JSON hint whose fields are required has no bracket to say so, so the entry carries it.
  needsArgument?: boolean;
};

// A switchable /model argument: the profile key the command accepts plus the
// model it resolves to (shown when the key alone doesn't say — named profiles,
// 'default'). Structurally a subset of models.ts's ModelTarget so App can pass
// those straight through.
export type ModelSuggestTarget = { name: string; model: string; group?: string };

function commandSuggestion(
  name: string,
  description: string,
  args?: string,
  needsArgument = false,
): Suggestion {
  return {
    value: `/${name}`,
    display: `/${name}${args ? ` ${args}` : ''}  —  ${description}`,
    ...(needsArgument || args?.startsWith('<') ? { needsArgument: true } : {}),
  };
}

export function computeSuggestions(
  value: string,
  fileIndex: string[],
  skills: SkillEntry[] = [],
  modelTargets: ModelSuggestTarget[] = [],
): SuggestionState | null {
  if (value.startsWith('/') && !value.includes(' ') && !value.includes('\n')) {
    const partial = value.slice(1).toLowerCase();
    const builtIns = COMMANDS.filter(c => c.name.startsWith(partial)).map(c =>
      commandSuggestion(c.name, c.desc, c.args),
    );
    const builtInNames = new Set(COMMANDS.map(c => c.name));
    const skillItems = skills
      .filter(s => !builtInNames.has(s.name) && s.name.startsWith(partial))
      .map(s => commandSuggestion(s.name, s.description, s.argumentHint, s.needsArgument));
    const items: Suggestion[] = [...builtIns, ...skillItems];
    if (items.length === 0) return null;
    return { kind: 'command', items, partial: value };
  }

  // `/model <partial>` completes against switchable model/profile names. The
  // match is anchored to a single argument so `/model qwen extra` gets no menu,
  // and spaces only — a pasted newline is a multi-line buffer, not an argument.
  const modelArg = /^\/model +(\S*)$/i.exec(value);
  if (modelArg) {
    const partial = modelArg[1].toLowerCase();
    // A named profile's extra models also match on the profile name, so `/model go`
    // lists the router's whole menu, not just its first model.
    const items = modelTargets
      .filter(
        t =>
          t.name.startsWith(partial) ||
          t.model.toLowerCase().startsWith(partial) ||
          (t.group?.startsWith(partial) ?? false),
      )
      .map(t => ({
        value: `/model ${t.name}`,
        // Auto-registered model entries have name === lowercased model — the
        // mapping suffix would just repeat the key, so it's only shown when
        // the name doesn't already say which model you'd get. An extra says
        // which profile it belongs to instead — the picker's `go → b`.
        display: t.group
          ? `/model ${t.name}  (${t.group})`
          : t.name === t.model.toLowerCase()
            ? `/model ${t.name}`
            : `/model ${t.name}  —  ${t.model}`,
      }));
    if (items.length === 0) return null;
    // partial = the whole value: acceptSuggestion replaces the full line with
    // the completed command.
    return { kind: 'command', items, partial: value };
  }

  const mention = /@(\S*)$/.exec(value);
  if (mention) {
    const partial = mention[1];
    const matched = matchFiles(fileIndex, partial);
    if (matched.length === 0) return null;
    return {
      kind: 'file',
      items: matched.map(f => ({ value: `@${f}`, display: f })),
      partial: '@' + partial,
    };
  }

  return null;
}

export function acceptSuggestion(value: string, selected: Suggestion, partial: string): string {
  const accepted = value.slice(0, value.length - partial.length) + selected.value;
  return selected.needsArgument ? `${accepted} ` : accepted;
}

// Every command's hint, for both input boxes. A built-in shadows a skill of its name, hint or not;
// an MCP command carries a colon, which no built-in or skill name does, so none can collide.
export function commandHints(commands: SkillEntry[]): CommandHints {
  const builtIns = new Set(COMMANDS.map(c => c.name));
  const hints: CommandHints = {};
  for (const c of COMMANDS) if (c.args) hints[c.name] = c.args;
  for (const c of commands)
    if (c.argumentHint && !builtIns.has(c.name)) hints[c.name] = c.argumentHint;
  return hints;
}

function matchFiles(files: string[], partial: string): string[] {
  if (!partial) return files.slice(0, MAX_FILE_SUGGESTIONS);
  const lower = partial.toLowerCase();
  type Hit = { file: string; score: number };
  const hits: Hit[] = [];
  for (const file of files) {
    const baseStart = file.lastIndexOf('/') + 1;
    const basename = file.slice(baseStart).toLowerCase();
    const fullLower = file.toLowerCase();
    let score = 0;
    if (basename.startsWith(lower)) score = 3;
    else if (basename.includes(lower)) score = 2;
    else if (fullLower.includes(lower)) score = 1;
    if (score > 0) hits.push({ file, score });
    if (hits.length >= 200) break;
  }
  hits.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  return hits.slice(0, MAX_FILE_SUGGESTIONS).map(h => h.file);
}
