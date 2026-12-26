import { describe, expect, it } from 'vitest';
import { approvalHeading, diffStat, pageTitle } from './dialogtext.js';

describe('approvalHeading', () => {
  it('says what each tool will do', () => {
    expect(approvalHeading('bash', '/repo')).toEqual({
      verb: 'Run a command',
      target: null,
      where: '/repo',
    });
    expect(approvalHeading('edit', 'src/app.ts')).toEqual({
      verb: 'Edit',
      target: 'src/app.ts',
      where: null,
    });
    expect(approvalHeading('write', 'notes.md').verb).toBe('Write');
    expect(approvalHeading('fetch_url', 'example.com')).toMatchObject({
      verb: 'Fetch from',
      target: 'example.com',
    });
    expect(approvalHeading('mcp__docs__find', 'docs:find')).toMatchObject({
      verb: 'Mcp docs:find',
      target: 'docs:find',
    });
  });
});

describe('diffStat', () => {
  it('counts added and removed lines, and is null for none', () => {
    expect(diffStat('  a\n- b\n+ c\n+ d')).toEqual({ added: 2, removed: 1 });
    expect(diffStat('  unchanged')).toBeNull();
  });
});

describe('pageTitle', () => {
  const open = (...kinds: string[]) => kinds.map(kind => ({ dialog: { kind } }));

  it('says what the agent is waiting for, and nothing for a dialog the user opened', () => {
    expect(pageTitle([])).toBe('reika');
    expect(pageTitle(open('question'))).toBe('Question · reika');
    expect(pageTitle(open('model', 'approval'))).toBe('Approval needed · reika');
    for (const kind of ['confirm', 'model', 'session']) expect(pageTitle(open(kind))).toBe('reika');
  });
});
