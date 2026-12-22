import { describe, expect, it } from 'vitest';
import type { HeadConfig, PageData } from 'vitepress';
import {
  blogPostHead,
  canonicalUrl,
  homeHead,
  languageAlternates,
  pageHead,
  sitemapAlternates,
  socialHead,
  urlToRelativePath,
} from './seo';

const page = (relativePath: string) => ({ relativePath }) as PageData;

// The ld+json script's payload, parsed back, so a test reads the entity and not its escaping.
const jsonLd = (head: HeadConfig[]) =>
  JSON.parse(head.find(([tag]) => tag === 'script')![2] as string) as Record<string, unknown>;

// `['meta', { property: 'og:type', content: 'article' }]` → `{ 'og:type': 'article' }`, keyed by
// whichever of `property` / `name` the tag used.
const meta = (head: HeadConfig[]) =>
  Object.fromEntries(
    head
      .filter(([tag]) => tag === 'meta')
      .map(([, attrs]) => {
        const { property, name, content } = attrs as Record<string, string>;
        return [property ?? name, content];
      }),
  );

describe('canonicalUrl', () => {
  it('drops the index and the extension, keeping the trailing slash', () => {
    expect(canonicalUrl('index.md')).toBe('https://reikacode.com/');
    expect(canonicalUrl('usage.md')).toBe('https://reikacode.com/usage');
    expect(canonicalUrl('zh/index.md')).toBe('https://reikacode.com/zh/');
    expect(canonicalUrl('blog/index.md')).toBe('https://reikacode.com/blog/');
  });
});

describe('languageAlternates', () => {
  it('pairs the English page with its zh copy and names the English one as the default', () => {
    expect(languageAlternates('usage.md')).toEqual([
      ['link', { rel: 'alternate', hreflang: 'en', href: 'https://reikacode.com/usage' }],
      ['link', { rel: 'alternate', hreflang: 'zh-CN', href: 'https://reikacode.com/zh/usage' }],
      ['link', { rel: 'alternate', hreflang: 'x-default', href: 'https://reikacode.com/usage' }],
    ]);
  });
});

describe('socialHead', () => {
  it('is a website by default, with the canonical and the preview image', () => {
    const tags = meta(socialHead(page('usage.md'), 'Usage | Reika', 'desc'));
    expect(tags['og:type']).toBe('website');
    expect(tags['og:url']).toBe('https://reikacode.com/usage');
    expect(tags['og:image:type']).toBe('image/png');
    expect(tags['twitter:image:alt']).toBeTruthy();
    expect(tags['article:published_time']).toBeUndefined();
  });

  it('writes the Open Graph locale as language_TERRITORY, not the bare lang tag', () => {
    const zh = meta(socialHead(page('zh/usage.md'), 't', 'd', { locale: 'zh-CN' }));
    expect(zh['og:locale']).toBe('zh_CN');
    expect(zh['og:locale:alternate']).toBeUndefined();
    const en = meta(socialHead(page('usage.md'), 't', 'd', { locale: 'en' }));
    expect(en['og:locale']).toBe('en_US');
  });

  it('lists the other language only when the pair exists', () => {
    const paired = meta(
      socialHead(page('usage.md'), 't', 'd', { locale: 'en', alternates: ['zh-CN'] }),
    );
    expect(paired['og:locale:alternate']).toBe('zh_CN');
    const alone = meta(socialHead(page('usage.md'), 't', 'd', { locale: 'en', alternates: [] }));
    expect(alone['og:locale:alternate']).toBeUndefined();
  });

  it('marks a blog post as an article and carries its dates and author', () => {
    const tags = meta(
      socialHead(page('blog/post.md'), 't', 'd', {
        type: 'article',
        published: '2026-11-19',
        modified: '2026-11-21T09:00:00+08:00',
      }),
    );
    expect(tags['og:type']).toBe('article');
    expect(tags['article:published_time']).toBe('2026-11-19');
    expect(tags['article:modified_time']).toBe('2026-11-21T09:00:00+08:00');
    expect(tags['article:author']).toBeTruthy();
  });

  it('leaves the modified date out rather than repeating the published one', () => {
    const tags = meta(
      socialHead(page('blog/post.md'), 't', 'd', { type: 'article', published: '2026-11-19' }),
    );
    expect(tags['article:published_time']).toBe('2026-11-19');
    expect(tags['article:modified_time']).toBeUndefined();
  });
});

describe('homeHead', () => {
  it('is empty everywhere but the two landing pages', () => {
    expect(homeHead('usage.md', '0.19.0', 'd')).toEqual([]);
    expect(homeHead('blog/index.md', '0.19.0', 'd')).toEqual([]);
  });

  it('carries the site and the software entity in one graph, with the shipped version', () => {
    const graph = jsonLd(homeHead('index.md', '0.19.0', 'The site description.'))[
      '@graph'
    ] as Record<string, unknown>[];
    expect(graph.map(node => node['@type'])).toEqual(['WebSite', 'SoftwareApplication']);
    const [site, software] = graph;
    expect(site.url).toBe('https://reikacode.com/');
    expect(site.inLanguage).toBe('en');
    expect(software.description).toBe('The site description.');
    expect(software.softwareVersion).toBe('0.19.0');
    expect(software.applicationCategory).toBe('DeveloperApplication');
    expect(software.isAccessibleForFree).toBe(true);
    expect((software.offers as Record<string, string>).price).toBe('0');
    expect(software.codeRepository).toBe('https://github.com/alexwkleung/reika');
  });

  it('gives the zh landing its own URL, language and description', () => {
    const graph = jsonLd(homeHead('zh/index.md', '0.19.0', '中文描述'))['@graph'] as Record<
      string,
      unknown
    >[];
    expect(graph[0].url).toBe('https://reikacode.com/zh/');
    expect(graph[1].inLanguage).toBe('zh-CN');
    expect(graph[1].description).toBe('中文描述');
  });
});

