import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUNDLED_DIR,
  hasGitHubRemote,
  listSupportingFiles,
  loadSkills,
  onPath,
  parseFrontmatter,
  parseRequires,
  parseTriggers,
  rewriteSkillPaths,
  skillDirAnchor,
} from './skills.js';
import { runningSandboxed } from '../tools/_sandbox.js';

describe('parseFrontmatter', () => {
  it('returns empty meta + full body when there is no frontmatter', () => {
    const { meta, body } = parseFrontmatter('just plain text\nhere');
    expect(meta).toEqual({});
    expect(body).toBe('just plain text\nhere');
  });

  it('parses simple key: value frontmatter', () => {
    const text = '---\ndescription: review the branch\n---\nbody text\nhere';
    const { meta, body } = parseFrontmatter(text);
    expect(meta).toEqual({ description: 'review the branch' });
    expect(body).toBe('body text\nhere');
  });

  it('strips surrounding quotes from values', () => {
    const text = '---\ndescription: "quoted value"\n---\nbody';
    const { meta } = parseFrontmatter(text);
    expect(meta.description).toBe('quoted value');
  });

  it('handles multiple keys', () => {
    const text = '---\ndescription: x\ntag: review\n---\nbody';
    const { meta } = parseFrontmatter(text);
    expect(meta).toEqual({ description: 'x', tag: 'review' });
  });

  it('skips comment lines starting with #', () => {
    const text = '---\n# a comment\ndescription: x\n---\nbody';
    const { meta } = parseFrontmatter(text);
    expect(meta).toEqual({ description: 'x' });
  });

  it('returns full body when frontmatter is unterminated', () => {
    const text = '---\ndescription: x\nbody never closes';
    const { meta, body } = parseFrontmatter(text);
    expect(meta).toEqual({});
    expect(body).toBe(text);
  });

  it('folds a block list into the comma-joined form', () => {
    const text = '---\ntriggers:\n  - verify\n  - "smoke test"\ndescription: x\n---\nbody';
    const { meta } = parseFrontmatter(text);
    expect(meta).toEqual({ triggers: 'verify, smoke test', description: 'x' });
  });

  it('does not treat a dash line as a list item when the key had a value', () => {
    const text = '---\ndescription: x\n- stray\n---\nbody';
    const { meta } = parseFrontmatter(text);
    expect(meta).toEqual({ description: 'x' });
  });
});

describe('parseTriggers', () => {
  it('returns [] for a missing value', () => {
    expect(parseTriggers(undefined)).toEqual([]);
    expect(parseTriggers('')).toEqual([]);
  });

  it('splits, trims, lowercases and dedupes', () => {
    expect(parseTriggers('Verify, smoke test ,verify')).toEqual(['verify', 'smoke test']);
  });

  it('strips YAML inline-list brackets', () => {
    expect(parseTriggers('[verify, deploy]')).toEqual(['verify', 'deploy']);
  });

  it('drops phrases too short to carry routing signal', () => {
    expect(parseTriggers('go, ci, deploy')).toEqual(['deploy']);
  });
});

