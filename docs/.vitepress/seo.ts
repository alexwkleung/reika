import type { HeadConfig, PageData } from 'vitepress';

export const SITE_URL = 'https://reikacode.com';

// The site description: what a zh stub borrows, what the head falls back to on the landing page,
// and what the software entity below repeats for the assistants that read JSON-LD instead.
export const SITE_DESCRIPTION =
  "Reika is an open-source coding agent CLI for local and hosted models, built for small local models first: careful with context, and says when it's stuck.";

// Per-page meta descriptions live here rather than in frontmatter, which GitHub renders as a table
// on every docs page. The landing page falls back to the site description above.
export const pageDescriptions: Record<string, string> = {
  'getting-started.md':
    'Install Reika with npm, pnpm or Homebrew, serve a model with llama.cpp, MLX or vLLM, or point it at a hosted API, and run your first turn.',
  'usage.md':
    "Reika's modes (agent, plan, minimal, vibe, grind, chat, basic, shell), headless runs for scripts and CI, slash commands and session transcripts.",
  'web.md':
    'reika web serves the coding agent to a browser tab or its own app window on this machine: the page, session history, what is not supported yet, and how the local server is locked down.',
  'configuration.md':
    'Every REIKA_* setting: model profiles, context window, approvals, the macOS sandbox, web search, MCP servers and the experimental flags.',
  'tools.md':
    'The tools the Reika agent can call, from read, grep and edit to bash, web search and subagents, and when each one is registered.',
  'skills.md':
    'How Reika loads AGENTS.md instructions, turns Markdown skills into slash commands, and routes plain-English prompts to a skill.',
  'models.md':
    'Local quantized models and hosted API models Reika has been run against, with notes on what each one handled.',
  'platforms.md':
    'Running Reika on macOS, Linux and Windows (WSL): Node.js requirements, what differs per platform, and running on a weak machine.',
  'containers.md':
    'Run Reika unattended inside a Docker container: a tested recipe, reaching a local model server, getting the work back out, and what a container does not protect.',
  'troubleshooting.md':
    'Fixes for common Reika problems by the message you see: server not reachable, no context window, paused reads, sandbox refusals, missing web search, and how to get a debug log.',
  'limitations.md':
    'Where a model still struggles with Reika: big tasks on small context windows, run-to-run variance, editing without the exact text, language-specific checks and platform differences.',
  'architecture.md':
    'How a Reika turn is put together: bootstrap, repo map, context management, prompt caching and what the harness does at each step.',
  'context.md':
    'How Reika divides a context window: the generation reserve, the shed point and target, folds, what survives them, and what changes with no known window.',
  'building-on-reika.md':
    "For harness builders: which of Reika's modules lift out whole, which ideas transfer as designs, what is small-model tuning, and the decisions that were measured.",
  'findings.md':
    'What running 8–35B models at Q2–Q4 on small context windows taught: what broke, what was tried and what held, with measurements.',
  'defaults.md':
    'How an experiment becomes a Reika default, and for each default whether it was measured, judged on risk, or is still waiting on a run.',
  'blog/index.md':
    'Engineering notes and measured findings from building Reika, a coding agent harness for small local models.',
  'support.md':
    'Reika is free and open source under Apache-2.0. Ways to fund the project, contribute, and get in touch.',
  'privacy.md':
    'Reika has no telemetry. Every network request it makes and every file it writes, and the setting that turns each one off.',
  'contributors.md':
    'The people who have contributed code, translations, security reviews and test reports to Reika.',
  // A translated zh page gets its own; one that shows the English text borrows the English one.
  'zh/models.md': 'Reika 已测试过的本地量化模型和托管 API 模型，并附有各模型表现的说明。',
  'zh/support.md': 'Reika 以 Apache-2.0 许可免费开源。这里是资助项目、参与贡献和联系作者的方式。',
  'zh/contributors.md': '为 Reika 贡献过代码、翻译、安全审查和测试报告的人。',
  'zh/platforms.md':
    '在 macOS、Linux 和 Windows（WSL）上运行 Reika：Node.js 要求、各平台差异，以及在性能较弱的机器上运行。',
  'zh/architecture.md':
    'Reika 的一轮交互如何组织：初始化、仓库映射、上下文管理、提示词缓存，以及框架在每一步做了什么。',
};

export function canonicalUrl(relativePath: string): string {
  const path = relativePath.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '');
  return `${SITE_URL}/${path}`;
}

