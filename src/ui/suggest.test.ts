import { describe, expect, it } from 'vitest';
import { COMMANDS } from './commands.js';
import { argumentHint } from '../display/commandhint.js';
import { acceptSuggestion, commandHints, computeSuggestions } from './suggest.js';

const FILE_INDEX = [
  'src/agent/loop.ts',
  'src/agent/prompt.ts',
  'src/ui/App.tsx',
  'src/ui/Approval.tsx',
  'src/types.ts',
  'README.md',
];

describe('computeSuggestions — commands', () => {
  it('returns all commands when value is just /', () => {
    const state = computeSuggestions('/', FILE_INDEX);
    expect(state?.kind).toBe('command');
    expect((state?.items.length ?? 0) > 5).toBe(true);
  });

  it('filters commands by prefix', () => {
    const state = computeSuggestions('/cl', FILE_INDEX);
    expect(state?.kind).toBe('command');
    const names = state?.items.map(i => i.value) ?? [];
    expect(names).toContain('/clear');
    expect(names).not.toContain('/help');
  });

  it('returns null when value has a space (command argument territory)', () => {
    const state = computeSuggestions('/cd somepath', FILE_INDEX);
    expect(state).toBeNull();
  });

  it('includes skills alongside built-in commands', () => {
    const skills = [
      { name: 'review', description: 'review the branch' },
      { name: 'deploy', description: 'deploy to staging' },
    ];
    const state = computeSuggestions('/', FILE_INDEX, skills);
    const names = state?.items.map(i => i.value) ?? [];
    expect(names).toContain('/review');
    expect(names).toContain('/deploy');
    expect(names).toContain('/help'); // built-ins still present
  });

  it('built-in commands shadow skills with the same name', () => {
    const skills = [{ name: 'help', description: 'shadowed' }];
    const state = computeSuggestions('/h', FILE_INDEX, skills);
    const items = state?.items ?? [];
    const helpItems = items.filter(i => i.value === '/help');
    expect(helpItems).toHaveLength(1);
    expect(helpItems[0].display).not.toContain('shadowed');
  });

  it('skill prefix filter works the same as commands', () => {
    const skills = [
      { name: 'review', description: 'r' },
      { name: 'deploy', description: 'd' },
    ];
    const state = computeSuggestions('/rev', FILE_INDEX, skills);
    const names = state?.items.map(i => i.value) ?? [];
    expect(names).toContain('/review');
    expect(names).not.toContain('/deploy');
  });
});

describe('computeSuggestions — /model arguments', () => {
  const TARGETS = [
    { name: 'qwen2.5-coder', model: 'Qwen2.5-Coder' },
    { name: 'glm-4', model: 'GLM-4' },
    { name: 'big', model: 'deepseek-chat' },
    { name: 'muse-spark', model: 'Muse-Spark', group: 'go' },
  ];

  it('lists all targets after "/model "', () => {
    const state = computeSuggestions('/model ', [], [], TARGETS);
    expect(state?.kind).toBe('command');
    expect(state?.items.map(i => i.value)).toEqual([
      '/model qwen2.5-coder',
      '/model glm-4',
      '/model big',
      '/model muse-spark',
    ]);
  });

  it('filters by name prefix', () => {
    const state = computeSuggestions('/model gl', [], [], TARGETS);
    expect(state?.items.map(i => i.value)).toEqual(['/model glm-4']);
  });

  it('matches the model a profile points at, not just its name', () => {
    const state = computeSuggestions('/model deep', [], [], TARGETS);
    expect(state?.items.map(i => i.value)).toEqual(['/model big']);
  });

  it('shows the mapping only when the name does not spell the model', () => {
    const state = computeSuggestions('/model ', [], [], TARGETS);
    const displays = state?.items.map(i => i.display) ?? [];
    expect(displays).toContain('/model qwen2.5-coder');
    expect(displays).toContain('/model big  —  deepseek-chat');
    expect(displays).toContain('/model muse-spark  (go)');
  });

  it("matches a named profile's extra models on the profile name", () => {
    const state = computeSuggestions('/model go', [], [], TARGETS);
    expect(state?.items.map(i => i.value)).toEqual(['/model muse-spark']);
  });

  it('returns null with no match or a second argument', () => {
    expect(computeSuggestions('/model xyzzy', [], [], TARGETS)).toBeNull();
    expect(computeSuggestions('/model glm-4 extra', [], [], TARGETS)).toBeNull();
  });

  it('a newline is a multi-line buffer, not an argument separator', () => {
    expect(computeSuggestions('/model\n', [], [], TARGETS)).toBeNull();
  });

  it('accept replaces the whole line with the completed command', () => {
    const state = computeSuggestions('/model gl', [], [], TARGETS);
    const next = acceptSuggestion('/model gl', state!.items[0], state!.partial);
    expect(next).toBe('/model glm-4');
  });
});

