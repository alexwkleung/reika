import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { ContextBundle, InstructionsFile } from '../types.js';
import { debugLog, formatExperimentFlags } from '../debug.js';
import { formatBundleSize } from './bundlesize.js';
import { DEFAULT_BUDGET, packRepoMap, rankRepoMap } from './repomap.js';
import { buildFileIndex } from './files.js';
import { loadGitignore } from './gitignore.js';
import { loadSkills } from '../skills/skills.js';

export async function bootstrap(
  cwd: string,
  repoMapBudget: number = DEFAULT_BUDGET,
): Promise<ContextBundle> {
  const ig = await loadGitignore(cwd);
  const [projectSummary, instructionsFiles, repoMapRanked, fileIndex, skills] = await Promise.all([
    summarizeProject(cwd),
    loadInstructionFiles(cwd),
    rankRepoMap(cwd, ig),
    buildFileIndex(cwd, ig),
    loadSkills(cwd),
  ]);
  const repoMap = packRepoMap(repoMapRanked, repoMapBudget);
  // No window yet: the session refits the instructions (and the map) as soon as it knows one.
  const instructionsBudget = instructionsBudgetFor();
  const instructions = fitInstructions(instructionsFiles, instructionsBudget);

  const bundle: ContextBundle = {
    projectSummary,
    repoMap,
    repoMapRanked,
    repoMapBudget,
    instructions,
    instructionsFiles,
    instructionsBudget,
    cwd,
    hash: bundleHash(projectSummary, instructions, repoMap),
    fileIndex,
    ignore: ig,
    skills,
  };
  // Logged here rather than at the call site so a /cd re-index reports its new bundle too.
  debugLog(formatExperimentFlags());
  debugLog(formatBundleSize(bundle));
  return bundle;
}

// Same bundle, map packed to a new budget. Returns the bundle itself when nothing would change, so
// a caller comparing identity rewrites the system prompt (and loses the prefix cache) only on a
// real move. A hand-built bundle with no ranked lines has nothing to repack.
export function refitRepoMap(bundle: ContextBundle, budget: number): ContextBundle {
  if (!bundle.repoMapRanked || bundle.repoMapBudget === budget) return bundle;
  const repoMap = packRepoMap(bundle.repoMapRanked, budget);
  const next = { ...bundle, repoMapBudget: budget };
  if (repoMap === bundle.repoMap) return next;
  next.repoMap = repoMap;
  next.hash = bundleHash(bundle.projectSummary, bundle.instructions, repoMap);
  debugLog(formatBundleSize(next));
  return next;
}

// Same bundle, instructions fitted to a new budget. As with the map, the bundle itself comes back
// when the budget is unchanged, and the same `instructions` string when the new budget would not
// alter it, so the prefix cache is lost only on a real change. A hand-built bundle with no raw
// files has nothing to refit.
export function refitInstructions(bundle: ContextBundle, budget: number): ContextBundle {
  if (!bundle.instructionsFiles || bundle.instructionsBudget === budget) return bundle;
  const instructions = fitInstructions(bundle.instructionsFiles, budget);
  const next = { ...bundle, instructionsBudget: budget };
  if (instructions === bundle.instructions) return next;
  next.instructions = instructions;
  next.hash = bundleHash(bundle.projectSummary, instructions, bundle.repoMap);
  debugLog(formatBundleSize(next));
  return next;
}

function bundleHash(projectSummary: string, instructions: string, repoMap: string): string {
  return createHash('sha256')
    .update(`${projectSummary}\n${instructions}\n${repoMap}`)
    .digest('hex')
    .slice(0, 16);
}

async function summarizeProject(cwd: string): Promise<string> {
  const entries = await readdir(cwd, { withFileTypes: true });
  const visible = entries
    .filter(e => !e.name.startsWith('.') && e.name !== 'node_modules')
    .slice(0, 40)
    .map(e => (e.isDirectory() ? `${e.name}/` : e.name));
  return `Top-level entries: ${visible.join(', ')}`;
}

// The instructions budget scales with the window the way the repo map's does: 5% of the window at
// four characters per token, never under the old fixed 12KB (~3k tokens, right on a small window)
// and never over 40KB (~10k tokens), since these tokens ride on every request and more rules do not
// mean they are followed better. No known window keeps the floor, byte-identical to the fixed limit.
const INSTRUCTIONS_MIN_BUDGET = 12 * 1024;
const INSTRUCTIONS_MAX_BUDGET = 40 * 1024;
const INSTRUCTIONS_WINDOW_SHARE = 0.05;

export function instructionsBudgetFor(contextWindow?: number): number {
  if (!contextWindow) return INSTRUCTIONS_MIN_BUDGET;
  const scaled = Math.round((contextWindow * 4 * INSTRUCTIONS_WINDOW_SHARE) / 100) * 100;
  return Math.min(INSTRUCTIONS_MAX_BUDGET, Math.max(INSTRUCTIONS_MIN_BUDGET, scaled));
}

