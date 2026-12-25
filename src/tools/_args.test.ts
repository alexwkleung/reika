import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ignore from 'ignore';
import { editTool, positionalEditTool } from './edit.js';
import { grepTool } from './grep.js';
import { imageReadTool, readTool } from './read.js';
import { writeTool } from './write.js';

let cwd: string;
const ctx = () => ({ cwd, ignore: ignore() });

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'reika-args-'));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('a call that leaves out a required argument', () => {
  it('names what is missing and what the call had', async () => {
    for (const tool of [readTool, imageReadTool]) {
      const r = await tool.run({ limit: 75, offset: 1915 }, ctx());
      expect(r.summary).toBe(
        'Read failed: missing path (the call only had limit, offset). Nothing ran. Send it again with path.',
      );
    }
  });

  it('says so when no arguments arrived at all', async () => {
    const r = await editTool.run({}, ctx());
    expect(r.summary).toContain('Edit failed: the call arrived with no arguments');
    expect(r.summary).toContain('Send it again with path, old_string, new_string.');
    expect((await grepTool.run({}, ctx())).summary).toContain('Grep failed: ');
    const positional = await positionalEditTool.run({ insert_after: 'x', new_string: 'y' }, ctx());
    expect(positional.summary).toContain('missing path');
  });

  it('writes nothing: no file called undefined, no file emptied', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'keep\n');
    await writeTool.run({}, ctx());
    await writeTool.run({ path: 'a.txt' }, ctx());
    await editTool.run({ path: 'a.txt', old_string: 'keep' }, ctx());
    expect(readdirSync(cwd)).toEqual(['a.txt']);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('keep\n');
  });

  it('takes an empty string as an argument', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'keep\ndrop\n');
    await editTool.run({ path: 'a.txt', old_string: 'drop\n', new_string: '' }, ctx());
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('keep\n');
    expect((await writeTool.run({ path: 'b.txt', content: '' }, ctx())).summary).toMatch(/^Wrote /);
  });
});
