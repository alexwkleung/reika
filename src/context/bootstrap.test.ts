import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InstructionsFile } from '../types.js';
import {
  bootstrap,
  fitInstructions,
  instructionsBudgetFor,
  loadInstructions,
  outlineInstructions,
} from './bootstrap.js';

describe('outlineInstructions', () => {
  it('collapses the file to its headings plus a read pointer', () => {
    const content = [
      '# Project',
      'Long intro prose that should not survive.',
      '## Build',
      'npm run build',
      '### Caveats',
      'more prose',
      '#### Too deep to keep',
    ].join('\n');
    const out = outlineInstructions(content, 'AGENTS.md');
    expect(out).toContain('# Project');
    expect(out).toContain('## Build');
    expect(out).toContain('### Caveats');
    expect(out).not.toContain('#### Too deep to keep');
    expect(out).not.toContain('Long intro prose');
    expect(out).toContain(`too large to include in full (${content.length} chars)`);
    expect(out).toContain('Read the relevant section of AGENTS.md');
  });

  it('ignores heading-looking lines inside code fences', () => {
    const content = ['# Real', '```bash', '# just a comment', '```', '## Also real'].join('\n');
    const out = outlineInstructions(content, 'AGENTS.md');
    expect(out).toContain('# Real');
    expect(out).toContain('## Also real');
    expect(out).not.toContain('# just a comment');
  });

  it('falls back to the head of the file when there are no headings', () => {
    const content = 'plain prose with no headings\n'.repeat(600);
    const out = outlineInstructions(content, 'CLAUDE.md');
    expect(out).toContain('Beginning of file:');
    expect(out).toContain('plain prose with no headings');
    expect(out.length).toBeLessThan(content.length);
    expect(out).toContain('Read the relevant section of CLAUDE.md');
  });
});

// #29: a global ~/.config/reika/AGENTS.md merges with the project's rather than one
// displacing the other. The global dir is injected so the tests never touch the real home.
describe('loadInstructions', () => {
  let cwd: string;
  let globalDir: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'reika-instr-cwd-'));
    globalDir = mkdtempSync(join(tmpdir(), 'reika-instr-global-'));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  it('passes a lone project file through verbatim', async () => {
    writeFileSync(join(cwd, 'AGENTS.md'), '# Project\nUse tabs.\n');
    expect(await loadInstructions(cwd, globalDir)).toBe('# Project\nUse tabs.\n');
  });

  it('passes a lone global file through verbatim', async () => {
    writeFileSync(join(globalDir, 'AGENTS.md'), '# Me\nTerse replies.\n');
    expect(await loadInstructions(cwd, globalDir)).toBe('# Me\nTerse replies.\n');
  });

  it('returns an empty string when neither exists', async () => {
    expect(await loadInstructions(cwd, globalDir)).toBe('');
  });

  it('merges both, global first, with the precedence rule stated', async () => {
    writeFileSync(join(globalDir, 'AGENTS.md'), 'GLOBAL-BODY');
    writeFileSync(join(cwd, 'AGENTS.md'), 'PROJECT-BODY');
    const out = await loadInstructions(cwd, globalDir);
    expect(out).toContain('Global (personal) instructions ---\nGLOBAL-BODY');
    expect(out).toContain('Project instructions ---\nPROJECT-BODY');
    expect(out.indexOf('GLOBAL-BODY')).toBeLessThan(out.indexOf('PROJECT-BODY'));
    expect(out).toContain('the project file wins');
  });

  it('accepts CLAUDE.md as the fallback name in either location', async () => {
    writeFileSync(join(globalDir, 'CLAUDE.md'), 'GLOBAL-CLAUDE');
    writeFileSync(join(cwd, 'CLAUDE.md'), 'PROJECT-CLAUDE');
    const out = await loadInstructions(cwd, globalDir);
    expect(out).toContain('GLOBAL-CLAUDE');
    expect(out).toContain('PROJECT-CLAUDE');
  });

  it('accepts AGENT.md, ranked after AGENTS.md and before CLAUDE.md', async () => {
    writeFileSync(join(cwd, 'AGENT.md'), 'SINGULAR');
    writeFileSync(join(cwd, 'CLAUDE.md'), 'CLAUDE');
    expect(await loadInstructions(cwd, globalDir)).toBe('SINGULAR');
    writeFileSync(join(cwd, 'AGENTS.md'), 'PLURAL');
    expect(await loadInstructions(cwd, globalDir)).toBe('PLURAL');
  });

  it('applies the size budget per file and points the global outline at its ~ path', async () => {
    const big = '# Prefs\n' + 'x'.repeat(13 * 1024) + '\n## More\n';
    writeFileSync(join(globalDir, 'AGENTS.md'), big);
    writeFileSync(join(cwd, 'AGENTS.md'), 'PROJECT-BODY');
    const out = await loadInstructions(cwd, globalDir);
    expect(out).toContain('~/.config/reika/AGENTS.md is too large to include in full');
    expect(out).toContain('Read the relevant section of ~/.config/reika/AGENTS.md');
    expect(out).not.toContain('x'.repeat(100));
    // The small project file is untouched by the global file's size.
    expect(out).toContain('Project instructions ---\nPROJECT-BODY');
  });
});

