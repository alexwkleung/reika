import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultTools, grindTools, minimalTools, planTools } from './index.js';

// #1174: the tool list is part of the round-0 prefix, so with the flag off it must not change, and
// with it on agent and grind carry the tool (grind's step 5 runs the suite, the slow command it is
// for) while plan and minimal do not.
describe('background_task registration', () => {
  afterEach(() => vi.unstubAllEnvs());

  const names = (list: { name: string }[]): string[] => list.map(t => t.name);

  it('is absent with REIKA_BACKGROUND_TASK=0', () => {
    vi.stubEnv('REIKA_BACKGROUND_TASK', '0');
    expect(names(defaultTools(undefined, { offline: true }))).not.toContain('background_task');
  });

  it('is in agent and grind mode, and on when unset', () => {
    vi.stubEnv('REIKA_BACKGROUND_TASK', '');
    expect(names(defaultTools(undefined, { offline: true }))).toContain('background_task');
    expect(names(planTools(undefined, { offline: true }))).not.toContain('background_task');
    expect(names(grindTools(undefined, { offline: true }))).toContain('background_task');
    expect(names(minimalTools())).not.toContain('background_task');
  });

  it('leaves grind without it when the flag is off', () => {
    vi.stubEnv('REIKA_BACKGROUND_TASK', '0');
    expect(names(grindTools(undefined, { offline: true }))).not.toContain('background_task');
  });
});
