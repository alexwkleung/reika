import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ignore from 'ignore';
import { spawnSync } from 'node:child_process';
import {
  compilePattern,
  grepTool,
  includeMatcher,
  normalizePattern,
  resetGrepEngineProbe,
  rgIncludeGlobs,
  rgSearch,
  type GrepState,
} from './grep.js';
import { resetSpillDir } from './_spill.js';

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'reika-grep-'));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe('grepTool', () => {
  it('returns the matching line plus surrounding context', async () => {
    await writeFile(
      join(cwd, 'a.css'),
      ['before2', 'before1', '.target {', '  color: red;', '}', 'after2'].join('\n'),
      'utf8',
    );
    const result = await grepTool.run({ pattern: '\\.target' }, { cwd, ignore: ignore() });
    const lines = (result.payload ?? '').split('\n');
    // Match line uses ':'; context lines use '-'. The body (color: red;) must be present.
    expect(lines).toContain('a.css:3: .target {');
    expect(lines).toContain('a.css:1- before2');
    expect(lines).toContain('a.css:4-   color: red;');
    expect(lines).toContain('a.css:5- }');
  });

  it('merges adjacent matches into one block without repeating lines', async () => {
    await writeFile(join(cwd, 'b.txt'), ['x', 'hit', 'mid', 'hit', 'y'].join('\n'), 'utf8');
    const result = await grepTool.run({ pattern: 'hit' }, { cwd, ignore: ignore() });
    const payload = result.payload ?? '';
    // Two matches within 2 lines collapse into a single contiguous block (no '--' separator).
    expect(payload).not.toContain('--');
    expect(result.summary).toMatch(/Found 2 matches/);
    // 'mid' appears once as shared context, not duplicated.
    expect(payload.match(/ mid$/gm)?.length).toBe(1);
  });

  it('separates non-adjacent blocks with --', async () => {
    const filler = Array.from({ length: 10 }, (_, i) => `pad${i}`);
    await writeFile(join(cwd, 'c.txt'), ['hit', ...filler, 'hit'].join('\n'), 'utf8');
    const result = await grepTool.run({ pattern: 'hit' }, { cwd, ignore: ignore() });
    expect(result.payload ?? '').toContain('\n--\n');
  });

  it('truncates very long lines', async () => {
    await writeFile(join(cwd, 'd.txt'), 'match ' + 'z'.repeat(500), 'utf8');
    const result = await grepTool.run({ pattern: 'match' }, { cwd, ignore: ignore() });
    expect(result.payload ?? '').toContain('…');
  });

  it('accepts glob-style include filters ("*.css", "**/*.css")', async () => {
    await mkdir(join(cwd, 'nested'), { recursive: true });
    await writeFile(join(cwd, 'nested', 'styles.css'), '.app-sidebar { color: red; }', 'utf8');
    await writeFile(join(cwd, 'nested', 'app.ts'), 'const sidebar = 1;', 'utf8');
    for (const include of ['*.css', '**/*.css', '.css']) {
      const result = await grepTool.run({ pattern: 'sidebar', include }, { cwd, ignore: ignore() });
      expect(result.summary, `include=${include}`).toMatch(/Found 1 matches/);
      expect(result.payload ?? '').toContain('styles.css');
    }
  });

  // Observed: "*.ts,*.tsx" searched .tsx alone, and a symbol defined in a .ts file came back as a
  // silent 0 matches that the model took as "it doesn't exist".
  it('matches every entry of a list or brace include, not just the last', async () => {
    await writeFile(join(cwd, 'index.ts'), 'export function defaultTools() {}', 'utf8');
    await writeFile(join(cwd, 'App.tsx'), 'defaultTools();', 'utf8');
    await writeFile(join(cwd, 'notes.md'), 'defaultTools', 'utf8');
    for (const include of ['*.ts,*.tsx', '*.ts, *.tsx', '*.{ts,tsx}', '**/*.{ts,tsx}']) {
      const result = await grepTool.run(
        { pattern: 'defaultTools\\(', include },
        { cwd, ignore: ignore() },
      );
      expect(result.summary, `include=${include}`).toMatch(/Found 2 matches/);
    }
  });

  it('reports a missing path instead of 0 matches', async () => {
    const result = await grepTool.run(
      { pattern: 'sidebar', path: 'no/such/dir' },
      { cwd, ignore: ignore() },
    );
    expect(result.summary).toContain('path not found: no/such/dir');
    expect(result.summary).not.toContain('Found 0');
  });

  it('says so when the include filter excluded every file', async () => {
    await writeFile(join(cwd, 'a.txt'), 'sidebar', 'utf8');
    await writeFile(join(cwd, 'b.txt'), 'sidebar', 'utf8');
    const result = await grepTool.run(
      { pattern: 'sidebar', include: '*.css' },
      { cwd, ignore: ignore() },
    );
    expect(result.summary).toContain('include "*.css" matched none of the 2 file(s)');
  });
});

