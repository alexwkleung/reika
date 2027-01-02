import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfigWithTheme, type HeadConfig } from 'vitepress';
import { reikaCodeTheme } from './codetheme';
import { buildAtomFeed } from './feed';
import { brokenLinks, githubLinks, githubSlugify, untranslatedSource } from './links';
import { buildLlmsFull, withBlogSection } from './llms';
import {
  SITE_DESCRIPTION,
  SITE_URL,
  blogPostHead,
  homeHead,
  languageAlternates,
  pageDescriptions,
  pageHead,
  sitemapAlternates,
  socialHead,
  urlToRelativePath,
} from './seo';
import type { TranslationTheme } from './theme/translations';
import { zhDrift } from './zhdrift';

// Drafts render under `docs:dev` so a post can be previewed in place, and never reach the built site.
const isBuild = process.argv.includes('build');
const DOCS_DIR = fileURLToPath(new URL('../', import.meta.url));
const zhFile = (url: string) => `${DOCS_DIR}${url.replace(/^\/|\/$/g, '') || 'index'}.md`;
// The version the software entity reports; the docs site has no version of its own, the package is
// the one people install.
const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  .version as string;
// An untranslated zh page canonicalizes to, and borrows the description of, the English page it shows.
const englishPath = (relativePath: string) =>
  untranslatedSource(`${DOCS_DIR}${relativePath}`)
    ? relativePath.replace(/^zh\//, '')
    : relativePath;
// The English path of a page that has a real zh translation, from either side of the pair.
const translatedPair = (relativePath: string) => {
  const english = relativePath.replace(/^zh\//, '');
  const zh = `${DOCS_DIR}zh/${english}`;
  return existsSync(zh) && !untranslatedSource(zh) ? english : null;
};
const zhPages = readdirSync(`${DOCS_DIR}zh`, { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
  .map(entry => entry.name);

// Git's last commit to a page is the only honest "modified" date a page has: a fresh checkout gives
// every file the same mtime. A shallow clone (CI) has no history for files it did not touch, so a
// page without one gets no date at all rather than a made-up one.
const lastmods = new Map<string, string | undefined>();
function gitLastmod(relativePath: string): string | undefined {
  if (lastmods.has(relativePath)) return lastmods.get(relativePath);
  let date: string | undefined;
  try {
    date =
      execFileSync('git', ['log', '-1', '--format=%cI', '--', relativePath], {
        cwd: DOCS_DIR,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || undefined;
  } catch {
    date = undefined;
  }
  lastmods.set(relativePath, date);
  return date;
}

// A blog post's own metadata, from the frontmatter its page is built from. `date: 2026-10-19`
// arrives as a Date when YAML does not quote it, so both shapes are read.
function postMeta(pageData: { frontmatter: Record<string, unknown> }) {
  const { title, date, summary } = pageData.frontmatter;
  if (typeof date !== 'string' && !(date instanceof Date)) return null;
  return {
    title: String(title ?? ''),
    date: (date instanceof Date ? date.toISOString() : date).slice(0, 10),
    summary: String(summary ?? ''),
  };
}

// The sidebars, defined once: the theme renders them, and a page's TechArticle reads which group it
// sits in. Same order as the pages a reader walks through.
interface SidebarGroup {
  text: string;
  items: { text: string; link: string }[];
}
const zhSidebar: SidebarGroup[] = [
  {
    text: '指南',
    items: [
      { text: '安装（英文）', link: '/zh/getting-started' },
      { text: '使用（英文）', link: '/zh/usage' },
      { text: '网页界面（英文）', link: '/zh/web' },
      { text: '配置（英文）', link: '/zh/configuration' },
      { text: '工具（英文）', link: '/zh/tools' },
      { text: '指令与技能（英文）', link: '/zh/skills' },
      { text: '模型', link: '/zh/models' },
      { text: '平台', link: '/zh/platforms' },
      { text: '在容器中运行（英文）', link: '/zh/containers' },
      { text: '故障排查（英文）', link: '/zh/troubleshooting' },
      { text: '局限（英文）', link: '/zh/limitations' },
      { text: '架构', link: '/zh/architecture' },
      { text: '上下文管理（英文）', link: '/zh/context' },
      { text: '基于 Reika 构建（英文）', link: '/zh/building-on-reika' },
      { text: '研究结果（英文）', link: '/zh/findings' },
      { text: '默认值的决定方式（英文）', link: '/zh/defaults' },
    ],
  },
  {
    text: '项目',
    items: [
      { text: '支持项目（英文）', link: '/zh/support' },
      { text: '隐私与数据（英文）', link: '/zh/privacy' },
      { text: '贡献者', link: '/zh/contributors' },
    ],
  },
];
const sidebar: SidebarGroup[] = [
  {
    text: 'Guide',
    items: [
      { text: 'Install', link: '/getting-started' },
      { text: 'Usage', link: '/usage' },
      { text: 'Web front end', link: '/web' },
      { text: 'Configuration', link: '/configuration' },
      { text: 'Tools', link: '/tools' },
      { text: 'Instructions and skills', link: '/skills' },
      { text: 'Models', link: '/models' },
      { text: 'Platforms', link: '/platforms' },
      { text: 'Running in a container', link: '/containers' },
      { text: 'Troubleshooting', link: '/troubleshooting' },
      { text: 'Limitations', link: '/limitations' },
      { text: 'Architecture', link: '/architecture' },
      { text: 'Context management', link: '/context' },
      { text: 'Building on Reika', link: '/building-on-reika' },
      { text: 'Findings', link: '/findings' },
      { text: 'How defaults are decided', link: '/defaults' },
    ],
  },
  {
    text: 'Project',
    items: [
      { text: 'Support', link: '/support' },
      { text: 'Privacy and data', link: '/privacy' },
      { text: 'Contributors', link: '/contributors' },
    ],
  },
];

// The page a sidebar entry links to (`usage.md`) → the group that entry sits in.
const sections = new Map<string, string>();
for (const group of [...sidebar, ...zhSidebar]) {
  for (const item of group.items) sections.set(`${item.link.slice(1)}.md`, group.text);
}

// The document title carries the site's `titleTemplate` suffix; a headline in structured data is
// the page's own title, so the suffix comes back off.
const pageTitle = (title: string) => title.replace(/ \| Reika$/, '');

// The Latin faces are otherwise found only once the stylesheet is parsed, after the first paint, so the
// page drew in the fallback and reflowed when Geist arrived. The fontless theme entry dropped the
// default theme's own preload along with Inter.
function fontPreloads(assets: string[]): HeadConfig[] {
  return assets
    .filter(file => /\/geist(-mono)?-latin-wght-normal\.[\w-]+\.woff2$/.test(file))
    .map(href => [
      'link',
      { rel: 'preload', href, as: 'font', type: 'font/woff2', crossorigin: '' },
    ]);
}

export default defineConfigWithTheme<TranslationTheme>({
  title: 'Reika - A coding agent CLI for local and hosted models',
  // Docs pages read "Page title | Reika" in the tab; the landing page opts out with
  // its own `titleTemplate: false` in index.md so it keeps the full site title.
  titleTemplate: ':title | Reika',
  description: SITE_DESCRIPTION,
  cleanUrls: true,
  appearance: 'force-dark',
  vite: {
    // Swaps the default theme's language menus for ones that route to a page's zh copy. This
    // matches VitePress's internal component paths and deep-imports its dist files, neither of
    // which is public API, so check the language switcher after any VitePress upgrade.
    resolve: {
      alias: ['VPNavBarTranslations', 'VPNavScreenTranslations', 'VPNavBarExtra'].map(name => ({
        find: new RegExp(`^.*\\/${name}\\.vue$`),
        replacement: fileURLToPath(new URL(`./theme/${name}.vue`, import.meta.url)),
      })),
    },
  },
  locales: {
    root: { label: 'English', lang: 'en', link: '/' },
    zh: {
      label: '简体中文',
      lang: 'zh-CN',
      link: '/zh/',
      title: 'Reika - 面向本地和托管模型的编程智能体 CLI',
      description: '面向本地和托管模型的编程智能体 CLI，优先围绕小型本地模型设计。',
      themeConfig: {
        nav: [
          { text: '安装（英文）', link: '/zh/getting-started' },
          { text: '使用（英文）', link: '/zh/usage' },
          { text: '配置（英文）', link: '/zh/configuration' },
          { text: '研究结果（英文）', link: '/zh/findings' },
          { text: '支持项目', link: '/zh/support' },
          {
            text: '更新日志',
            link: 'https://github.com/alexwkleung/reika/blob/main/CHANGELOG.md',
          },
        ],
        sidebar: zhSidebar,
        outline: { label: '本页目录' },
        docFooter: { prev: '← 上一篇', next: '下一篇 →' },
        langMenuLabel: '切换语言',
        sidebarMenuLabel: '菜单',
        returnToTopLabel: '返回顶部',
        footer: {
          message:
            '基于 Apache-2.0 许可证免费开源 · <a href="/zh/support">支持项目（英文）</a> · <a href="/zh/privacy">隐私（英文）</a> · <a href="/zh/support#contact">联系（英文）</a>',
          copyright: 'Copyright 2026 Alex Leung',
        },
      },
    },
  },
  srcExclude: ['demo/**', 'node_modules/**', ...(isBuild ? ['blog/drafts/**'] : [])],
  sitemap: {
    hostname: SITE_URL,
    transformItems: items =>
      // A zh page that only includes the English text is the English page's duplicate, not its own.
      sitemapAlternates(
        items.filter(item => !untranslatedSource(zhFile(item.url))),
        english => translatedPair(english) !== null,
      ).map(item => {
        const lastmod = gitLastmod(urlToRelativePath(item.url));
        return lastmod ? { ...item, lastmod } : item;
      }),
  },
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
    ['link', { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' }],
    ['meta', { name: 'theme-color', content: '#17151a' }],
    // Google only shows the large image in a result or a Discover card when the page says it may.
    ['meta', { name: 'robots', content: 'max-image-preview:large' }],
    [
      'link',
      { rel: 'alternate', type: 'application/atom+xml', title: 'Reika blog', href: '/feed.xml' },
    ],
    // The index for the crawlers that read llms.txt; `llms-full.txt` is the same guide inlined.
    ['link', { rel: 'alternate', type: 'text/plain', title: 'llms.txt', href: '/llms.txt' }],
  ],
  transformPageData(pageData) {
    const description = pageDescriptions[englishPath(pageData.relativePath)];
    if (description) pageData.description = description;
    // Blog pages are read on their own, not as part of the guide, so they drop its sidebar and
    // prev/next links. A post carries its description in frontmatter, since it is not a docs page
    // GitHub renders.
    if (pageData.relativePath.startsWith('blog/')) {
      pageData.frontmatter.sidebar = false;
      pageData.frontmatter.prev = false;
      pageData.frontmatter.next = false;
      if (pageData.frontmatter.summary) pageData.description = pageData.frontmatter.summary;
    }
  },
  transformHead({ pageData, title, description, assets }) {
    if (pageData.isNotFound) return [];
    const relativePath = pageData.relativePath;
    const pair = translatedPair(relativePath);
    // A zh page that only includes the English text canonicalises to the English page, so it is not
    // a page of its own and carries no entity of its own either; it reads as English in the head too,
    // so `og:locale` does not contradict the canonical it points at.
    const standalone = englishPath(relativePath) === relativePath;
    const lang = standalone && relativePath.startsWith('zh/') ? 'zh-CN' : 'en';
    const post = relativePath.startsWith('blog/') ? postMeta(pageData) : null;
    const modified = gitLastmod(relativePath);
    // Only a page in the sidebar is a guide page: the landing pages have their own graph, a post is
    // a BlogPosting, and the blog index is a list rather than an article.
    const section = sections.get(relativePath);
    return [
      ...fontPreloads(assets),
      ...socialHead({ ...pageData, relativePath: englishPath(relativePath) }, title, description, {
        type: post ? 'article' : 'website',
        published: post?.date,
        modified,
        locale: lang,
        alternates: pair ? [lang === 'en' ? 'zh-CN' : 'en'] : [],
      }),
      ...(post ? blogPostHead(relativePath, { ...post, modified }) : []),
      ...(standalone && section
        ? pageHead(relativePath, {
            title: pageTitle(title),
            description,
            lang,
            section,
            modified,
          })
        : []),
      ...(pair ? languageAlternates(pair) : []),
      ...homeHead(relativePath, VERSION, description),
    ];
  },
  markdown: {
    math: true,
    theme: reikaCodeTheme,
    anchor: { slugify: githubSlugify },
    config: md => md.use(githubLinks),
  },
  themeConfig: {
    // The custom language menus only route to pages that exist in docs/zh/, translated or included.
    i18nRouting: false,
    translatedPages: zhPages.map(name => name.slice(0, -3)),
    logo: '/favicon.svg',
    // Shown in the nav bar next to the logo, instead of falling back to the full
    // site `title` above; the document/tab title still uses `title`.
    siteTitle: 'Reika',
    // The pager is two plain links, so its labels carry the direction the default cards showed by position.
    docFooter: { prev: '← Previous', next: 'Next →' },
    // Built into VitePress: the index is made at build time and searched in the browser, per locale.
    search: {
      provider: 'local',
      options: {
        miniSearch: {
          // The default allows one wrong letter even in a three-letter word, so a typo like "asd"
          // matched "and", "as" and "ask" on every page. Typos are forgiven from five letters up.
          // Sent to the page as source text, so it must not close over anything.
          searchOptions: { fuzzy: (term: string) => (term.length >= 5 ? 0.2 : false) },
        },
        locales: {
          zh: {
            translations: {
              button: { buttonText: '搜索', buttonAriaLabel: '搜索' },
              modal: {
                displayDetails: '显示详细列表',
                resetButtonTitle: '清除查询',
                backButtonTitle: '关闭搜索',
                noResultsText: '没有结果',
                footer: {
                  selectText: '选择',
                  navigateText: '切换',
                  closeText: '关闭',
                },
              },
            },
          },
        },
      },
    },
    nav: [
      { text: 'Install', link: '/getting-started' },
      { text: 'Usage', link: '/usage' },
      { text: 'Configuration', link: '/configuration' },
      { text: 'Findings', link: '/findings' },
      { text: 'Blog', link: '/blog/' },
      { text: 'Support', link: '/support' },
      {
        text: 'Changelog',
        link: 'https://github.com/alexwkleung/reika/blob/main/CHANGELOG.md',
      },
    ],
    sidebar,
    socialLinks: [{ icon: 'github', link: 'https://github.com/alexwkleung/reika' }],
    footer: {
      message:
        'Free and open source under the Apache-2.0 license · <a href="/support">Support the project</a> · <a href="/privacy">Privacy</a> · <a href="/support#contact">Contact</a>',
      copyright: 'Copyright 2026 Alex Leung',
    },
  },
  async buildEnd(siteConfig) {
    // A warning, not a failure: an English edit must not wait on a translator.
    const drift = zhDrift(DOCS_DIR);
    if (drift.length > 0) console.warn(`zh translations behind English:\n  ${drift.join('\n  ')}`);
    if (brokenLinks.size > 0) {
      throw new Error(`Broken links:\n  ${[...brokenLinks].join('\n  ')}`);
    }
    // llms.txt covers the canonical English sidebar; translated sidebars are exempt.
    const llms = readFileSync(new URL('../public/llms.txt', import.meta.url), 'utf8');
    const sidebar = siteConfig.site.themeConfig.sidebar as { items: { link: string }[] }[];
    const missing = sidebar
      .flatMap(group => group.items.map(item => `docs${item.link}.md`))
      .filter(path => !llms.includes(`/main/${path})`));
    if (missing.length > 0) {
      throw new Error(`Pages missing from docs/public/llms.txt:\n  ${missing.join('\n  ')}`);
    }
    const undescribed = sidebar
      .flatMap(group => group.items.map(item => `${item.link.slice(1)}.md`))
      .filter(path => !pageDescriptions[path])
      // A zh translation needs its own; the landing page uses the zh locale's description.
      .concat(
        zhPages
          .map(name => `zh/${name}`)
          .filter(
            path => path !== 'zh/index.md' && translatedPair(path) && !pageDescriptions[path],
          ),
      );
    if (undescribed.length > 0) {
      throw new Error(
        `Pages missing from pageDescriptions in seo.ts:\n  ${undescribed.join('\n  ')}`,
      );
    }
    // Imported here: the content loader needs the resolved site config, which exists only once
    // the build is running. Drafts are already dropped by the loader in a build.
    const { default: postsLoader } = await import('../blog/posts.data');
    const posts = await postsLoader.load();
    writeFileSync(join(siteConfig.outDir, 'feed.xml'), buildAtomFeed(posts));
    writeFileSync(join(siteConfig.outDir, 'llms.txt'), withBlogSection(llms, posts));
    // `llms-full.txt` inlines the source of every page llms.txt lists, read from the repo — the
    // README lives at the root, the rest under docs/.
    const readSource = (repoPath: string): string | null => {
      const file = repoPath.startsWith('docs/')
        ? join(DOCS_DIR, repoPath.slice('docs/'.length))
        : join(DOCS_DIR, '..', repoPath);
      return existsSync(file) ? readFileSync(file, 'utf8') : null;
    };
    writeFileSync(join(siteConfig.outDir, 'llms-full.txt'), buildLlmsFull(llms, posts, readSource));
  },
});
