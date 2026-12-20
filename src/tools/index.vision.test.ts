import { describe, expect, it } from 'vitest';
import type { Config } from '../types.js';
import { defaultTools, grindTools, planTools } from './index.js';
import { imageReadTool, readTool } from './read.js';

// The image-reading `read` rides REIKA_VISION_MODEL. Without it every list must hold the plain tool,
// so the round-0 prefix of a session with no vision model is byte-identical to before.
describe('tool lists — read with a vision model', () => {
  const vision = { visionModel: 'qwen-vl' } as Config;
  const plain = {} as Config;
  const readOf = (tools: { name: string }[]) => tools.find(t => t.name === 'read');

  it('uses imageReadTool in every list that has read, when a vision model is set', () => {
    expect(readOf(defaultTools(vision))).toBe(imageReadTool);
    expect(readOf(planTools(vision))).toBe(imageReadTool);
    expect(readOf(grindTools(vision))).toBe(imageReadTool);
  });

  it('keeps readTool when none is set', () => {
    expect(readOf(defaultTools(plain))).toBe(readTool);
    expect(readOf(planTools(plain))).toBe(readTool);
    expect(readOf(grindTools(plain))).toBe(readTool);
    expect(readOf(defaultTools())).toBe(readTool);
  });

  it('changes nothing else in the list', () => {
    expect(defaultTools(vision).map(t => t.name)).toEqual(defaultTools(plain).map(t => t.name));
  });
});
