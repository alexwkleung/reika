import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// A zh translation names the English commit it was last synced to, so drift is a git question
// rather than a reader noticing: every commit to the English page after that one is unsynced.
// Include stubs carry no marker; they show the English text and cannot drift.
export const TRANSLATED_FROM_RE = /<!--\s*translated-from:\s*([0-9a-f]{7,40})\s*-->/;
const STUB_RE = /<!--\s*@include:/;

export interface ZhPage {
  name: string;
  isStub: boolean;
  translatedFrom: string | null;
}

export function readZhPage(name: string, text: string): ZhPage {
  return {
    name,
    isStub: STUB_RE.test(text),
    translatedFrom: TRANSLATED_FROM_RE.exec(text)?.[1] ?? null,
  };
}

export function readZhPages(docsDir: string): ZhPage[] {
  const zhDir = join(docsDir, 'zh');
  return readdirSync(zhDir)
    .filter(name => name.endsWith('.md'))
    .sort()
    .map(name => readZhPage(name, readFileSync(join(zhDir, name), 'utf8')));
}

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

// One line per translation behind its English page. Fails open where history is missing (CI's
// depth-1 checkout, an export without .git): a drift report is upkeep advice, never a build error.
export function zhDrift(docsDir: string): string[] {
  try {
    if (git(docsDir, ['rev-parse', '--is-shallow-repository']) !== 'false') return [];
  } catch {
    return [];
  }
  const lines: string[] = [];
  for (const page of readZhPages(docsDir)) {
    if (page.isStub) continue;
    if (!page.translatedFrom) {
      lines.push(`zh/${page.name}: no <!-- translated-from: <commit> --> marker`);
      continue;
    }
    let behind: string;
    try {
      behind = git(docsDir, [
        'log',
        '--format=%h %s',
        `${page.translatedFrom}..HEAD`,
        '--',
        page.name,
      ]);
    } catch {
      lines.push(`zh/${page.name}: translated-from ${page.translatedFrom} is not a known commit`);
      continue;
    }
    if (!behind) continue;
    const commits = behind.split('\n');
    lines.push(
      `zh/${page.name}: ${commits.length} English commit(s) since ${page.translatedFrom} — git log -p ${page.translatedFrom}..HEAD -- docs/${page.name}`,
      ...commits.map(c => `    ${c}`),
    );
  }
  return lines;
}
