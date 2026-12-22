import type { Post } from '../blog/posts.data';

const RAW_DOCS = 'https://raw.githubusercontent.com/alexwkleung/reika/main/docs';

// The spec reads `## Optional` as the part a model may skip, so the blog goes in ahead of it.
export function withBlogSection(llms: string, posts: Post[]): string {
  if (posts.length === 0) return llms;
  const section = [
    '## Blog',
    '',
    // The index first: a bullet for the posts alone leaves the page they are listed on unlinked.
    `- [Blog index](${RAW_DOCS}/blog/index.md): what the blog is, what goes in it, and the Atom feed`,
    ...posts.map(post => `- [${post.title}](${RAW_DOCS}${post.url}.md): ${post.summary}`),
    '',
    '',
  ].join('\n');
  const optional = llms.indexOf('## Optional');
  return optional === -1
    ? `${llms.trimEnd()}\n\n${section}`
    : llms.slice(0, optional) + section + llms.slice(optional);
}

// One bullet per page, linked to the raw Markdown on GitHub. The link is the page's identity here:
// capture the repo path from it and read the same file the bullet points at.
const BULLET =
  /^- \[[^\]]+\]\(https:\/\/raw\.githubusercontent\.com\/alexwkleung\/reika\/main\/([^)]+)\)/;

// Only frontmatter is frontmatter: a `---` rule later in a page, or inside a fenced block, stays.
function stripFrontmatter(md: string): string {
  return md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
}

// llms-full.txt is llms.txt with each page's Markdown inlined under its bullet, for the crawlers
// that would rather read the whole guide once than fetch the index and then sixteen pages. A page
// whose source cannot be read is left as its bullet alone rather than failing the build.
export function buildLlmsFull(
  llms: string,
  posts: Post[],
  read: (repoPath: string) => string | null,
): string {
  const lines: string[] = [];
  for (const line of withBlogSection(llms, posts).split('\n')) {
    lines.push(line);
    const repoPath = BULLET.exec(line)?.[1];
    const body = repoPath ? read(repoPath) : null;
    if (!body) continue;
    lines.push('', stripFrontmatter(body).trim(), '', '---');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
