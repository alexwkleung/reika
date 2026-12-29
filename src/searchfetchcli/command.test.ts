import { afterEach, describe, expect, it, vi } from 'vitest';
import { CdpSearchProvider, type CdpProviderOptions } from '../search/cdp.js';
import { DUCKDUCKGO } from '../search/engines.js';
import type { BrowserHost, TabHandle } from '../search/_chrome.js';
import { SearchUnavailableError, type SearchProvider, type SearchResult } from '../search/types.js';
import type { UrlExtraction } from '../tools/fetch.js';
import { EXIT, type FetchCliArgs, type SearchCliArgs } from './args.js';
import { runFetch, runSearch, type SearchFetchCliIo } from './command.js';

const originalFetch = globalThis.fetch;
const originalModel = process.env.REIKA_MODEL;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  if (originalModel === undefined) delete process.env.REIKA_MODEL;
  else process.env.REIKA_MODEL = originalModel;
});

function io(over: Partial<SearchFetchCliIo> = {}) {
  const out = { stdout: '', stderr: '' };
  const ret: SearchFetchCliIo = {
    stdout: text => (out.stdout += text),
    stderr: text => (out.stderr += text),
    offline: () => false,
    ...over,
  };
  return { io: ret, out };
}

const searchArgs = (over: Partial<SearchCliArgs> = {}): SearchCliArgs => ({
  command: 'search',
  query: 'cargo audit',
  json: false,
  noWait: false,
  help: false,
  ...over,
});

const fetchArgs = (over: Partial<FetchCliArgs> = {}): FetchCliArgs => ({
  command: 'fetch',
  url: 'https://example.com/a',
  json: false,
  allowPrivate: false,
  help: false,
  ...over,
});

const RESULTS: SearchResult[] = [
  { title: 'RustSec advisory', url: 'https://rustsec.org/advisories', snippet: 'audit database' },
  { title: '', url: 'https://example.com/no-title', snippet: '' },
];

const providerOf =
  (impl: SearchProvider): SearchFetchCliIo['provider'] =>
  () =>
    impl;