describe('pageHead', () => {
  const meta = {
    title: 'Usage',
    description: 'Modes, headless and commands.',
    lang: 'en',
    section: 'Guide',
    modified: '2026-12-21T10:00:00+08:00',
  };

  it('types the page as a TechArticle in its sidebar group', () => {
    const graph = jsonLd(pageHead('usage.md', meta))['@graph'] as Record<string, unknown>[];
    const [article] = graph;
    expect(article['@type']).toBe('TechArticle');
    expect(article.headline).toBe('Usage');
    expect(article.url).toBe('https://reikacode.com/usage');
    expect(article.articleSection).toBe('Guide');
    expect(article.dateModified).toBe('2026-12-21T10:00:00+08:00');
    expect(article.inLanguage).toBe('en');
  });

  it('trails Home › page, since the sidebar group has no URL of its own', () => {
    const [, crumb] = jsonLd(pageHead('usage.md', meta))['@graph'] as Record<string, unknown>[];
    expect(crumb['@type']).toBe('BreadcrumbList');
    expect(crumb.itemListElement).toEqual([
      { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://reikacode.com/' },
      { '@type': 'ListItem', position: 2, name: 'Usage', item: 'https://reikacode.com/usage' },
    ]);
  });

  it('reads the zh page in Chinese, from the zh home', () => {
    const graph = jsonLd(
      pageHead('zh/models.md', { ...meta, title: '已测试的模型', lang: 'zh-CN' }),
    )['@graph'] as Record<string, unknown>[];
    expect(graph[0].inLanguage).toBe('zh-CN');
    expect(graph[0].url).toBe('https://reikacode.com/zh/models');
    expect((graph[1].itemListElement as { name: string; item: string }[])[0]).toEqual({
      '@type': 'ListItem',
      position: 1,
      name: '首页',
      item: 'https://reikacode.com/zh/',
    });
  });

  it('leaves out the section and the date when there is nothing to say', () => {
    const [article] = jsonLd(
      pageHead('support.md', { title: 'Support', description: 'd', lang: 'en' }),
    )['@graph'] as Record<string, unknown>[];
    expect(article.articleSection).toBeUndefined();
    expect(article.dateModified).toBeUndefined();
  });
});

describe('blogPostHead', () => {
  it('publishes a BlogPosting with the dates git could tell', () => {
    const post = {
      title: 'Locking down a local web UI',
      date: '2026-11-19',
      summary: 'A page that can drive a coding agent is a remote shell.',
      modified: '2026-11-21T09:00:00+08:00',
    };
    const ld = jsonLd(blogPostHead('blog/web-ui.md', post));
    expect(ld['@context']).toBe('https://schema.org');
    expect(ld['@type']).toBe('BlogPosting');
    expect(ld.headline).toBe(post.title);
    expect(ld.datePublished).toBe('2026-11-19');
    expect(ld.dateModified).toBe('2026-11-21T09:00:00+08:00');
    expect(ld.url).toBe('https://reikacode.com/blog/web-ui');
    expect((ld.isPartOf as Record<string, string>).url).toBe('https://reikacode.com/blog/');
  });

  it('falls back to the published date when there is no history to ask', () => {
    const ld = jsonLd(
      blogPostHead('blog/web-ui.md', { title: 't', date: '2026-11-19', summary: 's' }),
    );
    expect(ld.dateModified).toBe('2026-11-19');
  });
});

describe('urlToRelativePath', () => {
  it('maps sitemap URLs back to the file each was built from', () => {
    expect(urlToRelativePath('/')).toBe('index.md');
    expect(urlToRelativePath('/zh/')).toBe('zh/index.md');
    expect(urlToRelativePath('/usage')).toBe('usage.md');
    expect(urlToRelativePath('/zh/models')).toBe('zh/models.md');
    expect(urlToRelativePath('/blog/')).toBe('blog/index.md');
  });
});

describe('sitemapAlternates', () => {
  const pair = [
    { url: '/usage', links: [{ url: '/usage' }, { url: '/zh/usage' }] },
    { url: '/zh/usage', links: [{ url: '/usage' }, { url: '/zh/usage' }] },
  ];
  const alone = { url: '/blog/', links: undefined };

  it('keeps the alternates when the zh page is a real translation', () => {
    const out = sitemapAlternates([...pair, alone], () => true);
    expect(out[0].links).toHaveLength(2);
    expect(out[1].links).toHaveLength(2);
    expect(out[2].links).toBeUndefined();
  });

  it('drops the alternates when the zh page only includes the English text', () => {
    const out = sitemapAlternates([...pair, alone], () => false);
    expect(out[0].links).toBeUndefined();
    expect(out[1].links).toBeUndefined();
    expect(out.map(item => item.url)).toEqual(['/usage', '/zh/usage', '/blog/']);
  });

  it('asks about the English side of the pair, whichever side the item is', () => {
    const asked: string[] = [];
    sitemapAlternates(pair, english => {
      asked.push(english);
      return true;
    });
    expect(asked).toEqual(['usage.md', 'usage.md']);
  });
});
