import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import type { Ignore } from 'ignore';
import { mapLimit } from '../limit.js';
import { SKIP_DIRS } from '../tools/_walk.js';
import { extractSymbols, LANGUAGE_BY_EXT } from './repomaplanguages.js';

// Go test files define only TestXxx/BenchmarkXxx, which pass the exported-name filter below
// and would crowd the map with names nothing references.
const SKIP_FILES = [/_test\.go$/];
const MAX_FILE_BYTES = 200_000;
export const DEFAULT_BUDGET = 3200;
// With a known window the budget scales with it. The share puts a 16k window at about the old
// fixed default and a 24k one near the 6000 .env.example ships; the cap is there because a map's
// use flattens out long before a 262k window's share does, while every request still carries it.
// Picked by proportion, not measured: nothing reports a map that was too small.
const REPO_MAP_WINDOW_SHARE = 0.05;
const REPO_MAP_MAX_BUDGET = 12_000;

export function repoMapBudgetFor(contextWindow?: number, pinned?: number): number {
  if (pinned != null) return pinned;
  if (!contextWindow) return DEFAULT_BUDGET;
  const scaled = Math.round((contextWindow * 4 * REPO_MAP_WINDOW_SHARE) / 100) * 100;
  return Math.min(REPO_MAP_MAX_BUDGET, Math.max(DEFAULT_BUDGET, scaled));
}

// A C header or Java class can carry hundreds of definitions; one such line would eat the whole
// budget and the map would name five files instead of thirty.
const MAX_SYMBOLS_PER_FILE = 24;

// The ranking only ever asks whether a file mentions a symbol it already knows, so identifiers are
// collected as FNV-1a hashes instead of strings. Matching the same `[A-Za-z_]\w*` the regex did, but
// allocating nothing: the match built 3.2M identifier strings off this repo's own 5MB of source and
// cost 57ms of a 136ms crawl, against 29ms for the hash. FNV-1a's 32 bits held all 16.9k distinct
// identifiers here without a collision — djb2 collided on 46 pairs (`it`/`k2`), which is why the
// mixer matters — and what is left is a name mistaken for a mentioner, nudging one file's score
// rather than losing a name from the map.
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

// 0 not a word char, 1 a letter or `_` (a word may start here), 2 a digit (continues a word, cannot
// start one — the rule `[A-Za-z_]\w*` has, where `1abc` matches `abc`).
const WORD_CLASS = new Uint8Array(128);
for (let c = 0; c < 128; c++) {
  const letter = (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95;
  const digit = c >= 48 && c <= 57;
  WORD_CLASS[c] = letter ? 1 : digit ? 2 : 0;
}

// Exported for unit tests: the symbol side of the hash the crawl computes for the mention side.
export function hashIdentifier(name: string): number {
  let hash = FNV_OFFSET;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), FNV_PRIME);
  return hash;
}

export function identifierHashes(text: string): Set<number> {
  const hashes = new Set<number>();
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i);
    if (c >= 128 || WORD_CLASS[c] !== 1) continue;
    let hash = FNV_OFFSET;
    do {
      hash = Math.imul(hash ^ c, FNV_PRIME);
      c = text.charCodeAt(++i);
    } while (i < text.length && c < 128 && WORD_CLASS[c] !== 0);
    hashes.add(hash);
  }
  return hashes;
}

type FileEntry = {
  path: string;
  symbols: string[];
  identifiers: Set<number>;
};

export async function buildRepoMap(
  cwd: string,
  ig: Ignore,
  budget: number = DEFAULT_BUDGET,
  limits: CrawlLimits = DEFAULT_CRAWL_LIMITS,
): Promise<string> {
  return packRepoMap(await rankRepoMap(cwd, ig, limits), budget);
}

