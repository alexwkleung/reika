import { describe, expect, it } from 'vitest';
import type { Config } from '../types.js';
import { chatTools, defaultTools, planTools } from './index.js';

const names = (tools: { name: string }[]) => tools.map(t => t.name);

// Chat's guarantee (#1210): it can look at files and the web, and change nothing.
describe('chat mode tool list', () => {
  it('reads files and has nothing that writes, runs a command or delegates', () => {
    expect(names(chatTools())).toEqual(['read', 'list', 'grep', 'glob', 'fetch_url']);
  });

  it('reads images with a vision model, as plan mode does', () => {
    const cfg = { visionModel: 'vision' } as Config;
    expect(chatTools(cfg)[0]).toBe(planTools(cfg)[0]);
    expect(chatTools(cfg)[0]).not.toBe(chatTools()[0]);
  });
});

// fetch_url keys "can the model follow a spill locator" off the presence of `read` in the turn's
// tool list (#377), so dropping `read` from one of these silently hides its saved pages.
describe('tool lists — locator coupling (#377)', () => {
  it('every mode with fetch_url has `read`', () => {
    for (const list of [defaultTools(), planTools(), chatTools()]) {
      expect(names(list)).toEqual(expect.arrayContaining(['fetch_url', 'read']));
    }
  });
});