describe('grepTool explicit ignored target', () => {
  it('searches inside a gitignored directory when the path names it', async () => {
    await mkdir(join(cwd, 'release'), { recursive: true });
    await writeFile(join(cwd, 'release/latest-mac.yml'), 'version: 1.0.0', 'utf8');
    const ig = ignore().add(['release/']);
    const scoped = await grepTool.run({ pattern: 'version', path: 'release' }, { cwd, ignore: ig });
    expect(scoped.summary).toBe('Found 1 matches for /version/');
    // Unchanged from the repo root: the ignore file still applies when it wasn't the target.
    const root = await grepTool.run({ pattern: 'version' }, { cwd, ignore: ig });
    expect(root.summary).toBe('Found 0 matches for /version/');
  });
});

describe('grepTool spill (REIKA_SPILL)', () => {
  const spillDirs: string[] = [];

  beforeEach(() => {
    resetSpillDir();
    process.env.REIKA_SPILL = '1';
  });

  afterEach(async () => {
    delete process.env.REIKA_SPILL;
    resetSpillDir();
    for (const d of spillDirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  // 7 files x `perFile` matches. Matches are spaced wider than 2xCONTEXT so every one is its own
  // block (adjacent ones would merge into a single range), and the per-file count puts the
  // 100-match inline boundary in the middle of a file rather than on a file edge. The default
  // total (210) sits under SPILL_MAX_MATCHES so the summary can report an exact count.
  async function writeManyMatches(perFile = 30): Promise<void> {
    for (let f = 0; f < 7; f++) {
      const lines: string[] = [];
      for (let i = 0; i < perFile; i++) {
        lines.push('needle', 'pad', 'pad', 'pad', 'pad', 'pad', 'pad');
      }
      await writeFile(join(cwd, `f${f}.txt`), lines.join('\n'), 'utf8');
    }
  }

  it('caps the inline page but saves the full result and points at it', async () => {
    await writeManyMatches();
    const result = await grepTool.run({ pattern: 'needle' }, { cwd, ignore: ignore() });
    const payload = result.payload ?? '';
    const locator = /saved to (\S+\.txt)/.exec(payload)?.[1];
    expect(locator).toBeTruthy();
    spillDirs.push(dirname(locator!));

    // The summary reports the honest total, not the "100+" floor the walk used to stop at.
    expect(result.summary).toBe('Found 210 matches for /needle/ — showing 100');
    // The inline page is bounded; the spill file holds everything.
    const inlineHits = payload.split('\n').filter(l => /:\d+: /.test(l)).length;
    expect(inlineHits).toBe(100);
    const saved = await readFile(locator!, 'utf8');
    expect(saved.split('\n').filter(l => /:\d+: /.test(l)).length).toBe(210);
    // The inline page is a true prefix of the saved result — no reformatting between them.
    expect(saved.startsWith(payload.slice(0, payload.indexOf('\n\n(Showing')))).toBe(true);
  });

  it('reports a floor rather than a false total once collection hits the ceiling', async () => {
    await writeManyMatches(60); // 420 > SPILL_MAX_MATCHES
    const result = await grepTool.run({ pattern: 'needle' }, { cwd, ignore: ignore() });
    const payload = result.payload ?? '';
    spillDirs.push(dirname(/saved to (\S+\.txt)/.exec(payload)![1]));
    // The walk stopped early, so the count is honest about being a floor — claiming 300 exactly
    // would assert something the search never established.
    expect(result.summary).toBe('Found 300+ matches for /needle/ — showing 100');
    expect(payload).toContain('Showing 100 of 300+ matches');
  });

  it('never cuts a context block in half', async () => {
    await writeManyMatches();
    const result = await grepTool.run({ pattern: 'needle' }, { cwd, ignore: ignore() });
    const payload = result.payload ?? '';
    spillDirs.push(dirname(/saved to (\S+\.txt)/.exec(payload)![1]));
    const body = payload.slice(0, payload.indexOf('\n\n(Showing'));
    // Each emitted block is `pad / pad / needle / pad / pad`; a cut mid-block would leave a
    // trailing context line with no match line after it.
    for (const block of body.split('\n--\n')) {
      expect(block.split('\n').filter(l => /:\d+: /.test(l)).length).toBe(1);
    }
  });

  it('is byte-identical to the capped result when the flag is off', async () => {
    await writeManyMatches();
    const on = await grepTool.run({ pattern: 'needle' }, { cwd, ignore: ignore() });
    spillDirs.push(dirname(/saved to (\S+\.txt)/.exec(on.payload ?? '')![1]));
    process.env.REIKA_SPILL = '0';
    const off = await grepTool.run({ pattern: 'needle' }, { cwd, ignore: ignore() });
    expect(off.summary).toBe('Found 100+ matches for /needle/');
    expect(off.payload).not.toContain('saved to');
  });

  it('leaves an under-cap result untouched', async () => {
    await writeFile(join(cwd, 'a.txt'), ['needle', 'x', 'needle'].join('\n'), 'utf8');
    const result = await grepTool.run({ pattern: 'needle' }, { cwd, ignore: ignore() });
    expect(result.summary).toBe('Found 2 matches for /needle/');
    expect(result.payload).not.toContain('saved to');
  });

  it('still spills when the crossing range is the last one', async () => {
    // Contiguous hits merge into ONE range, which the per-range check never gets to look past.
    // Without the post-loop close, 150 matches came back inline with no artifact behind them.
    const lines = Array.from({ length: 150 }, () => 'needle').join('\n');
    await writeFile(join(cwd, 'dense.txt'), lines, 'utf8');
    const result = await grepTool.run({ pattern: 'needle' }, { cwd, ignore: ignore() });
    const payload = result.payload ?? '';
    const locator = /saved to (\S+\.txt)/.exec(payload)?.[1];
    expect(locator).toBeTruthy();
    spillDirs.push(dirname(locator!));
    expect(result.summary).toBe('Found 150 matches for /needle/ — showing 150');
    const saved = await readFile(locator!, 'utf8');
    expect(saved.split('\n').filter(l => /:\d+: /.test(l)).length).toBe(150);
    expect(payload.startsWith(saved)).toBe(true);
  });

  it('returns exactly the cap plainly, since nothing was held back', async () => {
    await writeFile(join(cwd, 'a.txt'), 'needle\n'.repeat(100), 'utf8');
    const result = await grepTool.run({ pattern: 'needle' }, { cwd, ignore: ignore() });
    expect(result.summary).toBe('Found 100 matches for /needle/');
    expect(result.payload).not.toContain('saved to');
  });
});

describe('grepTool whole-file pre-test', () => {
  it('still finds ^-anchored and $-anchored matches on lines other than the first/last', async () => {
    await writeFile(
      join(cwd, 'a.ts'),
      ['// header', 'import x from "y";', 'const end;', 'tail'].join('\n'),
      'utf8',
    );
    const anchoredStart = await grepTool.run({ pattern: '^import' }, { cwd, ignore: ignore() });
    expect(anchoredStart.summary).toMatch(/Found 1 matches/);
    const anchoredEnd = await grepTool.run({ pattern: 'end;$' }, { cwd, ignore: ignore() });
    expect(anchoredEnd.summary).toMatch(/Found 1 matches/);
    const both = await grepTool.run({ pattern: '^const end;$' }, { cwd, ignore: ignore() });
    expect(both.summary).toMatch(/Found 1 matches/);
  });

  it('does not report a match that only spans lines', async () => {
    await writeFile(join(cwd, 'b.ts'), ['foo', 'bar'].join('\n'), 'utf8');
    const result = await grepTool.run({ pattern: 'foo\\s+bar' }, { cwd, ignore: ignore() });
    expect(result.summary).toMatch(/Found 0 matches/);
  });
});

describe('normalizePattern (shell-grep dialect)', () => {
  it('rewrites \\< \\> word anchors to \\b and says so', () => {
    const { pattern, note } = normalizePattern('\\<foo\\>');
    expect(pattern).toBe('\\bfoo\\b');
    expect(note).toContain('\\< \\> → \\b');
  });

  it('rewrites POSIX bracket classes inside a bracket expression', () => {
    const { pattern, note } = normalizePattern('[[:space:]]+x[^[:digit:]]');
    expect(pattern).toBe('[\\s]+x[^0-9]');
    expect(note).toContain('[:space:]');
    expect(note).toContain('[:digit:]');
  });

  it('leaves JS patterns, escapes, and unknown classes untouched', () => {
    for (const p of ['\\bfoo\\b', '[<>]', 'a\\\\<b', '[[:nope:]]', '(?<=x)y', '\\d+']) {
      expect(normalizePattern(p)).toEqual({ pattern: p, note: '' });
    }
  });

  it('end to end: a shell-grep pattern finds the symbol and the summary shows the rewrite', async () => {
    await writeFile(join(cwd, 'c.ts'), ['const foo = 1;', 'const foobar = 2;'].join('\n'), 'utf8');
    const result = await grepTool.run({ pattern: '\\<foo\\>' }, { cwd, ignore: ignore() });
    expect(result.summary).toMatch(/^Found 1 matches for \/\\bfoo\\b\/ \(rewrote POSIX/);
    expect(result.payload).toContain('c.ts:1: const foo = 1;');
  });
});

describe('includeMatcher', () => {
  const match = (include: string, paths: string[]) => {
    const m = includeMatcher(include)!;
    return paths.filter(p => m(p));
  };

  it('matches every entry of a list or a brace, spaces inside the brace included', () => {
    const paths = ['a.ts', 'b/c.tsx', 'd.md', 'e.js'];
    expect(match('*.ts,*.tsx,*.md', paths)).toEqual(['a.ts', 'b/c.tsx', 'd.md']);
    expect(match('src/**/*.{ts, tsx}', ['src/a.ts', 'src/b/c.tsx', 'lib/d.ts'])).toEqual([
      'src/a.ts',
      'src/b/c.tsx',
    ]);
  });

  it('keeps the prefix of a name pattern instead of reducing it to a suffix', () => {
    expect(match('test_*.py', ['test_a.py', 'util.py', 'pkg/test_b.py'])).toEqual([
      'test_a.py',
      'pkg/test_b.py',
    ]);
  });

  it('reads bare extensions and bare names', () => {
    expect(match('.ts', ['a.ts', 'b.tsx'])).toEqual(['a.ts']);
    expect(match('ts', ['a.ts', 'b.tsx'])).toEqual(['a.ts']);
    expect(match('Dockerfile', ['Dockerfile', 'x/Dockerfile', 'x.Dockerfile.bak'])).toEqual([
      'Dockerfile',
      'x/Dockerfile',
    ]);
  });

  it('treats a bare star as no filter', () => {
    expect(includeMatcher('*')).toBeUndefined();
    expect(includeMatcher('**/*')).toBeUndefined();
  });
});

describe('compilePattern', () => {
  it('searches an invalid regex as literal text and says so', () => {
    const c = compilePattern('useThing(');
    expect(c.re.test('const x = useThing(1);')).toBe(true);
    expect(c.note).toMatch(/not a valid regex.*searched as literal text/);
  });

  it('reads a leading (?i) as the case flag', () => {
    const c = compilePattern('(?i)HELLO');
    expect(c.re.test('hello world')).toBe(true);
    expect(c.note).toContain('case-insensitive');
  });

  it('leaves a valid pattern alone', () => {
    const c = compilePattern('foo\\(');
    expect(c.note).toBe('');
    expect(c.re.test('foo(')).toBe(true);
  });

  it('compiles Unicode property escapes with u instead of reading \\p as literal', () => {
    const c = compilePattern('\\p{L}+');
    expect(c.note).toBe('');
    expect(c.re.test('café')).toBe(true);
    expect(c.re.test('123')).toBe(false);
    expect(compilePattern('\\P{L}').re.test('5')).toBe(true);
  });

  it('reads flag groups beyond (?i)', () => {
    const c = compilePattern('(?is)hello.WORLD');
    expect(c.note).toContain('case-insensitive');
    expect(c.note).toContain('read (?is) as flags');
    expect(c.re.test('HELLO\nWORLD')).toBe(true);
  });

  it('accepts m and repeated flags in the group instead of throwing', () => {
    for (const lead of ['(?m)', '(?im)', '(?ims)', '(?ii)']) {
      const { re, preRe, note } = compilePattern(`${lead}^import`);
      expect(re.test('import x'), lead).toBe(true);
      expect(preRe.test('a\nimport x'), lead).toBe(true);
      expect(note, lead).not.toContain('literal text');
    }
  });

  it('reads an escaped backslash before p{ as literal text, not a property escape', () => {
    const { re, note } = compilePattern('\\\\p{L}');
    expect(re.test('use \\p{L} here')).toBe(true);
    expect(note).toBe('');
    expect(compilePattern('\\\\\\p{L}').re.flags).toContain('u');
  });
});

describe('grep silent zeros', () => {
  const run = (args: Record<string, unknown>) => grepTool.run(args, { cwd, ignore: ignore() });

  it('matches $ at the end of a CRLF line', async () => {
    await writeFile(join(cwd, 'crlf.txt'), 'hello world\r\nfoo bar\r\n');
    const result = await run({ pattern: 'world$' });
    expect(result.summary).toMatch(/^Found 1 matches/);
    expect(result.payload).not.toContain('\r');
  });

  it('names files skipped for size when nothing matched', async () => {
    await writeFile(join(cwd, 'big.js'), 'a'.repeat(1_100_000) + '\nNEEDLE\n');
    const result = await run({ pattern: 'NEEDLE' });
    expect(result.summary).toMatch(/Found 0 matches.*skipped files over 1MB: big\.js/);
  });

  it('says a single oversize file was skipped rather than reporting 0', async () => {
    await writeFile(join(cwd, 'big.js'), 'a'.repeat(1_100_000));
    const result = await run({ pattern: 'a', path: 'big.js' });
    expect(result.summary).toMatch(/skipped big\.js: over 1MB/);
  });

  it('names dot and build dirs it did not enter when nothing matched', async () => {
    await mkdir(join(cwd, '.github/workflows'), { recursive: true });
    await writeFile(join(cwd, '.github/workflows/ci.yml'), 'name: ci\n');
    await writeFile(join(cwd, 'a.ts'), '');
    const result = await run({ pattern: 'name: ci' });
    expect(result.summary).toMatch(/not searched: \.github/);
    const filtered = await run({ pattern: 'name', include: '*.yml' });
    expect(filtered.summary).toMatch(/matched none.*not searched: \.github/);
  });

  it('says a pattern spanning lines cannot match', async () => {
    await writeFile(join(cwd, 'a.ts'), 'one\ntwo\n');
    const result = await run({ pattern: 'one\\ntwo' });
    expect(result.summary).toMatch(/matching is per line/);
  });

  it('shows the match on a long line instead of the head', async () => {
    await writeFile(join(cwd, 'min.js'), 'x'.repeat(500) + 'NEEDLE_FAR' + 'y'.repeat(500) + '\n');
    const result = await run({ pattern: 'NEEDLE_FAR' });
    const hit = (result.payload ?? '').split('\n').find(l => l.startsWith('min.js:1:'))!;
    expect(hit).toContain('NEEDLE_FAR');
    expect(hit).toMatch(/^min\.js:1: …x+NEEDLE_FARy+…$/);
  });

  // Root ignores file modes, so the permission bits prove nothing there; skip those runs rather
  // than assert something the platform cannot show.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'searches past an unreadable directory instead of failing the whole call',
    async () => {
      await writeFile(join(cwd, 'ok.ts'), 'needle here\n', 'utf8');
      const locked = join(cwd, 'locked');
      await mkdir(locked);
      await writeFile(join(locked, 'hidden.ts'), 'needle\n', 'utf8');
      await chmod(locked, 0o000);
      try {
        const hit = await run({ pattern: 'needle' });
        expect(hit.summary).toMatch(/^Found 1 matches for \/needle\//);
        expect(hit.summary).toContain('could not read 1 directory: locked');
        expect(hit.payload).toContain('ok.ts:1: needle here');

        const zero = await run({ pattern: 'absent' });
        expect(zero.summary).toMatch(/^Found 0 matches for \/absent\//);
        expect(zero.summary).toContain('could not read 1 directory: locked');
      } finally {
        await chmod(locked, 0o755);
      }

      const lockedFile = join(cwd, 'private.ts');
      await writeFile(lockedFile, 'needle\n', 'utf8');
      await chmod(lockedFile, 0o000);
      try {
        const zero = await run({ pattern: 'absent' });
        expect(zero.summary).toContain('could not read 1 file');
      } finally {
        await chmod(lockedFile, 0o644);
      }
    },
  );
});

describe('grep abort', () => {
  const ctx = (signal?: AbortSignal) => ({ cwd, ignore: ignore(), ...(signal ? { signal } : {}) });

  it('does not start when the signal is already aborted', async () => {
    await writeFile(join(cwd, 'a.ts'), 'needle\n', 'utf8');
    const result = await grepTool.run({ pattern: 'needle' }, ctx(AbortSignal.abort()));
    expect(result.summary).toBe('Grep aborted: /needle/ (not run)');
    expect(result.payload).toBeUndefined();
  });

  it('stops at the next check and reports what it had', async () => {
    await writeFile(join(cwd, 'a.ts'), 'needle\n', 'utf8');
    const controller = new AbortController();
    // Abort right after dispatch (which stops at its first await), before the walk's first check.
    const pending = grepTool.run({ pattern: 'needle' }, ctx(controller.signal));
    controller.abort();
    const result = await pending;
    expect(result.summary).toMatch(/^Grep aborted after \d+ match(es)? for \/needle\//);
  });
});

describe('rgIncludeGlobs', () => {
  it('maps the common include shapes onto rg -g', () => {
    expect(rgIncludeGlobs('*.ts')).toEqual(['*.ts']);
    expect(rgIncludeGlobs('*.ts,*.tsx')).toEqual(['*.ts', '*.tsx']);
    expect(rgIncludeGlobs('*.{ts, tsx}')).toEqual(['*.{ts,tsx}']);
    expect(rgIncludeGlobs('.ts')).toEqual(['*.ts']);
    expect(rgIncludeGlobs('ts')).toEqual(['ts', '*.ts']);
    expect(rgIncludeGlobs('Dockerfile')).toEqual(['Dockerfile', '*.Dockerfile']);
    expect(rgIncludeGlobs('**/*.css')).toEqual(['**/*.css']);
    expect(rgIncludeGlobs('*')).toBeNull();
  });

  it('returns null for filters that would change meaning', () => {
    expect(rgIncludeGlobs('src/a.ts')).toBeNull();
    expect(rgIncludeGlobs('!*.ts')).toBeNull();
    expect(rgIncludeGlobs('a\\*.ts')).toBeNull();
    expect(rgIncludeGlobs('*.@(ts|js)')).toBeNull();
    expect(rgIncludeGlobs('[!a]*.ts')).toBeNull();
    expect(rgIncludeGlobs('f{1..3}.ts')).toBeNull();
    expect(rgIncludeGlobs('*.[jt]s')).toEqual(['*.[jt]s']);
  });
});

const rgInstalled = spawnSync('rg', ['--version']).status === 0;

function emptyState(limit = 100): GrepState {
  return {
    count: 0,
    out: [],
    scanned: 0,
    excluded: 0,
    limit,
    oversize: [],
    skippedDirs: new Set(),
    unreadableDirs: [],
    unreadableFiles: 0,
  };
}

async function withEngine<T>(engine: 'js' | 'rg', fn: () => Promise<T>): Promise<T> {
  const prev = process.env.REIKA_GREP_ENGINE;
  process.env.REIKA_GREP_ENGINE = engine;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.REIKA_GREP_ENGINE;
    else process.env.REIKA_GREP_ENGINE = prev;
    resetGrepEngineProbe();
  }
}

describe('rg engine', () => {
  it.skipIf(!rgInstalled)('answers a simple search and fills the state in JS order', async () => {
    await writeFile(join(cwd, 'a.ts'), ['one', 'needle', 'two'].join('\n'), 'utf8');
    const state = emptyState();
    const outcome = await rgSearch({
      cwd,
      pathArg: '.',
      pattern: 'needle',
      literal: false,
      caseInsensitive: false,
      applyIgnore: true,
      ig: ignore(),
      suffix: undefined,
      includeGlobs: [],
      limit: state.limit,
      state,
    });
    expect(outcome).toBe('ok');
    expect(state.count).toBe(1);
    expect(state.out).toEqual(['a.ts:1- one', 'a.ts:2: needle', 'a.ts:3- two']);
  });

  it.skipIf(!rgInstalled)(
    'matches the JS engine on context, include, truncation and dialect',
    async () => {
      await writeFile(
        join(cwd, 'a.css'),
        ['pad', 'pad', '.target { color: red; }', 'pad', 'pad'].join('\n'),
        'utf8',
      );
      await writeFile(
        join(cwd, 'long.js'),
        'x'.repeat(500) + 'NEEDLE_FAR' + 'y'.repeat(500) + '\n',
      );
      await writeFile(join(cwd, 'u.txt'), 'café 123\n', 'utf8');
      await writeFile(join(cwd, 'crlf.txt'), 'hello world\r\nfoo bar\r\n', 'utf8');
      const run = (args: Record<string, unknown>) => grepTool.run(args, { cwd, ignore: ignore() });
      for (const args of [
        { pattern: '\\.target' },
        { pattern: 'NEEDLE_FAR' },
        { pattern: '\\p{L}+', include: 'u.txt' },
        { pattern: 'world$' },
        { pattern: 'sidebar', include: '*.css' },
        { pattern: 'NEEDLE_FAR', include: '*.js,*.txt' },
        { pattern: 'foo(?=bar)', include: 'crlf.txt' },
      ]) {
        const js = await withEngine('js', () => run(args));
        const rg = await withEngine('rg', () => run(args));
        expect(rg.summary, JSON.stringify(args)).toBe(js.summary);
        expect(rg.payload, JSON.stringify(args)).toBe(js.payload);
      }
    },
  );

  it.skipIf(!rgInstalled)(
    'aligns \\w, \\d and \\b with the JS engine on non-ASCII lines',
    async () => {
      // Rust's regexes are Unicode-aware by default: `^\w+$` matches `café`, `^\d+$` matches
      // Arabic-Indic digits, and `\b` treats `é` as a word char. JS's shorthands are ASCII-only, so
      // the rg path passes --no-unicode for these patterns and both engines agree on every line.
      await writeFile(join(cwd, 'words.txt'), 'café\néfoo\nhello\n123\n١٢٣\n', 'utf8');
      const run = (args: Record<string, unknown>) => grepTool.run(args, { cwd, ignore: ignore() });
      const cases: Record<string, unknown>[] = [
        { pattern: '^\\w+$', include: 'words.txt' },
        { pattern: '^\\d+$', include: 'words.txt' },
        { pattern: '\\bfoo\\b', include: 'words.txt' },
      ];
      for (const args of cases) {
        const js = await withEngine('js', () => run(args));
        const rg = await withEngine('rg', () => run(args));
        expect(rg.summary, JSON.stringify(args)).toBe(js.summary);
        expect(rg.payload, JSON.stringify(args)).toBe(js.payload);
      }
      const word = await withEngine('rg', () => run({ pattern: '^\\w+$', include: 'words.txt' }));
      expect(word.payload).toBe(
        'words.txt:1- café\nwords.txt:2- éfoo\nwords.txt:3: hello\nwords.txt:4: 123\nwords.txt:5- ١٢٣',
      );
    },
  );

  const both = async (args: Record<string, unknown>) => {
    const run = () => grepTool.run(args, { cwd, ignore: ignore() });
    const js = await withEngine('js', run);
    const rg = await withEngine('rg', run);
    expect(rg.summary, JSON.stringify(args)).toBe(js.summary);
    expect(rg.payload, JSON.stringify(args)).toBe(js.payload);
    return rg;
  };

  it.skipIf(!rgInstalled)('matches the JS engine where the two dialects differ', async () => {
    const lines = [
      'aéb',
      'éfoo (',
      'foo',
      '[a]',
      'A',
      'ab,',
      'x&y',
      'fn() {',
      'a{,3}',
      'x-y',
      '<b>',
    ];
    await writeFile(join(cwd, 'u.txt'), lines.join('\n') + '\n', 'utf8');
    for (const pattern of [
      '^\\w.\\w$',
      '\\bfoo\\s*',
      '\\Bfoo',
      '\\b[^x]b',
      '[[a-z]]',
      '[a&&b]',
      '\\Ax|foo',
      '\\) {',
      'a{,3}',
      '[\\w-]y',
      '[\\<]b',
      '(?i)É|a',
      '^[^\\W\\d]+$',
    ])
      await both({ pattern });
  });

  it.skipIf(!rgInstalled)('keeps characters whole across output chunks', async () => {
    const line = '日本語テキスト'.repeat(400);
    const text = Array.from({ length: 90 }, (_, i) => `needle ${i} ${line}`).join('\n');
    await writeFile(join(cwd, 'ja.txt'), text, 'utf8');
    expect((await both({ pattern: 'needle' })).payload).not.toContain('\uFFFD');
  });

  it.skipIf(!rgInstalled)('skips a file with a NUL after its last match', async () => {
    await writeFile(join(cwd, 'late.dat'), 'needle\n' + 'filler\n'.repeat(20000) + '\0\n');
    await writeFile(join(cwd, 'z.txt'), 'needle\n');
    expect((await both({ pattern: 'needle' })).payload).toBe('z.txt:1: needle');
    await both({ pattern: 'needle', path: 'late.dat' });
  });

  it.skipIf(!rgInstalled)("ignores the user's rg config and .ignore files", async () => {
    await writeFile(join(cwd, 'a.ts'), 'needle\nNeedle\nneedle\n');
    await writeFile(join(cwd, 'b.ts'), 'needle\n');
    await writeFile(join(cwd, '.ignore'), 'b.ts\n');
    await writeFile(join(cwd, 'rc'), '--ignore-case\n--max-count=1\n');
    const prev = process.env.RIPGREP_CONFIG_PATH;
    process.env.RIPGREP_CONFIG_PATH = join(cwd, 'rc');
    try {
      expect((await both({ pattern: 'needle', include: '*.ts' })).summary).toContain('Found 3 ');
    } finally {
      if (prev === undefined) delete process.env.RIPGREP_CONFIG_PATH;
      else process.env.RIPGREP_CONFIG_PATH = prev;
    }
  });

  it.skipIf(!rgInstalled)(
    'answers a zero without running the pattern in this process',
    async () => {
      // Backtracking on this line takes JS minutes, on the thread that would have to notice ctrl-c.
      await writeFile(join(cwd, 'a.txt'), 'a'.repeat(34) + '!\n');
      await writeFile(join(cwd, 'big.txt'), 'x'.repeat(1_000_001));
      const rg = await withEngine('rg', () =>
        grepTool.run({ pattern: '^(a+)+$' }, { cwd, ignore: ignore() }),
      );
      expect(rg.summary).toBe('Found 0 matches for /^(a+)+$/ — skipped files over 1MB: big.txt');
    },
  );

  it.skipIf(!rgInstalled)('returns the same capped page every time', async () => {
    for (let i = 0; i < 150; i++) await writeFile(join(cwd, `f${i}.ts`), 'needle\n');
    const page = async () => {
      const r = await withEngine('rg', () =>
        grepTool.run({ pattern: 'needle' }, { cwd, ignore: ignore() }),
      );
      return r.payload!.split('\n(')[0];
    };
    const first = await page();
    for (let i = 0; i < 3; i++) expect(await page()).toBe(first);
  });

  it.skipIf(!rgInstalled)('logs which engine answered, and why when it was not rg', async () => {
    await writeFile(join(cwd, 'a.ts'), 'needle\n');
    const log = join(cwd, 'debug.log');
    const prev = { on: process.env.REIKA_DEBUG, file: process.env.REIKA_DEBUG_FILE };
    process.env.REIKA_DEBUG = '1';
    process.env.REIKA_DEBUG_FILE = log;
    try {
      const run = (args: Record<string, unknown>) => grepTool.run(args, { cwd, ignore: ignore() });
      await withEngine('rg', () => run({ pattern: 'needle' }));
      await withEngine('rg', () => run({ pattern: 'absent' }));
      await withEngine('rg', () => run({ pattern: '(e)\\1' }));
      await withEngine('rg', () => run({ pattern: 'needle', include: '!*.md' }));
      await withEngine('rg', () => run({ pattern: 'foo(?=bar)' }));
      await withEngine('js', () => run({ pattern: 'needle' }));
    } finally {
      if (prev.on === undefined) delete process.env.REIKA_DEBUG;
      else process.env.REIKA_DEBUG = prev.on;
      if (prev.file === undefined) delete process.env.REIKA_DEBUG_FILE;
      else process.env.REIKA_DEBUG_FILE = prev.file;
    }
    const engines = [...(await readFile(log, 'utf8')).matchAll(/grep (engine=.*?) matches=/g)];
    expect(engines.map(m => m[1])).toEqual([
      'engine=rg',
      'engine=rg',
      'engine=js reason=pattern',
      'engine=js reason=include',
      'engine=js reason=rg-failed',
      'engine=js reason=forced',
    ]);
  });

  it.skipIf(!rgInstalled)('matches the JS engine on the zero-result notes', async () => {
    await mkdir(join(cwd, '.github/workflows'), { recursive: true });
    await writeFile(join(cwd, '.github/workflows/ci.yml'), 'name: ci\n');
    await writeFile(join(cwd, 'a.ts'), '');
    const js = await withEngine('js', () =>
      grepTool.run({ pattern: 'nothing' }, { cwd, ignore: ignore() }),
    );
    const rg = await withEngine('rg', () =>
      grepTool.run({ pattern: 'nothing' }, { cwd, ignore: ignore() }),
    );
    expect(rg.summary).toBe(js.summary);
    expect(rg.payload).toBe(js.payload);
  });

  it.skipIf(!rgInstalled)('falls back to the JS engine for rg-unsupported dialect', async () => {
    await writeFile(join(cwd, 'a.txt'), 'foobar\nbaz\n', 'utf8');
    const rg = await withEngine('rg', () =>
      grepTool.run({ pattern: 'foo(?=bar)' }, { cwd, ignore: ignore() }),
    );
    expect(rg.summary).toBe('Found 1 matches for /foo(?=bar)/');
    expect(rg.payload).toBe('a.txt:1: foobar\na.txt:2- baz');
  });
});