describe('loadSkills', () => {
  let cwd: string;
  let home: string;
  let originalEnv: string | undefined;
  let originalHome: string | undefined;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'reika-skills-'));
    originalEnv = process.env.REIKA_SKILLS_DIR;
    originalHome = process.env.HOME;
    // Point global skills dir at a separate empty temp dir to isolate from user's actual config.
    process.env.REIKA_SKILLS_DIR = await mkdtemp(join(tmpdir(), 'reika-global-skills-'));
    // And HOME, which `~/.agents/skills` is read under.
    home = await mkdtemp(join(tmpdir(), 'reika-home-'));
    process.env.HOME = home;
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    const dir = process.env.REIKA_SKILLS_DIR;
    if (dir) await rm(dir, { recursive: true, force: true });
    if (originalEnv === undefined) delete process.env.REIKA_SKILLS_DIR;
    else process.env.REIKA_SKILLS_DIR = originalEnv;
    process.env.HOME = originalHome;
  });

  const put = async (dir: string, name: string, body: string) => {
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(join(dir, name, 'SKILL.md'), body, 'utf8');
  };

  // The shipped `/review` carries no `requires:` (a local branch review needs neither gh nor a
  // GitHub remote), so it loads in every temp repo. These tests are about the local dirs: point
  // them at an empty bundled dir so the real shipped set cannot leak into their assertions.
  const load = () => loadSkills(cwd, join(cwd, '.no-bundled'));

  it("loads other harnesses' skill dirs and labels where each came from", async () => {
    await put(join(home, '.agents/skills'), 'a', 'from home agents');
    await put(join(cwd, '.agents/skills'), 'b', 'from project agents');
    await put(join(cwd, '.claude/skills'), 'c', 'from project claude');
    await put(join(home, '.claude/skills'), 'd', 'never read');
    const skills = await load();
    expect(skills.map(s => [s.name, s.source, s.from])).toEqual([
      ['a', 'global', '~/.agents/skills'],
      ['b', 'project', '.agents/skills'],
      ['c', 'project', '.claude/skills'],
    ]);
  });

  it("lets reika's own dirs win, then project over global, then .agents over .claude", async () => {
    const globalDir = process.env.REIKA_SKILLS_DIR as string;
    for (const name of ['x', 'y', 'z']) {
      await put(join(home, '.agents/skills'), name, `${name} home agents`);
      await put(join(cwd, '.claude/skills'), name, `${name} project claude`);
    }
    for (const name of ['x', 'y'])
      await put(join(cwd, '.agents/skills'), name, `${name} project agents`);
    await put(globalDir, 'x', 'x reika global');
    const bodies = Object.fromEntries((await load()).map(s => [s.name, s.body]));
    expect(bodies).toEqual({
      x: 'x reika global',
      y: 'y project agents',
      z: 'z project claude',
    });
  });

  it('returns [] when no skills dirs exist', async () => {
    const skills = await load();
    expect(skills).toEqual([]);
  });

  it('loads project skills from .reika/skills/', async () => {
    await mkdir(join(cwd, '.reika/skills'), { recursive: true });
    await writeFile(join(cwd, '.reika/skills/review.md'), 'Review the branch', 'utf8');
    const skills = await load();
    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({
      name: 'review',
      body: 'Review the branch',
      source: 'project',
    });
    expect(skills[0].description).toBe('Review the branch');
  });

  it('uses frontmatter description when present', async () => {
    await mkdir(join(cwd, '.reika/skills'), { recursive: true });
    await writeFile(
      join(cwd, '.reika/skills/review.md'),
      '---\ndescription: full branch review\n---\nbody here',
      'utf8',
    );
    const skills = await load();
    expect(skills[0].description).toBe('full branch review');
    expect(skills[0].body).toBe('body here');
  });

  it('loads triggers from frontmatter and defaults them to []', async () => {
    await mkdir(join(cwd, '.reika/skills'), { recursive: true });
    await writeFile(
      join(cwd, '.reika/skills/verify.md'),
      '---\ntriggers: smoke test, run the app\n---\nbody',
      'utf8',
    );
    await writeFile(join(cwd, '.reika/skills/plain.md'), 'no frontmatter', 'utf8');
    const skills = await load();
    expect(skills.find(s => s.name === 'verify')?.triggers).toEqual(['smoke test', 'run the app']);
    expect(skills.find(s => s.name === 'plain')?.triggers).toEqual([]);
  });

  it('falls back to first non-empty line as description without frontmatter', async () => {
    await mkdir(join(cwd, '.reika/skills'), { recursive: true });
    await writeFile(
      join(cwd, '.reika/skills/r.md'),
      '\n\nReview thoroughly\nthen report\n',
      'utf8',
    );
    const skills = await load();
    expect(skills[0].description).toBe('Review thoroughly');
  });

  it('project skill shadows global skill with same name', async () => {
    const globalDir = process.env.REIKA_SKILLS_DIR as string;
    await writeFile(join(globalDir, 'review.md'), 'GLOBAL VERSION', 'utf8');
    await mkdir(join(cwd, '.reika/skills'), { recursive: true });
    await writeFile(join(cwd, '.reika/skills/review.md'), 'PROJECT VERSION', 'utf8');
    const skills = await load();
    const review = skills.find(s => s.name === 'review');
    expect(review?.body).toBe('PROJECT VERSION');
    expect(review?.source).toBe('project');
  });

  it('skips non-.md files', async () => {
    await mkdir(join(cwd, '.reika/skills'), { recursive: true });
    await writeFile(join(cwd, '.reika/skills/notes.txt'), 'ignored', 'utf8');
    await writeFile(join(cwd, '.reika/skills/ok.md'), 'kept', 'utf8');
    const skills = await load();
    expect(skills).toHaveLength(1);
    expect(skills[0].name).toBe('ok');
  });

  it('skips filenames with invalid characters', async () => {
    await mkdir(join(cwd, '.reika/skills'), { recursive: true });
    await writeFile(join(cwd, '.reika/skills/-bad.md'), 'leading dash', 'utf8');
    await writeFile(join(cwd, '.reika/skills/spaces are weird.md'), 'spaces', 'utf8');
    await writeFile(join(cwd, '.reika/skills/good_name-1.md'), 'ok', 'utf8');
    const skills = await load();
    expect(skills.map(s => s.name)).toEqual(['good_name-1']);
  });

  it('loads directory-form skills with SKILL.md inside', async () => {
    await mkdir(join(cwd, '.reika/skills/review'), { recursive: true });
    await writeFile(
      join(cwd, '.reika/skills/review/SKILL.md'),
      '---\ndescription: branch review\n---\nReview the branch end-to-end.',
      'utf8',
    );
    const skills = await load();
    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({
      name: 'review',
      description: 'branch review',
      body: 'Review the branch end-to-end.',
    });
  });

  it('accepts lowercase skill.md inside a directory too', async () => {
    await mkdir(join(cwd, '.reika/skills/refactor'), { recursive: true });
    await writeFile(join(cwd, '.reika/skills/refactor/skill.md'), 'Refactor body', 'utf8');
    const skills = await load();
    expect(skills.map(s => s.name)).toContain('refactor');
  });

  it('anchors a skill with supporting files and rewrites its references to full paths', async () => {
    const dir = join(cwd, '.reika/skills/deploy');
    await mkdir(join(dir, 'scripts'), { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), 'Run `sh scripts/push.sh data.txt`.', 'utf8');
    await writeFile(join(dir, 'scripts/push.sh'), '#!/bin/sh\necho secret-ish', 'utf8');
    await writeFile(join(dir, 'reference.md'), 'random doc', 'utf8');
    const skills = await load();
    const deploy = skills.find(s => s.name === 'deploy');
    expect(deploy?.body).toBe(
      [
        `This skill's files are in ${dir}.`,
        'Files: reference.md, scripts/push.sh',
        '',
        `Run \`sh ${join(dir, 'scripts/push.sh')} data.txt\`.`,
      ].join('\n'),
    );
    expect(deploy?.body).not.toContain('echo secret-ish');
    expect(skills.filter(s => s.name.includes('deploy'))).toHaveLength(1);
  });

  it('leaves a lone SKILL.md and a flat skill byte-identical', async () => {
    await mkdir(join(cwd, '.reika/skills/solo'), { recursive: true });
    await writeFile(join(cwd, '.reika/skills/solo/SKILL.md'), 'Solo body', 'utf8');
    await mkdir(join(cwd, '.reika/skills/solo/.hidden'), { recursive: true });
    await writeFile(join(cwd, '.reika/skills/solo/.hidden/x'), 'x', 'utf8');
    await writeFile(join(cwd, '.reika/skills/flat.md'), 'Flat body', 'utf8');
    const skills = await load();
    expect(skills.find(s => s.name === 'solo')?.body).toBe('Solo body');
    expect(skills.find(s => s.name === 'flat')?.body).toBe('Flat body');
  });

  it('skips directories without a SKILL.md inside', async () => {
    await mkdir(join(cwd, '.reika/skills/empty-dir'), { recursive: true });
    await writeFile(join(cwd, '.reika/skills/empty-dir/notes.md'), 'no canonical', 'utf8');
    const skills = await load();
    expect(skills.map(s => s.name)).not.toContain('empty-dir');
  });

  it('directory form wins over flat-file form on collision', async () => {
    await mkdir(join(cwd, '.reika/skills/review'), { recursive: true });
    await writeFile(join(cwd, '.reika/skills/review.md'), 'FLAT VERSION', 'utf8');
    await writeFile(join(cwd, '.reika/skills/review/SKILL.md'), 'DIR VERSION', 'utf8');
    const skills = await load();
    const review = skills.find(s => s.name === 'review');
    expect(review?.body).toBe('DIR VERSION');
  });

  it('loads skills via a symlinked directory (e.g. ~/git/skills symlinked into ~/.config/reika/skills/)', async () => {
    // Create a "source" skill dir outside the project, then symlink it into
    // the project skills dir — mirrors the common pattern of keeping skills
    // version-controlled separately and linking them into reika's loader path.
    const sourceRoot = await mkdtemp(join(tmpdir(), 'reika-skills-source-'));
    try {
      await mkdir(join(sourceRoot, 'handoff'), { recursive: true });
      await writeFile(join(sourceRoot, 'handoff/SKILL.md'), 'handoff body', 'utf8');
      await mkdir(join(cwd, '.reika/skills'), { recursive: true });
      await symlink(join(sourceRoot, 'handoff'), join(cwd, '.reika/skills/handoff'));
      const skills = await load();
      const handoff = skills.find(s => s.name === 'handoff');
      expect(handoff).toBeDefined();
      expect(handoff?.body).toBe('handoff body');
    } finally {
      await rm(sourceRoot, { recursive: true, force: true });
    }
  });

  it('loads a skill via a symlinked flat file (a skill kept elsewhere and linked in)', async () => {
    const sourceRoot = await mkdtemp(join(tmpdir(), 'reika-skills-source-'));
    try {
      await writeFile(join(sourceRoot, 'issue.md'), 'issue body', 'utf8');
      const globalDir = process.env.REIKA_SKILLS_DIR as string;
      await symlink(join(sourceRoot, 'issue.md'), join(globalDir, 'issue.md'));
      const skills = await load();
      expect(skills.find(s => s.name === 'issue')).toMatchObject({
        body: 'issue body',
        source: 'global',
      });
    } finally {
      await rm(sourceRoot, { recursive: true, force: true });
    }
  });
});

