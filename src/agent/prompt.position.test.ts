import { afterEach, describe, expect, it } from 'vitest';
import ignore from 'ignore';
import { buildSystemPrompt } from './prompt.js';
import { promptGates } from './roundzero.js';
import { defaultTools, grindTools } from '../tools/index.js';
import type { ContextBundle } from '../types.js';

const bundle: ContextBundle = {
  projectSummary: '',
  repoMap: '',
  instructions: '',
  cwd: '/repo',
  hash: 'h',
  fileIndex: [],
  ignore: ignore(),
  skills: [],
};

const saved = process.env.REIKA_EDIT_POSITION;
afterEach(() => {
  if (saved === undefined) delete process.env.REIKA_EDIT_POSITION;
  else process.env.REIKA_EDIT_POSITION = saved;
});

const OLD_RULE =
  'read output prefixes each line with `NNNNN│` — that gutter is NOT part of the file; copy only the text after `│` into old_string, verbatim including indentation.';

// #1132: the gutter rule must describe the gutter read actually prints and name the forms the edit
// tool takes, or the prompt steers a model back to old_string when it has lost the text.
describe('gutter rule follows the edit tool', () => {
  it('is the old rule, and the gate is off, with the flag off', () => {
    delete process.env.REIKA_EDIT_POSITION;
    const gates = promptGates(defaultTools(), false);
    expect(gates.canEditByPosition).toBe(false);
    expect(buildSystemPrompt({ bundle, ...gates })).toContain(OLD_RULE);
    expect(
      buildSystemPrompt({ bundle, grind: true, ...promptGates(grindTools(), false) }),
    ).toContain(OLD_RULE);
  });

  it('names the hashed gutter and the positional forms with the flag on', () => {
    process.env.REIKA_EDIT_POSITION = '1';
    for (const [tools, grind] of [
      [defaultTools(), false],
      [grindTools(), true],
    ] as const) {
      const gates = promptGates([...tools], false);
      expect(gates.canEditByPosition).toBe(true);
      const prompt = buildSystemPrompt({ bundle, grind, ...gates });
      expect(prompt).not.toContain(OLD_RULE);
      expect(prompt).toContain('`N:hash│`');
      expect(prompt).toContain('insert_after or insert_before a short string from one line');
    }
  });
});
