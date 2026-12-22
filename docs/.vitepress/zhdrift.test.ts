import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { readZhPage, readZhPages, zhDrift } from './zhdrift';

const DOCS_DIR = fileURLToPath(new URL('../', import.meta.url));

describe('readZhPage', () => {
  it('reads the marker off a translation', () => {
    const page = readZhPage(
      'a.md',
      '# 标题\n\n> 译文\n\n<!-- translated-from: abc1234 -->\n\n正文',
    );
    expect(page).toEqual({ name: 'a.md', isStub: false, translatedFrom: 'abc1234' });
  });

  it('knows an include stub', () => {
    const page = readZhPage('a.md', '> 本页尚未翻译\n\n<!--@include: ../a.md-->\n');
    expect(page.isStub).toBe(true);
    expect(page.translatedFrom).toBeNull();
  });

  it('does not take a malformed commit', () => {
    expect(readZhPage('a.md', '<!-- translated-from: main -->').translatedFrom).toBeNull();
  });
});

describe('the zh pages in this repo', () => {
  it.each(readZhPages(DOCS_DIR).map(page => [page.name, page] as const))(
    'zh/%s has a marker exactly when it is a translation',
    (_, page) => {
      expect(page.translatedFrom !== null).toBe(!page.isStub);
    },
  );
});

// Creating a repo is refused inside Reika's own sandbox (git's config and hooks are unwritable).
describe.skipIf(process.env.REIKA_SANDBOXED === '1')('zhDrift against a repo', () => {
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const write = (path: string, text: string) => writeFileSync(join(repo, path), text);

  function setup(): string {
    repo = mkdtempSync(join(tmpdir(), 'zhdrift-'));
    mkdirSync(join(repo, 'docs/zh'), { recursive: true });
    git('init', '-q');
    git('config', 'user.email', 'octocat@example.com');
    git('config', 'user.name', 'Mona Lisa');
    git('config', 'commit.gpgsign', 'false');
    write('docs/page.md', '# Page\n');
    write('docs/other.md', '# Other\n');
    write('docs/zh/other.md', '<!--@include: ../other.md-->\n');
    git('add', '.');
    git('commit', '-qm', 'english');
    return git('rev-parse', '--short', 'HEAD');
  }

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('is quiet when the translation is current', () => {
    const sha = setup();
    write('docs/zh/page.md', `# 页面\n\n<!-- translated-from: ${sha} -->\n`);
    expect(zhDrift(join(repo, 'docs'))).toEqual([]);
  });

  it('lists the English commits after the marker, and ignores stubs', () => {
    const sha = setup();
    write('docs/zh/page.md', `# 页面\n\n<!-- translated-from: ${sha} -->\n`);
    write('docs/page.md', '# Page\n\nA new section.\n');
    write('docs/other.md', '# Other\n\nChanged too.\n');
    git('commit', '-qam', 'docs: a new section');
    const lines = zhDrift(join(repo, 'docs'));
    expect(lines[0]).toMatch(/^zh\/page\.md: 1 English commit\(s\) since /);
    expect(lines[1]).toMatch(/docs: a new section$/);
    expect(lines.join('\n')).not.toContain('other.md');
  });

  it('names a translation with no marker or an unknown commit', () => {
    setup();
    write('docs/zh/page.md', '# 页面\n');
    expect(zhDrift(join(repo, 'docs'))).toEqual([
      'zh/page.md: no <!-- translated-from: <commit> --> marker',
    ]);
    write('docs/zh/page.md', '<!-- translated-from: 0000000 -->\n');
    expect(zhDrift(join(repo, 'docs'))[0]).toMatch(/is not a known commit$/);
  });

  it('says nothing without history to read', () => {
    repo = mkdtempSync(join(tmpdir(), 'zhdrift-'));
    mkdirSync(join(repo, 'zh'));
    writeFileSync(join(repo, 'zh/page.md'), '# 页面\n');
    expect(zhDrift(repo)).toEqual([]);
  });
});