describe('computeSuggestions — file mentions', () => {
  it('returns file suggestions for trailing @', () => {
    const state = computeSuggestions('look at @', FILE_INDEX);
    expect(state?.kind).toBe('file');
    expect((state?.items.length ?? 0) > 0).toBe(true);
  });

  it('prefers basename-startsWith matches', () => {
    const state = computeSuggestions('@App', FILE_INDEX);
    const top = state?.items[0]?.value;
    expect(top).toBe('@src/ui/App.tsx');
  });

  it('returns null when nothing matches', () => {
    const state = computeSuggestions('@xyzzy123', FILE_INDEX);
    expect(state).toBeNull();
  });

  it('matches by basename substring (case-insensitive)', () => {
    const state = computeSuggestions('@approval', FILE_INDEX);
    const names = state?.items.map(i => i.value) ?? [];
    expect(names).toContain('@src/ui/Approval.tsx');
  });

  it('returns null when there is no @ at end of input', () => {
    const state = computeSuggestions('plain text', FILE_INDEX);
    expect(state).toBeNull();
  });
});

describe('acceptSuggestion', () => {
  it('replaces the partial with the chosen value', () => {
    const next = acceptSuggestion(
      'look at @App',
      { value: '@src/ui/App.tsx', display: 'src/ui/App.tsx' },
      '@App',
    );
    expect(next).toBe('look at @src/ui/App.tsx');
  });

  it('handles command completion', () => {
    const next = acceptSuggestion('/cl', { value: '/clear', display: '/clear' }, '/cl');
    expect(next).toBe('/clear');
  });
});

describe('argument hints', () => {
  const skills = [
    { name: 'issue', description: 'read an issue', argumentHint: '<number>' },
    { name: 'plain', description: 'takes nothing' },
    { name: 'model', description: 'shadowed', argumentHint: '<shadowed>' },
    { name: 'stats', description: 'shadowed', argumentHint: '<shadowed>' },
  ];

  it('shows the arguments still to come after each space', () => {
    const hints = { ...commandHints(skills), 'gh:search': '{"q": …, "n": …}' };
    expect(argumentHint('/worktree 1418', hints)).toBeNull();
    expect(argumentHint('/worktree 1418 ', hints)).toBe('[prompt]');
    expect(argumentHint('/worktree 1418 w', hints)).toBeNull();
    expect(argumentHint('/worktree 1418 work ', hints)).toBeNull();
    expect(argumentHint('/worktree 1418  ', hints)).toBeNull();
    expect(argumentHint('/cd src ', hints)).toBeNull();
    expect(argumentHint('/gh:search x ', hints)).toBeNull();
  });

  it('shows only between the space and the first argument character', () => {
    expect(argumentHint('/model', commandHints(skills))).toBeNull();
    expect(argumentHint('/model ', commandHints(skills))).toBe('[name]');
    expect(argumentHint('/model q', commandHints(skills))).toBeNull();
    expect(argumentHint('/worktree ', commandHints(skills))).toBe('<name> [prompt]');
    expect(argumentHint('/model  ', commandHints(skills))).toBeNull();
    expect(argumentHint('fix /model ', commandHints(skills))).toBeNull();
  });

  it('reads a skill, and nothing for a command that declares none', () => {
    expect(argumentHint('/issue ', commandHints(skills))).toBe('<number>');
    expect(argumentHint('/plain ', commandHints(skills))).toBeNull();
    expect(argumentHint('/stats ', commandHints(skills))).toBeNull();
    expect(argumentHint('/constructor ', commandHints(skills))).toBeNull();
    expect(argumentHint('/nope ', commandHints(skills))).toBeNull();
  });

  it('lists the hint, and leaves a space only after a command that needs an argument', () => {
    const accept = (typed: string) => {
      const state = computeSuggestions(typed, FILE_INDEX, skills)!;
      return [state.items[0].display, acceptSuggestion(typed, state.items[0], state.partial)];
    };
    expect(accept('/iss')).toEqual(['/issue <number>  —  read an issue', '/issue ']);
    expect(accept('/mod')[1]).toBe('/model');
  });

  it('writes every built-in hint as <required> then [optional] arguments', () => {
    const hint = /^(?=\S)(<[^<>]+>)?( ?\[[^[\]]+\])?$/;
    for (const { args } of COMMANDS) if (args) expect(args).toMatch(hint);
  });

  // A JSON hint has no bracket to say that the command needs one (#1439): the entry carries it.
  it('leaves a space after a JSON hint whose fields are required, not after an optional one', () => {
    const mcp = [
      { name: 'gh:search', description: 'search', argumentHint: '{"q": …}', needsArgument: true },
      { name: 'gh:list', description: 'list', argumentHint: '{"q": …}' },
    ];
    const state = computeSuggestions('/gh:', FILE_INDEX, mcp)!;
    expect(state.items[0].display).toBe('/gh:search {"q": …}  —  search');
    expect(acceptSuggestion('/gh:', state.items[0], state.partial)).toBe('/gh:search ');
    expect(acceptSuggestion('/gh:', state.items[1], state.partial)).toBe('/gh:list');
    expect(argumentHint('/gh:search ', commandHints(mcp))).toBe('{"q": …}');
    // The entry's own answer outranks the bracket.
    const optional = [
      { name: 'gh:x', description: 'x', argumentHint: '<json>', needsArgument: false },
    ];
    const own = computeSuggestions('/gh:', FILE_INDEX, optional)!;
    expect(acceptSuggestion('/gh:', own.items[0], own.partial)).toBe('/gh:x');
  });
});