describe('reika search', () => {
  it('prints numbered results as text, and nothing on stderr', async () => {
    const { io: o, out } = io({ provider: providerOf({ search: async () => RESULTS }) });
    expect(await runSearch(searchArgs(), o)).toBe(EXIT.ok);
    expect(out.stdout).toBe(
      '1. RustSec advisory\n   https://rustsec.org/advisories\n   audit database\n\n' +
        '2. (no title)\n   https://example.com/no-title\n   \n',
    );
    expect(out.stderr).toBe('');
  });

  it('prints the same set as JSON under --json', async () => {
    const { io: o, out } = io({ provider: providerOf({ search: async () => RESULTS }) });
    expect(await runSearch(searchArgs({ json: true }), o)).toBe(EXIT.ok);
    expect(JSON.parse(out.stdout)).toEqual({
      query: 'cargo audit',
      results: [
        {
          title: 'RustSec advisory',
          url: 'https://rustsec.org/advisories',
          snippet: 'audit database',
        },
        { title: '', url: 'https://example.com/no-title', snippet: '' },
      ],
    });
  });

  it('asks for 8 results, as the tool does', async () => {
    const search = vi.fn(async () => RESULTS);
    const { io: o } = io({ provider: providerOf({ search }) });
    await runSearch(searchArgs(), o);
    expect(search).toHaveBeenCalledWith('cargo audit', expect.objectContaining({ maxResults: 8 }));
  });

  // #236: a search that was turned away must not read as one that found nothing.
  it('exits 1, not 3, when the engine answered with no results', async () => {
    const { io: o, out } = io({ provider: providerOf({ search: async () => [] }) });
    expect(await runSearch(searchArgs(), o)).toBe(EXIT.noResults);
    expect(out.stdout).toBe('');
    expect(out.stderr).toContain('no results for "cargo audit"');
  });

  // The provider returns the other engine's empty answer beside a check nobody waited on, so an
  // empty result set next to one is a refusal (#236), not a query that matched nothing.
  it('exits 3 when a bot check was raised and nothing came back', async () => {
    const { io: o, out } = io({
      provider: providerOf({
        search: async (_q, opts) => {
          opts?.onChallenge?.('pending', 'brave');
          return [];
        },
      }),
    });
    expect(await runSearch(searchArgs(), o)).toBe(EXIT.refused);
    expect(out.stdout).toBe('');
    expect(out.stderr).toMatch(/search blocked: nothing came back, and the brave search page/);
  });

  it('drops results with no URL, and reads that as no results too', async () => {
    const { io: o, out } = io({
      provider: providerOf({ search: async () => [{ title: 'x', url: '  ', snippet: '' }] }),
    });
    expect(await runSearch(searchArgs(), o)).toBe(EXIT.noResults);
    expect(out.stdout).toBe('');
  });

  it('exits 3 when the provider is blocked, with the remedy on stderr', async () => {
    const { io: o, out } = io({
      provider: providerOf({
        search: async () => {
          throw new SearchUnavailableError(
            'the duckduckgo page served a bot check',
            'Install Chrome',
          );
        },
      }),
    });
    expect(await runSearch(searchArgs(), o)).toBe(EXIT.refused);
    expect(out.stderr).toContain('search blocked: the duckduckgo page served a bot check');
    expect(out.stderr).toContain('Install Chrome');
    expect(out.stdout).toBe('');
  });

  it('exits 4, not 3, when the provider could not be reached at all', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed')) as typeof fetch;
    const { io: o, out } = io({
      config: { cdpSearch: 'off', searxngUrl: 'http://localhost:8888' },
    });
    expect(await runSearch(searchArgs(), o)).toBe(EXIT.failed);
    expect(out.stderr).toContain('search failed: SearXNG at http://localhost:8888');
  });

  it('exits 4 with no network, without asking the provider', async () => {
    const search = vi.fn(async () => RESULTS);
    const { io: o, out } = io({ provider: providerOf({ search }), offline: () => true });
    expect(await runSearch(searchArgs(), o)).toBe(EXIT.failed);
    expect(out.stderr).toContain('no network connection');
    expect(search).not.toHaveBeenCalled();
  });

  it('exits 4 when the search itself fails', async () => {
    const { io: o, out } = io({
      provider: providerOf({
        search: async () => {
          throw new Error('ECONNRESET');
        },
      }),
    });
    expect(await runSearch(searchArgs(), o)).toBe(EXIT.failed);
    expect(out.stderr).toContain('search failed: ECONNRESET');
  });

  it('says what to configure when no provider is available', async () => {
    const { io: o, out } = io({ config: { cdpSearch: 'off' } });
    expect(await runSearch(searchArgs(), o)).toBe(EXIT.failed);
    expect(out.stderr).toContain('no search provider is configured');
    expect(out.stderr).toContain('REIKA_SEARXNG_URL');
    expect(out.stderr).not.toContain('REIKA_MODEL');
  });

  it('names the engine that won when SearXNG is shadowed by CDP', async () => {
    const { io: o, out } = io({
      config: { cdpSearch: 'on', searxngUrl: 'http://localhost:8888' },
      provider: providerOf({ search: async () => RESULTS }),
    });
    expect(await runSearch(searchArgs(), o)).toBe(EXIT.ok);
    expect(out.stderr).toContain('takes precedence over REIKA_SEARXNG_URL');
  });

  it('runs with no REIKA_MODEL set', async () => {
    delete process.env.REIKA_MODEL;
    const { io: o, out } = io({
      config: { cdpSearch: 'off' },
      provider: providerOf({ search: async () => RESULTS }),
    });
    expect(await runSearch(searchArgs(), o)).toBe(EXIT.ok);
    expect(out.stdout).toContain('rustsec.org');
  });
});

// A page that answers from a queue of collected pages, the way `search/cdp.test.ts` drives the
// provider without a browser on the machine running the suite.
function fakeHost(pages: string[], seen: { shown: number; hidden: number }): BrowserHost {
  const queue = [...pages];
  return {
    async newTab(): Promise<TabHandle> {
      return {
        targetId: 'tab',
        async navigate() {},
        async evaluate() {
          return queue.length > 1 ? queue.shift() : queue[0];
        },
        async show() {
          seen.shown++;
        },
        async hide() {
          seen.hidden++;
        },
        async close() {},
        async detach() {},
      };
    },
  };
}

