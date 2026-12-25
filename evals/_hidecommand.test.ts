import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { pathWithout } from './_hidecommand.js';

let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

it('hides one command and keeps its neighbors and the other directories', async () => {
  root = await mkdtemp(join(tmpdir(), 'hide-command-'));
  const bin = join(root, 'bin');
  const shims = join(root, 'shims');
  await mkdir(bin);
  await mkdir(shims);
  for (const name of ['fakerg', 'neighbor']) {
    await writeFile(join(bin, name), `#!/bin/sh\necho ${name}\n`);
    await chmod(join(bin, name), 0o755);
  }
  const path = await pathWithout('fakerg', [bin, '/usr/bin', '/bin'].join(delimiter), shims);
  const run = (command: string) =>
    execFileSync('/bin/sh', ['-c', command], { env: { PATH: path }, encoding: 'utf8' }).trim();
  expect(run('neighbor')).toBe('neighbor');
  expect(run('command -v fakerg || echo gone')).toBe('gone');
  expect(path.split(delimiter).slice(1)).toEqual(['/usr/bin', '/bin']);
});