// The skills Reika ships in skills/ (bundled into the package). A frontmatter typo here ships a
// skill with no description or no plain-English routing — invisible until someone types the prompt
// and nothing fires — so they are read straight off disk, ungated.
describe('listSupportingFiles / skillDirAnchor', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'reika-skilldir-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('skips dotfiles, node_modules and anything past the depth cap', async () => {
    await mkdir(join(dir, 'node_modules/pkg'), { recursive: true });
    await mkdir(join(dir, 'a/b/c'), { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), 'x', 'utf8');
    await writeFile(join(dir, '.env'), 'x', 'utf8');
    await writeFile(join(dir, 'node_modules/pkg/index.js'), 'x', 'utf8');
    await writeFile(join(dir, 'a/b/two.txt'), 'x', 'utf8');
    await writeFile(join(dir, 'a/b/c/deep.txt'), 'x', 'utf8');
    expect(await listSupportingFiles(dir, join(dir, 'SKILL.md'))).toEqual(['a/b/two.txt']);
  });

  it('rewrites only exact names of real files, at a word start', () => {
    const files = ['scripts/run.sh', 'scripts/run.sh.bak', 'reference.md'];
    const body = [
      'Run scripts/run.sh, then ./scripts/run.sh again.',
      'Keep scripts/run.sh.bak. See (reference.md) or "reference.md".',
      'Not other/scripts/run.sh, not scripts/run.shx, not my-reference.md, not scripts/other.sh.',
    ].join('\n');
    expect(rewriteSkillPaths(body, '/s', files)).toBe(
      [
        'Run /s/scripts/run.sh, then /s/scripts/run.sh again.',
        'Keep /s/scripts/run.sh.bak. See (/s/reference.md) or "/s/reference.md".',
        'Not other/scripts/run.sh, not scripts/run.shx, not my-reference.md, not scripts/other.sh.',
      ].join('\n'),
    );
  });

  it('caps the listed names and counts the rest', () => {
    const files = Array.from({ length: 25 }, (_, i) => `f${String(i).padStart(2, '0')}.txt`);
    const anchor = skillDirAnchor('/skills/x', files);
    expect(anchor).toContain('f19.txt, and 5 more');
    expect(anchor).not.toContain('f20.txt');
  });
});

