// Glob tool — find files by path pattern (no content reading).
import nativeFs from 'node:fs';
import { fdir, type FSLike } from 'fdir';
import picomatch from 'picomatch';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Ignore } from 'ignore';
import { resolveUserPath } from './_paths.js';
import { isFilteredTarget, shownDir, SKIP_DIRS, unreadableDirsText } from './_walk.js';
import { buildCappedFooter, buildSpillFooter, spillEnabled, spillResult } from './_spill.js';
import { recordCapped } from './_spillstats.js';
import type { Tool } from '../types.js';

const MAX_MATCHES = 200;
const SKIPPED_DIRS_LISTED = 3;

type ReaddirDone = (error: NodeJS.ErrnoException | null, entries: nativeFs.Dirent[]) => void;
type Attempt = { base: string; pattern: string; nocase: boolean; note: string };
type Crawl = { files: string[]; skippedDirs: Set<string>; unreadableDirs: Set<string> };

export const globTool: Tool = {
  name: 'glob',
  description:
    'Find files matching a glob pattern (e.g. "**/*.ts", "src/agent/**", "**/*.test.*"). Returns paths only — no file contents. Pair with read or grep when you need the actual content. Respects .gitignore.',
  parameters: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: 'Glob pattern. Supports ** (any depth) and * (any filename chars).',
      },
      path: {
        type: 'string',
        description: 'Base directory to glob from, relative to cwd. Default cwd.',
      },
    },
    required: ['pattern'],
  },
  async run(args, ctx) {
    const pattern = String(args.pattern ?? '').trim();
    if (!pattern) return { summary: 'Glob failed: empty pattern' };
    const startPath = String(args.path ?? '.');
    const start = resolveUserPath(ctx.cwd, startPath);
    try {
      picomatch(pattern);
    } catch (e) {
      return { summary: `Glob failed: invalid pattern (${(e as Error).message})` };
    }

    // A zero is the costly answer: a small model reads it as "no such files" and moves on. So a
    // pattern written the way other tools read it is retried their way, and the summary says which
    // reading found the files.
    const attempts = globAttempts(pattern, start, args.path !== undefined, ctx.cwd);
    let files: string[] = [];
    let note = '';
    const skippedDirs = new Set<string>();
    const unreadableDirs = new Set<string>();
    for (const attempt of attempts) {
      const crawl = await crawlGlob(attempt, ctx.cwd, ctx.ignore);
      for (const d of crawl.skippedDirs) skippedDirs.add(d);
      for (const d of crawl.unreadableDirs) unreadableDirs.add(d);
      if (crawl.files.length > 0) {
        files = crawl.files;
        note = attempt.note;
        break;
      }
    }
    files.sort();
    const unreadable =
      unreadableDirs.size > 0 ? ` — ${unreadableDirsText([...unreadableDirs].sort())}` : '';
    if (files.length === 0) {
      return {
        summary: `Found 0 file(s) matching ${pattern}${skippedDirsNote(skippedDirs)}${unreadable}`,
        payload: '(no matches)',
      };
    }
    const truncated = files.length > MAX_MATCHES;
    // Off, or nothing held back: byte-identical to the pre-spill behavior so the flag is a clean A/B.
    if (!spillEnabled() || !truncated) {
      return {
        summary: `Found ${files.length}${truncated ? '+' : ''} file(s) matching ${pattern}${note}${unreadable}`,
        payload: files.slice(0, MAX_MATCHES).join('\n'),
      };
    }
    // The crawl already holds every match, so saving the rest costs one write and no extra walking.
    // Without it the omitted paths are unrecoverable, which is also what makes the sampled page
    // below safe: the complete sorted list survives here regardless of what the page shows.
    const ref = await spillResult('glob', files.join('\n'));
    const { page, entries, unreached } = sampleAcrossEntries(files, MAX_MATCHES);
    recordCapped({ tool: 'glob', total: files.length, shown: page.length, spilled: !!ref });
    const sampled = samplingNote(entries, unreached);
    const footer = ref
      ? buildSpillFooter({
          shown: page.length,
          total: String(files.length),
          unit: 'paths',
          ref,
          note: sampled,
        })
      : buildCappedFooter({
          shown: page.length,
          total: String(files.length),
          unit: 'paths',
          note: sampled,
        });
    return {
      summary: `Found ${files.length} file(s) matching ${pattern}${note} — showing ${page.length}${unreadable}`,
      payload: page.join('\n') + footer,
    };
  },
};

