import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { HeadConfig, PageData, TransformContext } from 'vitepress';
import config from './config';
import { untranslatedSource } from './links';

// Which entities and social tags a page gets is decided in config.ts's `transformHead`, from the
// page's path; seo.ts only renders what it is asked for. This exercises the real config on the
// page shapes the site has, so a page that acquires or loses an entity shows up here.
const DOCS_DIR = fileURLToPath(new URL('../', import.meta.url));

const renderHead = async (relativePath: string, frontmatter: Record<string, unknown> = {}) =>
  (await config.transformHead!({
    pageData: { relativePath, frontmatter } as PageData,
    title: 'A page | Reika',
    description: 'What the page says.',
    assets: [],
  } as TransformContext)) as HeadConfig[];

// Every JSON-LD entity the head carries, a `@graph` flattened: `['TechArticle', 'BreadcrumbList']`.
const entityTypes = (head: HeadConfig[]): string[] =>
  head
    .filter(([tag, attrs]) => tag === 'script' && attrs?.type === 'application/ld+json')
    .flatMap(([, , json]) => {
      const entity = JSON.parse(json as string) as Record<string, unknown>;
      return entity['@type']
        ? [entity['@type']]
        : (entity['@graph'] as { '@type': string }[]).map(node => node['@type']);
    })
    .map(String);

// `['meta', { property: 'og:type', content: 'website' }]` → `{ 'og:type': 'website' }`, keyed by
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

const hreflangs = (head: HeadConfig[]) =>
  head
    .filter(([tag, attrs]) => tag === 'link' && attrs?.hreflang)
    .map(([, attrs]) => attrs?.hreflang);

// A zh page that only includes the English text, whichever one that is today: a stub is meant to
// be translated eventually, and the test should not name one that no longer is.
const stubName = readdirSync(`${DOCS_DIR}zh`).find(
  name => name.endsWith('.md') && untranslatedSource(`${DOCS_DIR}zh/${name}`),
);
const stub = stubName && `zh/${stubName}`;

describe('transformHead', () => {
  it('gives an English guide page its article, breadcrumb and zh alternate', async () => {
    const head = await renderHead('models.md');
    expect(entityTypes(head)).toEqual(['TechArticle', 'BreadcrumbList']);
    const tags = meta(head);
    expect(tags['og:type']).toBe('website');
    expect(tags['og:url']).toBe('https://reikacode.com/models');
    expect(tags['og:locale']).toBe('en_US');
    expect(tags['og:locale:alternate']).toBe('zh_CN');
    expect(hreflangs(head)).toEqual(['en', 'zh-CN', 'x-default']);
  });

  it('reads a translated zh page as a Chinese page of its own', async () => {
    const head = await renderHead('zh/models.md');
    expect(entityTypes(head)).toEqual(['TechArticle', 'BreadcrumbList']);
    const tags = meta(head);
    expect(tags['og:url']).toBe('https://reikacode.com/zh/models');
    expect(tags['og:locale']).toBe('zh_CN');
    expect(tags['og:locale:alternate']).toBe('en_US');
  });

  it.runIf(stub)(
    'gives a zh page that only includes the English text no entity of its own, and an English ' +
      'locale to match the English canonical it carries',
    async () => {
      const head = await renderHead(stub!);
      expect(entityTypes(head)).toEqual([]);
      const tags = meta(head);
      expect(tags['og:url']).toBe(
        `https://reikacode.com/${stub!.slice('zh/'.length, -'.md'.length)}`,
      );
      expect(tags['og:locale']).toBe('en_US');
      expect(tags['og:locale:alternate']).toBeUndefined();
      expect(hreflangs(head)).toEqual([]);
    },
  );

  it('publishes a blog post as a BlogPosting with article tags, and no breadcrumb', async () => {
    const head = await renderHead('blog/web-ui-locked-down.md', {
      title: 'Locking down a local web UI',
      date: '2026-11-19',
      summary: "Most of the work went into who can't.",
    });
    expect(entityTypes(head)).toEqual(['BlogPosting']);
    const tags = meta(head);
    expect(tags['og:type']).toBe('article');
    expect(tags['article:published_time']).toBe('2026-11-19');
    expect(tags['og:url']).toBe('https://reikacode.com/blog/web-ui-locked-down');
  });

  it('carries the site and software entities on the two landing pages only', async () => {
    expect(entityTypes(await renderHead('index.md'))).toEqual(['WebSite', 'SoftwareApplication']);
    expect(entityTypes(await renderHead('zh/index.md'))).toEqual([
      'WebSite',
      'SoftwareApplication',
    ]);
    expect(entityTypes(await renderHead('blog/index.md'))).toEqual([]);
  });
});
