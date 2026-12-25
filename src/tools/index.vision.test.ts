import { describe, expect, it } from 'vitest';
import type { Config } from '../types.js';
import { defaultTools, grindTools, planTools } from './index.js';
import { imageReadTool, pdfFigureReadTool, readTool } from './read.js';

// The image-reading `read` rides REIKA_VISION_MODEL. Without it every list must hold the plain tool,
// so the round-0 prefix of a session with no vision model is byte-identical to before.
describe('tool lists — read with a vision model', () => {
  const vision = { visionModel: 'qwen-vl' } as Config;
  const plain = {} as Config;
  const readOf = (tools: { name: string }[]) => tools.find(t => t.name === 'read');

  const onPlatform = (platform: string, run: () => void) => {
    const real = process.platform;
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      run();
    } finally {
      Object.defineProperty(process, 'platform', { value: real });
    }
  };

  it('uses the describing read in every list that has read, when a vision model is set', () => {
    for (const list of [defaultTools, planTools, grindTools]) {
      onPlatform('darwin', () => expect(readOf(list(vision))).toBe(pdfFigureReadTool));
      onPlatform('linux', () => expect(readOf(list(vision))).toBe(imageReadTool));
    }
  });

  it('does not promise PDF figures when they are turned off (#1237)', () => {
    onPlatform('darwin', () =>
      expect(readOf(defaultTools({ ...vision, pdfVisionPages: 0 }))).toBe(imageReadTool),
    );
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