// The readings tried in order, first non-empty wins. A literal leading directory moves into the
// crawl base (`.github/**/*.yml` crawls `.github`), which is the explicit-target rule `path`
// already has: naming a dot dir, a build dir or an ignored dir is a request to look inside it.
// Exported for tests.
export function globAttempts(
  pattern: string,
  start: string,
  pathGiven: boolean,
  cwd: string,
): Attempt[] {
  const structural: Attempt[] = [{ ...rebase(start, pattern), nocase: false, note: '' }];
  // `path: "src"` with `src/**/*.ts`: the pattern was written from cwd. Only taken when that
  // reading stays inside `path`, so a retry never widens the search the model scoped.
  if (pathGiven) {
    const fromCwd = rebase(cwd, pattern);
    if (fromCwd.base !== structural[0].base && isWithin(start, fromCwd.base)) {
      structural.push({ ...fromCwd, nocase: false, note: ' (pattern read relative to cwd)' });
    }
  }
  // fd and rg read `*.ts` as any depth; picomatch reads it as the base directory only.
  if (!pattern.includes('/')) {
    structural.push({
      base: start,
      pattern: `**/${pattern}`,
      nocase: false,
      note: ` (no match at the top level; matched as **/${pattern})`,
    });
  }
  const nocase = structural.map(a => ({
    ...a,
    nocase: true,
    note: `${a.note} (no exact-case match; matched ignoring case)`,
  }));
  return [...structural, ...nocase];
}

function rebase(start: string, pattern: string): { base: string; pattern: string } {
  const scan = picomatch.scan(pattern);
  if (!scan.isGlob || !scan.base || scan.negated) return { base: start, pattern };
  return { base: resolveUserPath(start, scan.base), pattern: scan.glob };
}