const challengePage = JSON.stringify({
  links: [],
  anchors: 3,
  bodyText: "Verifying you're not a bot",
});
const resultsPage = JSON.stringify({
  links: [
    {
      href: 'https://docs.example/a',
      inner: 'Docs for the thing',
      text: 'Docs for the thing',
      visible: true,
      chrome: false,
      snippet: 'snippet text',
    },
  ],
  anchors: 40,
  bodyText: 'results',
});

const cdpProvider =
  (pages: string[], seen = { shown: 0, hidden: 0 }) =>
  (cdp: CdpProviderOptions): SearchProvider =>
    new CdpSearchProvider(fakeHost(pages, seen), {
      ...cdp,
      challengeWaitMs: 50,
      challengePollMs: 0,
      engines: [DUCKDUCKGO],
    });

describe('reika search — bot checks', () => {
  it('waits for the check by default, then finishes the same search', async () => {
    // One queue across tabs: the first tab is challenged, the second tab's page is polled until the
    // check clears, and the same query then reads its results.
    const { io: o, out } = io({
      provider: cdpProvider([
        challengePage,
        challengePage,
        challengePage,
        resultsPage,
        resultsPage,
      ]),
    });
    expect(await runSearch(searchArgs(), o)).toBe(EXIT.ok);
    expect(out.stdout).toContain('Docs for the thing');
    expect(out.stderr).toContain('bot check');
    expect(out.stderr).toContain('Bot check completed');
  });

  it('fails at once with the blocked code under --no-wait', async () => {
    const seen = { shown: 0, hidden: 0 };
    const { io: o, out } = io({ provider: cdpProvider([challengePage, challengePage], seen) });
    expect(await runSearch(searchArgs({ noWait: true }), o)).toBe(EXIT.refused);
    expect(out.stdout).toBe('');
    expect(out.stderr).toContain('did not wait');
    // The window is raised so the check can still be cleared, but nothing polls for a solve.
    expect(seen.shown).toBe(1);
    expect(seen.hidden).toBe(0);
  });

  it('passes the wait setting through to the provider, and nothing else', async () => {
    const seen: CdpProviderOptions[] = [];
    const provider = (cdp: CdpProviderOptions) => {
      seen.push(cdp);
      return { search: async () => RESULTS } as SearchProvider;
    };
    const { io: waiting } = io({ provider });
    await runSearch(searchArgs(), waiting);
    const { io: notWaiting } = io({ provider });
    await runSearch(searchArgs({ noWait: true }), notWaiting);
    expect(seen).toEqual([{ waitForChallenge: true }, { waitForChallenge: false }]);
  });
});