// First match wins. AGENT.md is an older spelling of the same tool-neutral convention; CLAUDE.md
// goes last because it is often written for Claude Code's own commands and tools.
const INSTRUCTIONS_NAMES = ['AGENTS.md', 'AGENT.md', 'CLAUDE.md'];
const GLOBAL_INSTRUCTIONS_DIR = join(homedir(), '.config', 'reika');

// Global (~/.config/reika/AGENTS.md) carries the user's personal preferences; the project file
// carries the repo's. Both go in when both exist, global first so the project's more specific
// guidance sits closer to the conversation and wins where they disagree.
export async function loadInstructionFiles(
  cwd: string,
  globalDir: string = GLOBAL_INSTRUCTIONS_DIR,
): Promise<InstructionsFile[]> {
  const [global, project] = await Promise.all([
    readInstructionsFile(globalDir, '~/.config/reika', true),
    readInstructionsFile(cwd, '', false),
  ]);
  const files: InstructionsFile[] = [];
  if (global) files.push(global);
  if (project) files.push(project);
  return files;
}

// A lone project file is passed through byte-for-byte, as before, unless it is over the floor.
export async function loadInstructions(
  cwd: string,
  globalDir: string = GLOBAL_INSTRUCTIONS_DIR,
): Promise<string> {
  return fitInstructions(await loadInstructionFiles(cwd, globalDir), INSTRUCTIONS_MIN_BUDGET);
}

// `label` is how the file is named to the model — a `~` path for the global file so the
// outline's read pointer resolves to the right AGENTS.md rather than the project's.
async function readInstructionsFile(
  dir: string,
  label: string,
  global: boolean,
): Promise<InstructionsFile | undefined> {
  for (const name of INSTRUCTIONS_NAMES) {
    try {
      const content = await readFile(join(dir, name), 'utf8');
      // The first file that exists wins even when empty: an empty AGENTS.md is no instructions,
      // not a cue to fall through to the next spelling.
      if (!content) return undefined;
      return { name: label ? `${label}/${name}` : name, content, global };
    } catch {}
  }
  return undefined;
}

// Renders the loaded files under one shared budget. Each file is guaranteed the 12KB floor, so
// nothing that fit whole before this scales gets outlined; what is left of a larger window's
// budget is split across the files still over the floor, so one small file does not take room a
// large one needs.
export function fitInstructions(
  files: InstructionsFile[],
  budget: number = INSTRUCTIONS_MIN_BUDGET,
): string {
  const budgets = fileBudgets(
    files.map(f => f.content.length),
    budget,
  );
  const fitted = files.map((f, i) =>
    f.content.length > budgets[i] ? outlineInstructions(f.content, f.name, budgets[i]) : f.content,
  );
  const global = files.findIndex(f => f.global);
  const project = files.findIndex(f => !f.global);
  if (global < 0) return project < 0 ? '' : fitted[project];
  if (project < 0) return fitted[global];
  return [
    'Two instructions files apply. Where they disagree, the project file wins.',
    `--- Global (personal) instructions ---\n${fitted[global]}`,
    `--- Project instructions ---\n${fitted[project]}`,
  ].join('\n\n');
}

// One budget split across the files: every file starts at the floor (or its own length when
// shorter), then what remains of the total is shared evenly among the files still over their
// floor, capped at each file's length. At the 12KB floor this gives every file the old fixed
// limit, whatever the other file's size.
function fileBudgets(lengths: number[], total: number): number[] {
  const budgets = lengths.map(len => Math.min(len, INSTRUCTIONS_MIN_BUDGET));
  let left = total - budgets.reduce((a, b) => a + b, 0);
  while (left > 0) {
    const over = lengths.flatMap((len, i) => (len > budgets[i] ? [i] : []));
    if (!over.length) break;
    const share = Math.floor(left / over.length);
    if (share === 0) break;
    for (const i of over) {
      const give = Math.min(share, lengths[i] - budgets[i]);
      budgets[i] += give;
      left -= give;
    }
  }
  return budgets;
}

export function outlineInstructions(
  content: string,
  name: string,
  budget: number = INSTRUCTIONS_MIN_BUDGET,
): string {
  const headings: string[] = [];
  let inFence = false;
  for (const line of content.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    else if (!inFence && /^#{1,3} /.test(line)) headings.push(line);
  }
  const body = headings.length ? headings.join('\n') : content.slice(0, budget);
  return [
    `${name} is too large to include in full (${content.length} chars). ${headings.length ? 'Section outline:' : 'Beginning of file:'}`,
    body,
    `Read the relevant section of ${name} when its guidance matters for the task.`,
  ].join('\n');
}