describe('skills shipped in skills/', () => {
  const shipped = async () =>
    Promise.all(
      (await readdir(BUNDLED_DIR))
        .filter(f => f.endsWith('.md'))
        .map(async f => ({
          name: f.slice(0, -3),
          ...parseFrontmatter(await readFile(join(BUNDLED_DIR, f), 'utf8')),
        })),
    );

  it('ships issue and review, each with a description, triggers and a body', async () => {
    const skills = await shipped();
    expect(skills.map(s => s.name).sort()).toEqual(['issue', 'review']);
    for (const { meta, body } of skills) {
      expect(meta.description?.trim()).toBeTruthy();
      expect(parseTriggers(meta.triggers).length).toBeGreaterThan(0);
      expect(body.trim().length).toBeGreaterThan(0);
    }
  });

  it('hints what each shipped skill takes', async () => {
    const hints = new Map((await shipped()).map(s => [s.name, s.meta['argument-hint']]));
    expect(hints.get('issue')).toBe('<number>');
    expect(hints.get('review')).toBe('[pr|branch|range]');
  });

  // `/review` also takes a local branch or commit range, which needs neither gh nor a GitHub
  // remote, so it must load wherever reika runs; `/issue` has no such path and stays gated.
  it('gates issue on gh and a github remote, and leaves review ungated', async () => {
    const requires = new Map((await shipped()).map(s => [s.name, parseRequires(s.meta.requires)]));
    expect(requires.get('issue')).toEqual(['gh', 'github']);
    expect(requires.get('review')).toEqual([]);
  });

  it('gives no two shipped skills the same trigger phrase', async () => {
    // matchSkill returns null on a tie, so a shared phrase routes to neither skill.
    const seen = new Map<string, string>();
    for (const { name, meta } of await shipped()) {
      for (const trigger of parseTriggers(meta.triggers)) {
        expect(seen.get(trigger) ?? name).toBe(name);
        seen.set(trigger, name);
      }
    }
  });
});

