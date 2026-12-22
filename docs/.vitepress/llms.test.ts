import { describe, expect, it } from 'vitest';
import type { Post } from '../blog/posts.data';
import { buildLlmsFull, withBlogSection } from './llms';

const post: Post = {
  url: '/blog/a-post',
  title: 'A post',
  date: '2026-11-19',
  kind: 'engineering',
  summary: 'What the post says.',
  draft: false,
};

const index = [
  '# Fixture',
  '',
  '> Site summary.',
  '',
  '## Docs',
  '',
  '- [Usage](https://raw.githubusercontent.com/alexwkleung/reika/main/docs/usage.md): modes and commands',
  '',
  '## Optional',
  '',
  '- [README](https://raw.githubusercontent.com/alexwkleung/reika/main/README.md): the landing page',
  '',
].join('\n');

describe('withBlogSection', () => {
  it('puts the blog ahead of the optional part, which a model may skip', () => {
    const out = withBlogSection(index, [post]);
    expect(out.indexOf('## Blog')).toBeLessThan(out.indexOf('## Optional'));
    expect(out).toContain(
      '- [A post](https://raw.githubusercontent.com/alexwkleung/reika/main/docs/blog/a-post.md): What the post says.',
    );
  });

  it('links the index the posts are listed on, before them', () => {
    const out = withBlogSection(index, [post]);
    const blog = out.slice(out.indexOf('## Blog'));
    expect(blog).toContain(
      '- [Blog index](https://raw.githubusercontent.com/alexwkleung/reika/main/docs/blog/index.md):',
    );
    expect(blog.indexOf('[Blog index]')).toBeLessThan(blog.indexOf('[A post]'));
  });

  it('leaves the index alone when there are no posts', () => {
    expect(withBlogSection(index, [])).toBe(index);
  });
});

describe('buildLlmsFull', () => {
  const sources: Record<string, string> = {
    'docs/usage.md': '---\nold frontmatter: yes\n---\n\n# Usage\n\nModes and commands.\n',
    'README.md': '# Fixture\n\nThe landing page.\n',
  };
  const read = (path: string) => sources[path] ?? null;

  it('inlines each page under its bullet and asks for the path the bullet links to', () => {
    const asked: string[] = [];
    const out = buildLlmsFull(index, [post], path => {
      asked.push(path);
      return read(path);
    });
    expect(out).toContain(
      '- [Usage](https://raw.githubusercontent.com/alexwkleung/reika/main/docs/usage.md): modes and commands\n\n# Usage\n\nModes and commands.\n\n---',
    );
    expect(out).toContain('# Fixture\n\nThe landing page.');
    expect(asked).toContain('docs/usage.md');
    expect(asked).toContain('README.md');
  });

  it('strips the frontmatter a docs page keeps for GitHub, and nothing else', () => {
    const out = buildLlmsFull(index, [], read);
    expect(out).not.toContain('old frontmatter');
    expect(out).toContain('# Usage');
  });

  it('leaves a page it cannot read as its bullet alone, and keeps the blog', () => {
    const out = buildLlmsFull(index, [post], read);
    expect(out).toContain('- [A post](');
    expect(out).toMatch(/- \[A post\]\([^)]+\): What the post says\.\n/);
    expect(out.endsWith('\n')).toBe(true);
  });
});
