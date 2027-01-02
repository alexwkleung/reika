import ignore from 'ignore';
import { describe, expect, it } from 'vitest';
import type { Config, ContextBundle } from '../types.js';
import { chatTools } from '../tools/index.js';
import { promptGates } from './roundzero.js';
import { buildSystemPrompt, READ_IMAGES_RULE } from './prompt.js';

const bundle: ContextBundle = {
  projectSummary: 'Top-level entries: src/',
  repoMap: 'src/agent/loop.ts',
  instructions: 'Always run the linter.',
  cwd: '/repo',
  hash: 'test',
  fileIndex: [],
  ignore: ignore(),
  skills: [],
};

const chatPrompt = (tools = chatTools()): string =>
  buildSystemPrompt({ bundle, mode: 'chat', ...promptGates(tools, false) });

describe('chat system prompt (#1210)', () => {
  it('names the file tools and the folder, and says nothing can be changed', () => {
    const p = chatPrompt();
    expect(p).toContain('read, list, grep and glob');
    expect(p).toContain('cannot change files or run commands');
    expect(p).toContain('Working directory: /repo');
    expect(p).not.toContain('do not have access');
  });

  it('does not claim file access without the tools', () => {
    const p = chatPrompt([]);
    expect(p).toContain("do not have access to the user's filesystem");
    expect(p).not.toContain('grep');
  });

  it('loads no project context', () => {
    const p = chatPrompt();
    expect(p).not.toContain('src/agent/loop.ts');
    expect(p).not.toContain('Always run the linter.');
  });

  it('has the image rule only with a vision model', () => {
    expect(chatPrompt()).not.toContain(READ_IMAGES_RULE);
    expect(chatPrompt(chatTools({ visionModel: 'vision' } as Config))).toContain(READ_IMAGES_RULE);
  });
});
