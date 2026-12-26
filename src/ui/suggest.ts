import { COMMANDS } from './commands.js';

export type Suggestion = {
  value: string;
  display: string;
};

export type SuggestionState = {
  kind: 'command' | 'file';
  items: Suggestion[];
  partial: string;
};

const MAX_FILE_SUGGESTIONS = 8;

export type SkillEntry = { name: string; description: string };

// A switchable /model argument: the profile key the command accepts plus the
// model it resolves to (shown when the key alone doesn't say — named profiles,
// 'default'). Structurally a subset of models.ts's ModelTarget so App can pass
// those straight through.
export type ModelSuggestTarget = { name: string; model: string; group?: string };

export function computeSuggestions(
  value: string,
  fileIndex: string[],
  skills: SkillEntry[] = [],
  modelTargets: ModelSuggestTarget[] = [],
): SuggestionState | null {
  if (value.startsWith('/') && !value.includes(' ') && !value.includes('\n')) {
    const partial = value.slice(1).toLowerCase();
    const builtIns = COMMANDS.filter(c => c.name.startsWith(partial)).map(c => ({
      value: `/${c.name}`,
      display: `/${c.name}  —  ${c.desc}`,
    }));
    const builtInNames = new Set(COMMANDS.map(c => c.name));
    const skillItems = skills
      .filter(s => !builtInNames.has(s.name) && s.name.startsWith(partial))
      .map(s => ({
        value: `/${s.name}`,
        display: `/${s.name}  —  ${s.description}`,
      }));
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
  return value.slice(0, value.length - partial.length) + selected.value;
}

// Each path's lowercased forms, built once. The scan runs on every keystroke of an `@` mention,
// over the whole index until 200 hits fill it — and a partial that matches little walks all of it:
// `file.toLowerCase()` plus the basename slice was two allocations a path per keystroke, 2ms on a
// 20k-file repo when nothing matched. A pure function of the path string, so nothing about it is
// session state: the same path is its own answer whenever it is seen again. Bounded so a long
// session that `cd`s across many repos cannot hold every path it has walked.
const LOWERED_MAX_ENTRIES = 50_000;
const loweredPaths = new Map<string, { base: string; full: string }>();

function lowered(file: string): { base: string; full: string } {
  const hit = loweredPaths.get(file);
  if (hit) return hit;
  const entry = {
    base: file.slice(file.lastIndexOf('/') + 1).toLowerCase(),
    full: file.toLowerCase(),
  };
  if (loweredPaths.size >= LOWERED_MAX_ENTRIES) loweredPaths.clear();
  loweredPaths.set(file, entry);
  return entry;
}

function matchFiles(files: string[], partial: string): string[] {
  if (!partial) return files.slice(0, MAX_FILE_SUGGESTIONS);
  const lower = partial.toLowerCase();
  type Hit = { file: string; score: number };
  const hits: Hit[] = [];
  for (const file of files) {
    const { base, full } = lowered(file);
    let score = 0;
    if (base.startsWith(lower)) score = 3;
    else if (base.includes(lower)) score = 2;
    else if (full.includes(lower)) score = 1;
    if (score > 0) hits.push({ file, score });
    if (hits.length >= 200) break;
  }
  hits.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  return hits.slice(0, MAX_FILE_SUGGESTIONS).map(h => h.file);
}