// Marks a page and its zh translation as one page in two languages, so search engines show each
// language's readers their own copy instead of treating the two as unrelated pages.
export function languageAlternates(englishRelativePath: string): HeadConfig[] {
  const en = canonicalUrl(englishRelativePath);
  const zh = canonicalUrl(`zh/${englishRelativePath}`);
  return [
    ['link', { rel: 'alternate', hreflang: 'en', href: en }],
    ['link', { rel: 'alternate', hreflang: 'zh-CN', href: zh }],
    ['link', { rel: 'alternate', hreflang: 'x-default', href: en }],
  ];
}

const IMAGE = `${SITE_URL}/social-preview.png`;
const IMAGE_ALT = 'Reika, a coding agent CLI, editing a file in the terminal';
// The same person is the site's author, the blog's and the software's; named once here so a rename
// is one line instead of five.
const AUTHOR = { '@type': 'Person', name: 'Alex Leung', url: 'https://github.com/alexwkleung' };

export interface SocialOptions {
  // A blog post is an article, not a page of the site, so it carries its own type and dates.
  type?: 'website' | 'article';
  published?: string;
  modified?: string;
  // The language this page is written in, and the ones its translation pair exists in.
  locale?: string;
  alternates?: string[];
}

// Open Graph writes a locale as language_TERRITORY with an underscore (`zh_CN`, `en_US`); the
// site's `lang` is the bare BCP 47 tag, which for English says nothing about the region.
const ogLocale = (lang: string) => (lang === 'en' ? 'en_US' : lang.replace('-', '_'));

// Link previews on HN, Reddit, X and chat apps read these, not the meta description.
export function socialHead(
  pageData: PageData,
  title: string,
  description: string,
  options: SocialOptions = {},
): HeadConfig[] {
  const url = canonicalUrl(pageData.relativePath);
  const head: HeadConfig[] = [
    ['link', { rel: 'canonical', href: url }],
    ['meta', { property: 'og:type', content: options.type ?? 'website' }],
    ['meta', { property: 'og:site_name', content: 'Reika' }],
    ['meta', { property: 'og:url', content: url }],
    ['meta', { property: 'og:title', content: title }],
    ['meta', { property: 'og:description', content: description }],
  ];
  if (options.locale)
    head.push(['meta', { property: 'og:locale', content: ogLocale(options.locale) }]);
  for (const lang of options.alternates ?? []) {
    head.push(['meta', { property: 'og:locale:alternate', content: ogLocale(lang) }]);
  }
  head.push(
    ['meta', { property: 'og:image', content: IMAGE }],
    ['meta', { property: 'og:image:type', content: 'image/png' }],
    ['meta', { property: 'og:image:width', content: '1280' }],
    ['meta', { property: 'og:image:height', content: '640' }],
    ['meta', { property: 'og:image:alt', content: IMAGE_ALT }],
  );
  if (options.type === 'article' && options.published) {
    head.push(['meta', { property: 'article:published_time', content: options.published }]);
    if (options.modified) {
      head.push(['meta', { property: 'article:modified_time', content: options.modified }]);
    }
    head.push(['meta', { property: 'article:author', content: AUTHOR.name }]);
  }
  head.push(
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:title', content: title }],
    ['meta', { name: 'twitter:description', content: description }],
    ['meta', { name: 'twitter:image', content: IMAGE }],
    ['meta', { name: 'twitter:image:alt', content: IMAGE_ALT }],
  );
  return head;
}

const jsonLd = (entity: object): HeadConfig => [
  'script',
  { type: 'application/ld+json' },
  JSON.stringify(entity),
];

// Google's site name (the line above the URL in results) reads the WebSite entity, and only on the
// home page; without it the result falls back to the domain. The software entity rides along in
// the same graph: it is what an assistant answers "what is Reika" from — what it is, that it is
// free, what it runs on and where the code lives. Both landings get it, each in its own language.
export function homeHead(relativePath: string, version: string, description: string): HeadConfig[] {
  const zh = relativePath.startsWith('zh/');
  if (relativePath !== 'index.md' && relativePath !== 'zh/index.md') return [];
  const lang = zh ? 'zh-CN' : 'en';
  const url = `${SITE_URL}${zh ? '/zh/' : '/'}`;
  return [
    jsonLd({
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'WebSite',
          '@id': `${url}#website`,
          name: 'Reika',
          alternateName: ['reikacode.com'],
          url,
          inLanguage: lang,
          publisher: AUTHOR,
        },
        {
          '@type': 'SoftwareApplication',
          '@id': `${url}#software`,
          name: 'Reika',
          description,
          url,
          inLanguage: lang,
          applicationCategory: 'DeveloperApplication',
          applicationSubCategory: 'Coding agent CLI',
          operatingSystem: 'macOS, Linux, Windows (WSL)',
          softwareVersion: version,
          programmingLanguage: 'TypeScript',
          license: 'https://www.apache.org/licenses/LICENSE-2.0',
          isAccessibleForFree: true,
          offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
          codeRepository: 'https://github.com/alexwkleung/reika',
          sameAs: [
            'https://github.com/alexwkleung/reika',
            'https://www.npmjs.com/package/@alexwkleung/reika',
          ],
          author: AUTHOR,
          publisher: AUTHOR,
        },
      ],
    }),
  ];
}