// #1418: the instructions budget scales with the window the way the repo map's does — 5% of the
// window at four chars per token, never under the old fixed 12KB and never over 40KB.
describe('instructionsBudgetFor', () => {
  it('keeps the 12KB floor for an unknown window and a small one', () => {
    expect(instructionsBudgetFor(undefined)).toBe(12 * 1024);
    expect(instructionsBudgetFor(8000)).toBe(12 * 1024);
    expect(instructionsBudgetFor(32000)).toBe(12 * 1024);
  });

  it('scales with a window in between', () => {
    expect(instructionsBudgetFor(128000)).toBe(25 * 1024);
  });

  it('caps at 40KB on a large window', () => {
    expect(instructionsBudgetFor(200000)).toBe(40000);
    expect(instructionsBudgetFor(204800)).toBe(40 * 1024);
    expect(instructionsBudgetFor(262000)).toBe(40 * 1024);
  });
});

describe('fitInstructions by window (#1418)', () => {
  const file = (content: string, name = 'AGENTS.md', global = false): InstructionsFile => ({
    name,
    content,
    global,
  });
  const repeat = (c: string, kb: number): string => c.repeat(kb * 1024);

  it('outlines a file between 12KB and 40KB on a 32k window and sends it whole on a 200k one', () => {
    const big = file(`# Rules\n${repeat('x', 20)}`);
    const small = fitInstructions([big], instructionsBudgetFor(32000));
    expect(small).toContain('AGENTS.md is too large to include in full');
    expect(small).toContain('# Rules');
    expect(small).not.toContain('x'.repeat(100));
    expect(fitInstructions([big], instructionsBudgetFor(200000))).toBe(big.content);
  });

  it('gives each of two files its own 12KB at the floor', () => {
    const g = repeat('g', 20);
    const p = repeat('p', 20);
    const out = fitInstructions(
      [file(g, '~/.config/reika/AGENTS.md', true), file(p)],
      instructionsBudgetFor(undefined),
    );
    expect(out).toContain('~/.config/reika/AGENTS.md is too large');
    expect(out).toContain('AGENTS.md is too large');
    // Each outline falls back to its own 12KB, not a split of one shared 12KB.
    expect(out).toContain(g.slice(0, 12 * 1024));
    expect(out).not.toContain(g.slice(0, 12 * 1024 + 1));
    expect(out).toContain(p.slice(0, 12 * 1024));
    expect(out).not.toContain(p.slice(0, 12 * 1024 + 1));
  });

  it('shares a larger window budget across two files so a small file costs the large one nothing', () => {
    const small = file('prefs', '~/.config/reika/AGENTS.md', true);
    const big = file(repeat('p', 30));
    const out = fitInstructions([small, big], instructionsBudgetFor(200000));
    // Both fit whole in a 40KB total: the 30KB file is not outlined by an even 20/20 split.
    expect(out).toContain('prefs');
    expect(out).toContain(big.content);
    expect(out).not.toContain('too large to include in full');
  });
});

// The bundle-size line (#194) is emitted from bootstrap rather than from App's startup effect
// so that a /cd re-index — which goes through bootstrap too — reports its new bundle as well.
describe('bootstrap bundle-size reporting', () => {
  let dir: string;
  let logDir: string;
  let log: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reika-bundlesize-'));
    // The log lives outside the indexed dir: a file inside it would land in projectSummary
    // and change the bundle between the two runs.
    logDir = mkdtempSync(join(tmpdir(), 'reika-bundlelog-'));
    log = join(logDir, 'debug.log');
    process.env.REIKA_DEBUG = '1';
    process.env.REIKA_DEBUG_FILE = log;
  });

  afterEach(() => {
    delete process.env.REIKA_DEBUG;
    delete process.env.REIKA_DEBUG_FILE;
    rmSync(dir, { recursive: true, force: true });
    rmSync(logDir, { recursive: true, force: true });
  });

  it('reports the bundle every time it is built', async () => {
    writeFileSync(join(dir, 'AGENTS.md'), '# Guide\nBe concise.\n');
    const bundle = await bootstrap(dir);
    await bootstrap(dir);

    // Since 188bb03 each session also writes a `flags` line beside the bundle line, so select the
    // bundle lines rather than counting everything in the log — the claim is "one per build", not
    // "the log has N lines", and the next debug line added shouldn't break this test again.
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    const bundleLines = lines.filter(l => l.includes('bundle hash='));
    expect(bundleLines).toHaveLength(2);
    for (const line of bundleLines) {
      expect(line).toContain(`bundle hash=${bundle.hash}`);
      expect(line).toContain(`instructions=${bundle.instructions.length}c`);
    }
  });

  it('writes nothing when REIKA_DEBUG is unset', async () => {
    delete process.env.REIKA_DEBUG;
    await bootstrap(dir);
    expect(() => readFileSync(log, 'utf8')).toThrow();
  });
});