// The crawl and the ranking don't depend on the budget, so the session ranks once and packs again
// when it learns the window (the probe lands concurrently with bootstrap) or a /model switch moves it.
export async function rankRepoMap(
  cwd: string,
  ig: Ignore,
  limits: CrawlLimits = DEFAULT_CRAWL_LIMITS,
): Promise<string[]> {
  const files: FileEntry[] = [];
  await walk(cwd, ig, files, limits);

  const symbolToFiles = new Map<number, Set<string>>();
  for (const f of files) {
    for (const s of f.symbols) {
      const key = hashIdentifier(s);
      let set = symbolToFiles.get(key);
      if (!set) {
        set = new Set();
        symbolToFiles.set(key, set);
      }
      set.add(f.path);
    }
  }

  // Rank by how many other files mention a file's symbols as whole words. Language-agnostic
  // where import parsing isn't: `pkg.Name`, `from m import name`, `use crate::name` and a bare
  // call all leave the identifier in the referencing file. Credit is df * log(N/df): a name
  // mentioned everywhere (`string`, `name`, `get`) carries no information about which file
  // matters, one mentioned nowhere else carries none either, and the peak is a name a good
  // share of the repo reaches for. Split across definers so a `new` in five files can't lift all
  // five above a file whose names are distinctive.
  const scores = new Map<string, number>();
  for (const f of files) {
    if (f.symbols.length > 0) scores.set(f.path, 0);
  }
  const mentioners = new Map<number, number>();
  for (const f of files) {
    for (const id of f.identifiers) {
      const definers = symbolToFiles.get(id);
      if (!definers || definers.has(f.path)) continue;
      mentioners.set(id, (mentioners.get(id) ?? 0) + 1);
    }
  }
  for (const [name, df] of mentioners) {
    const definers = symbolToFiles.get(name)!;
    const credit = (df * Math.log(files.length / df)) / definers.size;
    for (const def of definers) scores.set(def, (scores.get(def) ?? 0) + credit);
  }

  const ranked = files
    .filter(f => f.symbols.length > 0)
    .sort((a, b) => {
      const sa = scores.get(a.path) ?? 0;
      const sb = scores.get(b.path) ?? 0;
      if (sb !== sa) return sb - sa;
      return a.path.localeCompare(b.path);
    });

  return ranked.map(f => {
    const shown = f.symbols.slice(0, MAX_SYMBOLS_PER_FILE);
    const more = f.symbols.length - shown.length;
    return `${f.path}: ${shown.join(', ')}${more > 0 ? ` (+${more} more)` : ''}`;
  });
}

export function packRepoMap(ranked: string[], budget: number): string {
  const lines: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const line of ranked) {
    if (used + line.length + 1 > budget) {
      omitted++;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (omitted > 0) {
    lines.push(`(${omitted} more files omitted)`);
  }
  return lines.join('\n');
}

// Bounds on the crawl, not on the map: past these the ranking stops seeing files, which is
// the right way to degrade. A home directory holds ~49k source files and reading them all took
// 20s of startup (#362); a large single project (llama.cpp: 1.8k files, 350 dirs) sits well
// inside both caps. Breadth-first, sorted, so the budget goes to the shallow files a map should
// name first and the same tree yields the same map every run.
export type CrawlLimits = { dirs: number; files: number };
export const DEFAULT_CRAWL_LIMITS: CrawlLimits = { dirs: 4000, files: 3000 };
const READ_CONCURRENCY = 32;

async function walk(
  root: string,
  ig: Ignore,
  out: FileEntry[],
  limits: CrawlLimits,
): Promise<void> {
  const queue: string[] = [root];
  let dirs = 0;
  for (let i = 0; i < queue.length; i++) {
    const dir = queue[i];
    if (++dirs > limits.dirs) return;
    const items = await readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!items) continue;
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const candidates: Array<{ full: string; relPath: string; ext: string; name: string }> = [];
    for (const entry of items) {
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
        const subRel = relative(root, join(dir, entry.name));
        if (subRel.length > 0 && ig.ignores(subRel + '/')) continue;
        queue.push(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name);
      if (!LANGUAGE_BY_EXT.has(ext)) continue;
      if (SKIP_FILES.some(re => re.test(entry.name))) continue;
      const full = join(dir, entry.name);
      const relPath = relative(root, full);
      if (ig.ignores(relPath)) continue;
      if (out.length + candidates.length >= limits.files) break;
      candidates.push({ full, relPath, ext, name: entry.name });
    }
    const capped = out.length + candidates.length >= limits.files;
    // A directory's files are read a bounded number at a time rather than one by one (the walk was
    // latency-bound), with results in listing order so `out` is stable; the bound caps how many
    // 200KB buffers are live at once in a flat directory of thousands of files.
    const read = await mapLimit(candidates, READ_CONCURRENCY, async c => {
      const st = await stat(c.full).catch(() => null);
      if (!st || st.size > MAX_FILE_BYTES) return null;
      const text = await readFile(c.full, 'utf8').catch(() => null);
      if (text === null) return null;
      return {
        path: c.relPath,
        // The file name goes in because a component (`UserCard.vue`) is named by its file, not by
        // anything inside it.
        symbols: extractSymbols(text, c.ext, c.name),
        // From the whole file, markup included: a component used in a `<template>` or a svelte
        // route's markup is a mention like any other.
        identifiers: identifierHashes(text),
      };
    });
    for (const entry of read) if (entry) out.push(entry);
    if (capped) return;
  }
}