export interface PageEntityMeta {
  title: string;
  description: string;
  // The page's own language, `en` or `zh-CN`.
  lang: string;
  // The sidebar group the page sits in.
  section?: string;
  modified?: string;
}

// A guide page is a TechArticle — the type for reference material a reader looks something up in,
// rather than a post — with a breadcrumb trail. The trail is Home › page: the sidebar's group has
// no URL of its own, and a crumb without one is not a crumb Google can show, so the group goes in
// the article's section instead.
export function pageHead(relativePath: string, meta: PageEntityMeta): HeadConfig[] {
  const url = canonicalUrl(relativePath);
  const zh = meta.lang === 'zh-CN';
  const home = `${SITE_URL}${zh ? '/zh/' : '/'}`;
  const article: Record<string, unknown> = {
    '@type': 'TechArticle',
    '@id': `${url}#article`,
    headline: meta.title,
    description: meta.description,
    url,
    mainEntityOfPage: url,
    inLanguage: meta.lang,
    image: [IMAGE],
    author: AUTHOR,
    publisher: AUTHOR,
    isPartOf: { '@type': 'WebSite', name: 'Reika', url: home },
  };
  if (meta.section) article.articleSection = meta.section;
  if (meta.modified) article.dateModified = meta.modified;
  return [
    jsonLd({
      '@context': 'https://schema.org',
      '@graph': [
        article,
        {
          '@type': 'BreadcrumbList',
          '@id': `${url}#breadcrumb`,
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: zh ? '首页' : 'Home', item: home },
            { '@type': 'ListItem', position: 2, name: meta.title, item: url },
          ],
        },
      ],
    }),
  ];
}

export interface BlogPostMeta {
  title: string;
  date: string;
  summary: string;
  // Git's date for the file, when the clone has the history to say.
  modified?: string;
}

// A post's own entity, so a result or an answer can attribute the headline, the day it went up and
// the person who wrote it rather than guessing from the page.
export function blogPostHead(relativePath: string, post: BlogPostMeta): HeadConfig[] {
  const url = canonicalUrl(relativePath);
  return [
    jsonLd({
      '@context': 'https://schema.org',
      '@type': 'BlogPosting',
      headline: post.title,
      description: post.summary,
      url,
      mainEntityOfPage: url,
      datePublished: post.date,
      dateModified: post.modified ?? post.date,
      inLanguage: 'en',
      image: [IMAGE],
      author: AUTHOR,
      publisher: AUTHOR,
      isPartOf: { '@type': 'Blog', '@id': `${SITE_URL}/blog/#blog`, url: `${SITE_URL}/blog/` },
    }),
  ];
}

// A sitemap URL back to the file it was built from: `/` is `index.md`, `/zh/` is `zh/index.md`.
export function urlToRelativePath(url: string): string {
  const path = url.replace(/^\//, '');
  if (path === '') return 'index.md';
  return path.endsWith('/') ? `${path}index.md` : `${path}.md`;
}

const englishPathOf = (url: string) => urlToRelativePath(url).replace(/^zh\//, '');

// VitePress groups a page and its zh copy into one sitemap entry, each listed as the other's
// hreflang alternate. For a zh page that only includes the English text, the head emits no
// alternates at all — the zh page canonicalises to the English one — so the sitemap must not
// advertise them either: an alternate pointing at a page that canonicalises away is a conflict.
export function sitemapAlternates<T extends { url: string; links?: unknown[] }>(
  items: T[],
  hasTranslation: (englishRelativePath: string) => boolean,
): T[] {
  return items.map(item => {
    if (!item.links || hasTranslation(englishPathOf(item.url))) return item;
    const { links: _unused, ...rest } = item;
    return rest as T;
  });
}
