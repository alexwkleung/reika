import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ignore from 'ignore';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildRepoMap,
  hashIdentifier,
  identifierHashes,
  packRepoMap,
  repoMapBudgetFor,
} from './repomap.js';

// The crawl hashes identifiers instead of holding them as strings — the ranking only asks whether
// a file mentions a name it already knows. The hash has to read a file the way the regex it
// replaced did, or a mention is lost from the map.
describe('identifierHashes', () => {
  const WORD = /[A-Za-z_]\w*/g;

  it('finds every whole word a file holds, and nothing else', () => {
    const src = 'const a1 = load_config(b);\n// _private, and a trailing ünïcode\n';
    const words = new Set(src.match(WORD));
    const hashes = identifierHashes(src);
    expect(hashes.size).toBe(words.size);
    for (const w of words) expect(hashes.has(hashIdentifier(w))).toBe(true);
  });

  it('reads `1abc` as `abc`, the way the regex did', () => {
    // `\w` continues a word but cannot start one, so the digits are not part of the name.
    const hashes = identifierHashes('1abc 42 7x');
    expect([...hashes].sort()).toEqual([hashIdentifier('abc'), hashIdentifier('x')].sort());
  });

  it('is the same function on both sides of the ranking', () => {
    // A symbol's name is hashed by `hashIdentifier`; the file that mentions it, by the scan.
    expect(identifierHashes('call SomeName()').has(hashIdentifier('SomeName'))).toBe(true);
  });

  it('keeps the ranking: a name is credited to the file that defines it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reika-repomap-hash-'));
    try {
      await writeFile(join(dir, 'core.py'), 'def load_config():\n    pass\n');
      await writeFile(join(dir, 'leaf.py'), 'def unused_helper():\n    pass\n');
      await writeFile(join(dir, 'a.py'), 'from core import load_config\nload_config()\n');
      const map = await buildRepoMap(dir, ignore());
      expect(map.split('\n')[0]).toBe('core.py: load_config');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('buildRepoMap', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'reika-repomap-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function write(files: Record<string, string>): Promise<void> {
    for (const [rel, content] of Object.entries(files)) {
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), content);
    }
  }

  it('ranks a file above another when more files mention its symbols, across languages', async () => {
    await write({
      'core.py': 'def load_config():\n    pass\n',
      'leaf.py': 'def unused_helper():\n    pass\n',
      'a.py': 'from core import load_config\nload_config()\n',
      'b.py': 'import core\ncore.load_config()\n',
      'tool.sh': 'python -c "load_config"\n',
    });
    const map = await buildRepoMap(dir, ignore());
    expect(map.split('\n')).toEqual(['core.py: load_config', 'leaf.py: unused_helper']);
  });

  it('a name mentioned in every file earns no credit', async () => {
    await write({
      'common.go': 'package p\nfunc Log() {}\n',
      'engine.go': 'package p\nfunc Render() {}\n',
      'x.go': 'package p\nfunc a() { Log(); Render() }\n',
      'y.go': 'package p\nfunc b() { Log() }\n',
      'z.go': 'package p\nfunc c() { Log() }\n',
    });
    // Log is in 3/5 files, Render in 1/5: df*log(N/df) gives 3*log(5/3)=1.53 vs 1*log(5)=1.61.
    const map = await buildRepoMap(dir, ignore());
    expect(map.split('\n')[0]).toBe('engine.go: Render');
  });

  it('a .ts module used only by .svelte files ranks above one nothing mentions', async () => {
    await write({
      'lib/shared.ts': 'export function formatDate(d: Date) { return String(d); }\n',
      'lib/lonely.ts': 'export function neverCalled() {}\n',
      'ui/Card.svelte': [
        '<script lang="ts">',
        'import { formatDate } from "../lib/shared";',
        '</script>',
        '<p>{formatDate(new Date())}</p>',
      ].join('\n'),
      'ui/Table.svelte': [
        '<script lang="ts">',
        'import { formatDate } from "../lib/shared";',
        '</script>',
        '<td>{formatDate(row.date)}</td>',
      ].join('\n'),
    });
    const map = await buildRepoMap(dir, ignore());
    expect(map.split('\n')[0]).toBe('lib/shared.ts: formatDate');
    expect(map).toContain('ui/Card.svelte: Card');
  });

  it('caps symbols per file and reports the remainder', async () => {
    const names = Array.from({ length: 30 }, (_, i) => `sym${i}`);
    await write({
      'wide.rs': names.map(n => `pub fn ${n}() {}`).join('\n'),
    });
    const map = await buildRepoMap(dir, ignore());
    expect(map).toBe(`wide.rs: ${names.slice(0, 24).join(', ')} (+6 more)`);
  });

  it('omits files past the budget and counts them', async () => {
    await write({
      'a.py': 'def first_function():\n    pass\n',
      'b.py': 'def second_function():\n    pass\n',
      'c.py': 'def third_function():\n    pass\n',
    });
    const map = await buildRepoMap(dir, ignore(), 25);
    expect(map).toBe('a.py: first_function\n(2 more files omitted)');
  });

  it('skips Go test files, gitignored paths, and hardcoded build dirs', async () => {
    await write({
      'lib.go': 'package p\nfunc Real() {}\n',
      'lib_test.go': 'package p\nfunc TestReal(t *T) {}\n',
      'gen/out.go': 'package gen\nfunc Generated() {}\n',
      'target/build.rs': 'pub fn built() {}\n',
    });
    const map = await buildRepoMap(dir, ignore().add('gen/'));
    expect(map).toBe('lib.go: Real');
  });

  it('stops reading at the file cap, keeping the shallow files first', async () => {
    await write({
      'z.py': 'def root_last():\n    pass\n',
      'a/nested.py': 'def nested_first():\n    pass\n',
      'b.py': 'def root_first():\n    pass\n',
    });
    // Two of three: the root's files are all read before any subdirectory is opened, and the
    // cut is not reported as a budget omission — the map simply never saw the third file.
    const map = await buildRepoMap(dir, ignore(), undefined, { dirs: 4000, files: 2 });
    expect(map.split('\n').sort()).toEqual(['b.py: root_first', 'z.py: root_last']);
  });

  it('stops descending at the directory cap', async () => {
    await write({
      'top.rs': 'pub fn top() {}\n',
      'a/mid.rs': 'pub fn mid() {}\n',
      'a/b/low.rs': 'pub fn low() {}\n',
    });
    const map = await buildRepoMap(dir, ignore(), undefined, { dirs: 2, files: 3000 });
    expect(map.split('\n').sort()).toEqual(['a/mid.rs: mid', 'top.rs: top']);
  });
});

describe('repoMapBudgetFor', () => {
  it('scales with the window between the old default and a cap', () => {
    expect(repoMapBudgetFor(undefined)).toBe(3200);
    expect(repoMapBudgetFor(8000)).toBe(3200);
    expect(repoMapBudgetFor(16000)).toBe(3200);
    expect(repoMapBudgetFor(24000)).toBe(4800);
    expect(repoMapBudgetFor(32000)).toBe(6400);
    expect(repoMapBudgetFor(262000)).toBe(12000);
  });

  it('an explicit budget wins over any window', () => {
    expect(repoMapBudgetFor(262000, 2000)).toBe(2000);
    expect(repoMapBudgetFor(undefined, 9000)).toBe(9000);
  });
});

describe('packRepoMap', () => {
  it('fills in rank order, skipping a line that does not fit for a shorter one below it', () => {
    const out = packRepoMap(['a.ts: one', `b.ts: ${'x'.repeat(40)}`, 'c.ts: three'], 30);
    expect(out.split('\n')).toEqual(['a.ts: one', 'c.ts: three', '(1 more files omitted)']);
  });
});