function isWithin(outer: string, inner: string): boolean {
  const rel = relative(outer, inner);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function crawlGlob(
  attempt: Attempt,
  cwd: string,
  ignore: Ignore | undefined,
): Promise<Crawl> {
  const skippedDirs = new Set<string>();
  const unreadableDirs = new Set<string>();
  // Same explicit-target rule as `list`: a glob based inside an ignored path (build output, a
  // sibling repo) should match there instead of returning nothing. See _walk.ts.
  const ig = isFilteredTarget(cwd, attempt.base, ignore) ? undefined : ignore;
  let isMatch: (path: string) => boolean;
  try {
    isMatch = picomatch(attempt.pattern, { dot: false, nocase: attempt.nocase });
  } catch {
    return { files: [], skippedDirs, unreadableDirs };
  }
  // fdir either swallows a readdir error or fails the whole crawl on it, so note it on the way past.
  // A missing base is not "unreadable": several readings are tried and some name no real directory.
  const readdir = ((path: string, options: { withFileTypes: true }, done: ReaddirDone) =>
    nativeFs.readdir(path, options, (error, entries) => {
      if (error && error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        unreadableDirs.add(shownDir(cwd, resolve(path)));
      }
      done(error, entries);
    })) as FSLike['readdir'];
  const crawler = new fdir({ fs: { ...nativeFs, readdir } })
    .withRelativePaths()
    .exclude((dirName, dirPath) => {
      if (dirName.startsWith('.') || SKIP_DIRS.has(dirName)) {
        skippedDirs.add(dirName);
        return true;
      }
      // ignore() is asked with cwd-relative paths: a rule like `src/gen.ts` means nothing
      // relative to a `path` the model scoped the glob to.
      const rel = relative(cwd, dirPath);
      return ig != null && rel.length > 0 && ig.ignores(rel + '/');
    })
    .filter(relPath => {
      if (!isMatch(relPath)) return false;
      return !ig?.ignores(relative(cwd, join(attempt.base, relPath)));
    })
    .crawl(attempt.base);
  const found = ((await crawler.withPromise().catch(() => [])) as string[]).map(p =>
    displayPath(cwd, join(attempt.base, p)),
  );
  return { files: found, skippedDirs, unreadableDirs };
}

// Paths come back cwd-relative, as grep's do, so the next `read` takes them as they are. A path
// outside cwd stays absolute rather than becoming a run of `../`.
function displayPath(cwd: string, abs: string): string {
  const rel = relative(cwd, abs);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return abs;
  return sep === '/' ? rel : rel.split(sep).join('/');
}

// `.git` is left out: naming it would only invite a search of git's object store.
export function skippedDirsNote(dirs: Set<string>): string {
  const named = [...dirs].filter(d => d !== '.git').sort();
  if (named.length === 0) return '';
  const names = named.slice(0, SKIPPED_DIRS_LISTED).join(', ');
  const more = named.length > SKIPPED_DIRS_LISTED ? ', …' : '';
  return ` — not searched: ${names}${more} (dot and build dirs are skipped unless named; set \`path\` to one to look inside)`;
}

// An over-cap page is otherwise the *lexicographic* head, which is one alphabetical region of the
// tree rather than a view of it: measured on a 2300-file monorepo, `**/*.ts` matched 560 files
// whose 200-path head covered 3 of 5 top-level packages, so two were absent with nothing saying a
// region was missing rather than a tail. Slots are dealt round-robin so every entry is represented
// before any gets a second path, but the page is emitted GROUPED — allocation is round-robin,
// output is not interleaved. A page that alternates between packages line by line is harder for a
// small model to read structure from than contiguous runs, and grouping costs nothing to keep.
export function sampleAcrossEntries(
  sorted: string[],
  limit: number,
): { page: string[]; entries: number; unreached: number } {
  // `sorted` is lexicographic, so first-seen order is already sorted group order.
  const groups = new Map<string, string[]>();
  for (const p of sorted) {
    // A file sitting directly at the search root is its own entry, so root-level files each get a
    // slot rather than competing as one group.
    const slash = p.indexOf('/');
    const key = slash === -1 ? p : p.slice(0, slash + 1);
    const g = groups.get(key);
    if (g) g.push(p);
    else groups.set(key, [p]);
  }
  const taken = new Map<string, number>();
  let total = 0;
  let dealt = true;
  while (total < limit && dealt) {
    dealt = false;
    for (const [key, paths] of groups) {
      if (total >= limit) break;
      const n = taken.get(key) ?? 0;
      if (n >= paths.length) continue;
      taken.set(key, n + 1);
      total++;
      dealt = true;
    }
  }
  const page: string[] = [];
  for (const [key, paths] of groups) page.push(...paths.slice(0, taken.get(key) ?? 0));
  return { page, entries: groups.size, unreached: groups.size - taken.size };
}

// Says the page is a sample rather than the head, since a model cannot tell the two apart by
// looking, and points at `path` for depth — sampling trades depth in one entry for breadth, and
// re-running scoped is how the model buys it back.
function samplingNote(entries: number, unreached: number): string {
  if (unreached > 0) {
    return (
      `Sampled across ${entries - unreached} of ${entries} top-level entries (more entries than ` +
      `room); set \`path\` to one to see it properly.`
    );
  }
  return (
    `Sampled evenly across all ${entries} top-level entries, not the sorted head — ` +
    `set \`path\` to one for more depth in it.`
  );
}
