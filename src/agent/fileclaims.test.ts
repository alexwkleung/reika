import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Tool, ToolContext, ToolResult } from '../types.js';
import { claimedEditTool, createFileClaims } from './fileclaims.js';

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'reika-claims-'));
});
afterEach(() => rm(cwd, { recursive: true, force: true }));

const landed = (path: string): ToolResult => ({
  summary: `Edited ${path}`,
  diff: { text: '', path, added: 1, removed: 0 },
});

function pair(run: Tool['run']) {
  const tool: Tool = {
    name: 'edit',
    description: '',
    parameters: { type: 'object', properties: {} },
    run,
  };
  const claims = createFileClaims();
  return [1, 2].map(n => {
    const files = claims(n);
    const wrapped = claimedEditTool(tool, files, async () => {});
    return { files, edit: (path: string) => wrapped.run({ path }, { cwd } as ToolContext) };
  });
}

it('holds a file for the first to edit it, through every spelling of its path', async () => {
  await writeFile(join(cwd, 'a.ts'), '');
  await symlink(join(cwd, 'a.ts'), join(cwd, 'link.ts'));
  const [one, two] = pair(async args => landed(String(args.path)));
  await one.edit('a.ts');
  for (const path of ['a.ts', './a.ts', join(cwd, 'a.ts'), 'link.ts', 'A.ts'])
    expect((await two.edit(path)).summary).toMatch(/^Edit refused: subagent 1 is changing/);
  expect((await one.edit('a.ts')).summary).toBe('Edited a.ts');
  expect(one.files.changed()).toEqual([{ path: 'a.ts', added: 2, removed: 0 }]);
  expect(two.files.changed()).toEqual([]);
});

it('refuses while the first edit is still waiting', async () => {
  let finish = (_: ToolResult): void => {};
  const [one, two] = pair(() => new Promise(resolve => (finish = resolve)));
  const first = one.edit('new.ts');
  expect((await two.edit('new.ts')).summary).toContain('refused');
  await new Promise(resolve => setImmediate(resolve));
  finish(landed('new.ts'));
  await first;
  expect(two.files.refused()).toEqual(['new.ts']);
});

it('gives the file back when the first edit fails, but not after one has landed', async () => {
  let next: ToolResult | Error = { summary: 'Edit failed: not found' };
  const [one, two] = pair(async () => {
    if (next instanceof Error) throw next;
    return next;
  });
  await one.edit('a.ts');
  next = new Error('ENOENT');
  await expect(one.edit('a.ts')).rejects.toThrow('ENOENT');
  next = landed('a.ts');
  expect((await two.edit('a.ts')).summary).toBe('Edited a.ts');
  next = { summary: 'Edit failed: not found' };
  await two.edit('a.ts');
  expect((await one.edit('a.ts')).summary).toContain('subagent 2');
});