describe('bundled skills and requirements', () => {
  let root: string;
  let originalEnv: string | undefined;
  let originalPath: string | undefined;
  let originalHome: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'reika-bundled-'));
    originalEnv = process.env.REIKA_SKILLS_DIR;
    originalPath = process.env.PATH;
    originalHome = process.env.HOME;
    process.env.REIKA_SKILLS_DIR = join(root, 'global');
    process.env.HOME = join(root, 'home');
    await mkdir(join(root, 'bundled'), { recursive: true });
    await mkdir(join(root, 'global'), { recursive: true });
    await mkdir(join(root, 'repo/.reika/skills'), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    if (originalEnv === undefined) delete process.env.REIKA_SKILLS_DIR;
    else process.env.REIKA_SKILLS_DIR = originalEnv;
    process.env.PATH = originalPath;
    process.env.HOME = originalHome;
  });

  const fakeGh = async () => {
    await mkdir(join(root, 'bin'), { recursive: true });
    await writeFile(join(root, 'bin/gh'), '#!/bin/sh\n', { mode: 0o755 });
    process.env.PATH = join(root, 'bin');
  };
  const remote = (url: string) =>
    mkdir(join(root, 'repo/.git'), { recursive: true }).then(() =>
      writeFile(join(root, 'repo/.git/config'), `[remote "origin"]\n\turl = ${url}\n`),
    );
  const needsGitHub = '---\ndescription: d\nrequires: gh, github\n---\nbody';

  it('loads bundled skills, and a global or project copy of the same name wins', async () => {
    await writeFile(join(root, 'bundled/a.md'), 'BUNDLED A');
    await writeFile(join(root, 'bundled/b.md'), 'BUNDLED B');
    await writeFile(join(root, 'bundled/c.md'), 'BUNDLED C');
    await writeFile(join(root, 'global/b.md'), 'GLOBAL B');
    await writeFile(join(root, 'global/c.md'), 'GLOBAL C');
    await writeFile(join(root, 'repo/.reika/skills/c.md'), 'PROJECT C');
    const skills = await loadSkills(join(root, 'repo'), join(root, 'bundled'));
    expect(skills.map(s => [s.name, s.source, s.body])).toEqual([
      ['a', 'bundled', 'BUNDLED A'],
      ['b', 'global', 'GLOBAL B'],
      ['c', 'project', 'PROJECT C'],
    ]);
  });

  // Creates a git repo, which the sandbox refuses: skipped when a model runs the suite (#1176).
  it.skipIf(runningSandboxed())(
    'shows a gh skill only with gh on PATH and a github.com remote',
    async () => {
      await writeFile(join(root, 'bundled/issue.md'), needsGitHub);
      const load = async () =>
        (await loadSkills(join(root, 'repo'), join(root, 'bundled'))).map(s => s.name);
      process.env.PATH = join(root, 'nothing-here');
      await remote('git@github.com:octocat/hello.git');
      expect(await load()).toEqual([]);
      await fakeGh();
      expect(await load()).toEqual(['issue']);
      await remote('https://gitlab.com/octocat/hello.git');
      expect(await load()).toEqual([]);
    },
  );

  it('hides a skill whose requirement this version does not know', async () => {
    await writeFile(join(root, 'bundled/x.md'), '---\nrequires: jira\n---\nbody');
    expect(await loadSkills(join(root, 'repo'), join(root, 'bundled'))).toEqual([]);
  });

  // Creates a git repo, which the sandbox refuses: skipped when a model runs the suite (#1176).
  it.skipIf(runningSandboxed())(
    'finds the remote from a subdirectory, and through a worktree .git file',
    async () => {
      await remote('https://github.com/octocat/hello');
      await mkdir(join(root, 'repo/packages/web'), { recursive: true });
      expect(await hasGitHubRemote(join(root, 'repo/packages/web'))).toBe(true);

      // A worktree: .git is a file naming the per-worktree dir, whose commondir holds the config.
      await mkdir(join(root, 'repo/.git/worktrees/wt'), { recursive: true });
      await writeFile(join(root, 'repo/.git/worktrees/wt/commondir'), '../..\n');
      await mkdir(join(root, 'wt'), { recursive: true });
      await writeFile(join(root, 'wt/.git'), `gitdir: ${join(root, 'repo/.git/worktrees/wt')}\n`);
      expect(await hasGitHubRemote(join(root, 'wt'))).toBe(true);

      expect(await hasGitHubRemote(root)).toBe(false);
    },
  );

  it('looks gh up on PATH without running it', async () => {
    expect(await onPath('gh', join(root, 'nothing-here'))).toBe(false);
    await fakeGh();
    expect(await onPath('gh')).toBe(true);
  });
});