describe('reika fetch', () => {
  const page = (content: string): UrlExtraction => ({
    ok: true,
    content,
    extractedChars: content.length,
  });

  it('prints the page text and nothing else', async () => {
    const { io: o, out } = io({ extract: async () => page('# Title\n\nThe body.') });
    expect(await runFetch(fetchArgs(), o)).toBe(EXIT.ok);
    expect(out.stdout).toBe('# Title\n\nThe body.\n');
    expect(out.stderr).toBe('');
  });

  it('prints { url, content } under --json', async () => {
    const { io: o, out } = io({ extract: async () => page('# Title') });
    expect(await runFetch(fetchArgs({ json: true }), o)).toBe(EXIT.ok);
    expect(JSON.parse(out.stdout)).toEqual({ url: 'https://example.com/a', content: '# Title' });
  });

  it('asks for the whole page, and never for a PDF', async () => {
    const extract = vi.fn(async () => page('text'));
    const { io: o } = io({ extract });
    await runFetch(fetchArgs(), o);
    expect(extract).toHaveBeenCalledWith('https://example.com/a', {
      allowPrivate: false,
      untruncated: true,
    });
  });

  it('prints a page past the model-sized cap whole', async () => {
    const body = 'x'.repeat(200_000);
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(body, { headers: { 'content-type': 'text/plain' } }),
      ) as unknown as typeof fetch;
    const { io: o, out } = io();
    expect(await runFetch(fetchArgs(), o)).toBe(EXIT.ok);
    expect(out.stdout).toBe(`${body}\n`);
  });

  it('says on stderr when only the start of the page was read', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(
        new Response('x'.repeat(6 * 1024 * 1024), { headers: { 'content-type': 'text/plain' } }),
      ) as unknown as typeof fetch;
    const { io: o, out } = io();
    expect(await runFetch(fetchArgs(), o)).toBe(EXIT.ok);
    expect(out.stderr).toContain('its start only');
  });

  it('exits 1 on a page with no readable text, and prints nothing', async () => {
    const { io: o, out } = io({ extract: async () => page(' \n') });
    expect(await runFetch(fetchArgs({ json: true }), o)).toBe(EXIT.noResults);
    expect(out.stdout).toBe('');
    expect(out.stderr).toContain('no readable text');
  });

  it('refuses a public name that resolves to a private address, naming the flag', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(
      new TypeError('fetch failed', {
        cause: Object.assign(
          new Error('blocked by host policy: dev.example.com resolves to 127.0.0.1, loopback'),
          { code: 'EREIKA_PRIVATE_ADDRESS' },
        ),
      }),
    ) as unknown as typeof fetch;
    const { io: o, out } = io();
    expect(await runFetch(fetchArgs({ url: 'https://dev.example.com/' }), o)).toBe(EXIT.refused);
    expect(out.stderr).toContain('--allow-private');
  });

  it('exits 4 when the fetch fails', async () => {
    const { io: o, out } = io({
      extract: async () => ({ ok: false, reached: false, error: 'ENOTFOUND', code: 'ENOTFOUND' }),
    });
    expect(await runFetch(fetchArgs(), o)).toBe(EXIT.failed);
    expect(out.stderr).toContain('fetch failed: ENOTFOUND');
    expect(out.stdout).toBe('');
  });

  it('refuses a private address unless --allow-private, before any request', async () => {
    const extract = vi.fn(async () => page('local'));
    const { io: o, out } = io({ extract });
    expect(await runFetch(fetchArgs({ url: 'http://127.0.0.1:8080/' }), o)).toBe(EXIT.refused);
    expect(out.stderr).toContain('--allow-private');
    expect(extract).not.toHaveBeenCalled();

    const { io: allowed, out: out2 } = io({ extract });
    expect(
      await runFetch(fetchArgs({ url: 'http://127.0.0.1:8080/', allowPrivate: true }), allowed),
    ).toBe(EXIT.ok);
    expect(extract).toHaveBeenCalledWith('http://127.0.0.1:8080/', {
      allowPrivate: true,
      untruncated: true,
    });
    expect(out2.stdout).toBe('local\n');
  });

  it('refuses a redirect to a private address with the refused code', async () => {
    const { io: o, out } = io({
      extract: async () => ({
        ok: false,
        reached: false,
        error: 'blocked by host policy: loopback (127.0.0.0/8) (redirected to http://127.0.0.1/)',
        refused: true,
      }),
    });
    expect(await runFetch(fetchArgs(), o)).toBe(EXIT.refused);
    expect(out.stderr).toContain('fetch refused');
    expect(out.stderr).toContain('--allow-private covers those too');
  });

  it('refuses a PDF, naming its type', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { get: (h: string) => (h === 'content-type' ? 'application/pdf' : null) },
      body: { cancel: async () => {} },
    }) as unknown as typeof fetch;
    const { io: o, out } = io();
    expect(await runFetch(fetchArgs({ url: 'https://example.com/doc.pdf' }), o)).toBe(EXIT.refused);
    expect(out.stderr).toContain('fetch refused');
    expect(out.stderr).toContain('application/pdf');
    expect(out.stdout).toBe('');
  });

  it('runs with no REIKA_MODEL set', async () => {
    delete process.env.REIKA_MODEL;
    const { io: o, out } = io({ extract: async () => page('text without a model') });
    expect(await runFetch(fetchArgs(), o)).toBe(EXIT.ok);
    expect(out.stdout).toBe('text without a model\n');
  });
});
