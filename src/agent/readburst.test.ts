import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Message } from '../types.js';
import {
  earlierCopyCovers,
  pauseCoversCall,
  pausedRegionsFrom,
  pausedRegionsLabel,
  readBurstEnabled,
  type PausedRegion,
} from './readburst.js';

const saved = process.env.REIKA_READ_BURST;
afterEach(() => {
  if (saved === undefined) delete process.env.REIKA_READ_BURST;
  else process.env.REIKA_READ_BURST = saved;
});

it('is off unless the flag is exactly 1', () => {
  delete process.env.REIKA_READ_BURST;
  expect(readBurstEnabled()).toBe(false);
  process.env.REIKA_READ_BURST = '0';
  expect(readBurstEnabled()).toBe(false);
  process.env.REIKA_READ_BURST = '1';
  expect(readBurstEnabled()).toBe(true);
});

describe('pauseCoversCall', () => {
  let cwd: string;
  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'reika-burst-'));
    await mkdir(join(cwd, 'src'));
    const text = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join('\n');
    for (const f of ['a.ts', 'data.ts']) await writeFile(join(cwd, 'src', f), text);
  });
  afterAll(() => rm(cwd, { recursive: true, force: true }));

  const range: PausedRegion = { path: 'src/a.ts', offset: 40, wholeFile: false };
  const file: PausedRegion = { path: 'src/a.ts', offset: 1, wholeFile: true };
  const covers = (region: PausedRegion, name: string, args: Record<string, unknown>) =>
    pauseCoversCall({ name, args, cwd, regions: [region] });

  it('covers a read by start line, or any line of a whole-file pause', async () => {
    expect(await covers(range, 'read', { path: 'src/a.ts', offset: 40 })).toBe(true);
    expect(await covers(range, 'read', { path: join(cwd, 'src/a.ts'), offset: 40 })).toBe(true);
    expect(await covers(range, 'read', { path: 'src/a.ts', offset: 270 })).toBe(false);
    expect(await covers(range, 'read', { path: 'src/data.ts', offset: 40 })).toBe(false);
    expect(await covers(file, 'read', { path: 'src/a.ts', offset: 270 })).toBe(true);
  });

  it.each([
    ["sed -n '40,60p' src/a.ts", true],
    ["cd src && sed -n '40,60p' a.ts", true],
    ["sed -n '270,300p' src/a.ts", false],
    ['cat src/data.ts', false],
    ['grep -n foo src/a.ts | head', true],
    ['cd src && grep -n foo a.ts | head', true],
    ['grep -n foo src/data.ts | head', false],
  ])('reads the shell command %s the same way', async (command, expected) => {
    expect(await covers(range, 'bash', { command })).toBe(expected);
  });

  it('covers a search of the paused file only; glob and list stay open', async () => {
    expect(await covers(range, 'grep', { pattern: 'x', path: 'src/a.ts' })).toBe(true);
    expect(await covers(range, 'grep', { pattern: 'x', path: 'src/data.ts' })).toBe(false);
    expect(await covers(range, 'grep', { pattern: 'x' })).toBe(false);
    expect(await covers(file, 'glob', { pattern: 'src/**' })).toBe(false);
    expect(await covers(file, 'list', { path: 'src' })).toBe(false);
  });
});

it('names an overlap loop as the whole file, once', () => {
  const looping = [
    { path: 'big.ts', offset: 40, repeats: 3 },
    { path: 'big.ts', offset: 80, repeats: 3 },
    { path: 'b.ts', offset: 1, repeats: 3 },
  ];
  expect(pausedRegionsLabel(pausedRegionsFrom(looping, new Set(['big.ts'])))).toBe(
    'big.ts (every range), b.ts from line 1',
  );
});

describe('earlierCopyCovers', () => {
  const copy = (over: object = {}): Message => ({
    role: 'tool',
    callId: 'c',
    summary: 'Read a.ts',
    payload: 'bytes',
    rendered: 'bytes',
    ...over,
  });
  const check = (prior: Message, over: object = {}) =>
    earlierCopyCovers({
      prior,
      priorLimit: 100,
      limit: 100,
      history: [prior],
      prefixStable: true,
      ...over,
    });

  it('needs the copy live, uncut and at least as wide', () => {
    expect(check(copy())).toBe(true);
    expect(check(copy(), { limit: 50 })).toBe(true);
    expect(check(copy(), { limit: 300 })).toBe(false);
    expect(check(copy({ aged: true }))).toBe(false);
    expect(check(copy({ rendered: 'by[reika: 2 chars omitted]s' }))).toBe(false);
    expect(check(copy({ rendered: undefined }))).toBe(false);
    expect(check(copy(), { history: [] })).toBe(false);
    expect(check(copy(), { prefixStable: false })).toBe(false);
  });
});
