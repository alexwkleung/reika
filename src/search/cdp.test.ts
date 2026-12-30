import { describe, expect, it } from 'vitest';
import { CdpSearchProvider, DATE_LINE } from './cdp.js';
import { findChrome, type BrowserHost, type TabHandle } from './_chrome.js';
import { BRAVE, DUCKDUCKGO, type SearchEngine } from './engines.js';
import type { LinkRecord } from './extract.js';
import { SearchUnavailableError } from './types.js';

type Spy = { navigated: string[]; closed: number; shown: number; hidden: number };
const spy = (): Spy => ({ navigated: [], closed: 0, shown: 0, hidden: 0 });

// The provider depends only on BrowserHost, so the flow is exercised without a browser on the
// machine running the suite — the page's answer is the thing under test. A list of values plays a
// page that changes under polling (a challenge the user then solves); the last value repeats once
// the list is spent. Keyed by engine, a host answers each engine's page from its own list.
function hostReturning(value: unknown | unknown[], s?: Spy): BrowserHost {
  return hostByEngine({ duckduckgo: value, brave: value }, s);
}

function hostByEngine(
  values: Partial<Record<SearchEngine['name'], unknown | unknown[]>>,
  s?: Spy,
): BrowserHost {
  let tabs = 0;
  const queues = new Map<string, unknown[]>();
  for (const [name, v] of Object.entries(values)) queues.set(name, Array.isArray(v) ? [...v] : [v]);
  return {
    async newTab(): Promise<TabHandle> {
      let engine = '';
      return {
        targetId: `tab-${++tabs}`,
        async navigate(url: string) {
          s?.navigated.push(url);
          engine = url.includes('duckduckgo') ? 'duckduckgo' : 'brave';
        },
        async evaluate() {
          const pages = queues.get(engine) ?? [page([])];
          const v = pages.length > 1 ? pages.shift() : pages[0];
          if (v instanceof Error) throw v;
          return v;
        },
        async show() {
          if (s) s.shown++;
        },
        async hide() {
          if (s) s.hidden++;
        },
        async close() {
          if (s) s.closed++;
        },
        async detach() {},
      };
    },
  };
}

// No pacing in the suite: probes run back to back, and the wait is long enough that a scripted
// page always gets to its last state. Timeout tests pass their own zero wait. One engine unless a
// test is about the order between them.
const fast = { challengeWaitMs: 5_000, challengePollMs: 0 };
const cdp = (host: BrowserHost, engines: SearchEngine[] = [DUCKDUCKGO]) =>
  new CdpSearchProvider(host, { ...fast, engines });
// A check nobody clears: the raise happens, the wait expires at once.
const unsolved = (host: BrowserHost, engines: SearchEngine[] = [DUCKDUCKGO]) =>
  new CdpSearchProvider(host, { challengeWaitMs: 0, challengePollMs: 0, engines });

type Result = { title: string; url: string; snippet?: string };
const link = (r: Result): LinkRecord => ({
  href: r.url,
  inner: r.title,
  text: r.title,
  visible: true,
  chrome: false,
  snippet: r.snippet ?? '',
});
// `anchors` defaults high: a results page has dozens of links, and the provider reads a near-empty
// page as an interstitial unless it carries the engine's own "nothing matched" line.
const page = (results: Result[], opts: { challenge?: boolean; anchors?: number } = {}) =>
  JSON.stringify({
    links: results.map(link),
    anchors: opts.anchors ?? 40,
    bodyText: opts.challenge ? "Verifying you're not a bot" : 'results',
  });
const challengePage = page([], { challenge: true });

const results = (n: number, host = 'docs') =>
  Array.from({ length: n }, (_, i) => ({
    title: `Result number ${i}`,
    url: `https://${host}${i}.example/page`,
  }));
const solved = [{ title: 'Docs for the thing', url: 'https://docs.example/a', snippet: 'x' }];

describe('CdpSearchProvider', () => {
  it('asks DuckDuckGo first by default — the engine whose results carry their real addresses', async () => {
    const s = spy();
    const provider = new CdpSearchProvider(hostReturning(page(results(8)), s), fast);
    await provider.search('typescript satisfies operator');
    expect(s.navigated).toHaveLength(1);
    expect(s.navigated[0]).toContain('html.duckduckgo.com/html/?q=');
    expect(s.navigated[0]).toContain('typescript%20satisfies%20operator');
  });

  it('normalizes results and marks the engine that answered', async () => {
    const provider = cdp(
      hostReturning(
        page([
          {
            title: 'libuv process docs',
            url: 'https://docs.libuv.org/en/v1.x/process.html',
            snippet: 'uv_kill',
          },
        ]),
      ),
    );
    await expect(provider.search('q')).resolves.toEqual([
      {
        title: 'libuv process docs',
        url: 'https://docs.libuv.org/en/v1.x/process.html',
        snippet: 'uv_kill',
        source: 'duckduckgo',
      },
    ]);
  });

  it('caps at maxResults', async () => {
    const provider = cdp(hostReturning(page(results(20))));
    await expect(provider.search('q', { maxResults: 5 })).resolves.toHaveLength(5);
  });

  // #1130: an engine whose page changed does not fail, it answers with one stray link. Only the
  // count tells that from a real answer, so too few results asks the next engine as well.
  describe('falling back to the next engine', () => {
    it('asks Brave when DuckDuckGo gives too few, and keeps DuckDuckGo first', async () => {
      const s = spy();
      const host = hostByEngine(
        { duckduckgo: page(results(1, 'ddg')), brave: page(results(4, 'brave')) },
        s,
      );
      const out = await cdp(host, [DUCKDUCKGO, BRAVE]).search('q');
      expect(s.navigated).toHaveLength(2);
      expect(out[0]).toMatchObject({ url: 'https://ddg0.example/page', source: 'duckduckgo' });
      expect(out.slice(1).every(r => r.source === 'brave')).toBe(true);
      expect(out).toHaveLength(5);
    });

    it('does not ask the next engine when the first answers well enough', async () => {
      const s = spy();
      const host = hostByEngine({ duckduckgo: page(results(3)), brave: page(results(8, 'b')) }, s);
      await cdp(host, [DUCKDUCKGO, BRAVE]).search('q');
      expect(s.navigated).toHaveLength(1);
    });

    it('lists a page both engines returned once', async () => {
      const shared = { title: 'The same page twice', url: 'https://same.example/x' };
      const host = hostByEngine({
        duckduckgo: page([shared]),
        brave: page([shared, ...results(2, 'b')]),
      });
      const out = await cdp(host, [DUCKDUCKGO, BRAVE]).search('q');
      expect(out.map(r => r.url)).toEqual([
        'https://same.example/x',
        'https://b0.example/page',
        'https://b1.example/page',
      ]);
    });

    it('falls back past an engine whose page failed to load', async () => {
      const host = hostByEngine({ duckduckgo: '<!doctype html>', brave: page(results(4)) });
      const out = await cdp(host, [DUCKDUCKGO, BRAVE]).search('q');
      expect(out).toHaveLength(4);
      expect(out[0].source).toBe('brave');
    });

    it('routes around a challenge another engine can answer, without raising the window', async () => {
      const s = spy();
      const host = hostByEngine({ duckduckgo: challengePage, brave: page(results(4)) }, s);
      const out = await cdp(host, [DUCKDUCKGO, BRAVE]).search('q');
      expect(out).toHaveLength(4);
      expect(s.shown).toBe(0);
    });

    it('raises the challenge when the other engines answered too little, and leads with its results', async () => {
      const s = spy();
      const host = hostByEngine(
        { duckduckgo: [challengePage, challengePage, page(solved)], brave: page(results(1, 'b')) },
        s,
      );
      const out = await cdp(host, [DUCKDUCKGO, BRAVE]).search('q');
      expect(s.shown).toBe(1);
      expect(out.map(r => r.url)).toEqual(['https://docs.example/a', 'https://b0.example/page']);
    });

    it('keeps the other engines’ results when nobody clears the check', async () => {
      const host = hostByEngine({ duckduckgo: challengePage, brave: page(results(1, 'b')) });
      const out = await unsolved(host, [DUCKDUCKGO, BRAVE]).search('q');
      expect(out.map(r => r.url)).toEqual(['https://b0.example/page']);
    });
  });

  describe('a check on one engine when another said nothing matched', () => {
    const emptyDdg = JSON.stringify({ links: [], anchors: 2, bodyText: 'No results found for q' });

    it('returns empty at once, raising the check in a tab of its own and reporting it', async () => {
      const s = spy();
      const states: string[] = [];
      const host = hostByEngine({ duckduckgo: emptyDdg, brave: challengePage }, s);
      const provider = unsolved(host, [DUCKDUCKGO, BRAVE]);
      const out = await provider.search('q', { onChallenge: (st, e) => states.push(`${st}:${e}`) });
      expect(out).toEqual([]);
      expect(s.shown).toBe(1);
      expect(states).toEqual(['pending:brave']);
      // Two search tabs closed; the third, on the check, stays.
      expect(s.closed).toBe(2);
    });

    it('raises and announces it once, however many searches hit it', async () => {
      const s = spy();
      const states: string[] = [];
      const host = hostByEngine({ duckduckgo: emptyDdg, brave: challengePage }, s);
      const provider = unsolved(host, [DUCKDUCKGO, BRAVE]);
      const onChallenge = (st: string) => states.push(st);
      await provider.search('q', { onChallenge });
      await provider.search('q', { onChallenge });
      expect(states).toEqual(['pending']);
      expect(s.shown).toBe(1);
      expect(s.closed).toBe(4);
    });

    it('closes the held tab once the check on it has been solved', async () => {
      const s = spy();
      const host = hostByEngine(
        {
          duckduckgo: [emptyDdg, page(results(4))],
          // The first pass, the held tab's own load, then what the next search finds on it.
          brave: [challengePage, challengePage, page(solved)],
        },
        s,
      );
      const provider = unsolved(host, [DUCKDUCKGO, BRAVE]);
      await provider.search('q');
      expect(s.closed).toBe(2);
      expect(await provider.search('q')).toHaveLength(4);
      expect(s.closed).toBe(4);
    });

    it('still raises the check when the first engine only came back short', async () => {
      const s = spy();
      const host = hostByEngine({ duckduckgo: page(results(1)), brave: challengePage }, s);
      await unsolved(host, [DUCKDUCKGO, BRAVE]).search('q');
      expect(s.shown).toBe(1);
    });
  });

  // #236's principle applied to this provider: a refused search must not read as an empty one, or
  // the model concludes its query was bad and rewords against a wall that refuses every variant.
  it('raises on an uncleared bot check rather than reporting an empty result set', async () => {
    const provider = unsolved(hostReturning(challengePage));
    await expect(provider.search('q')).rejects.toThrow(/bot check/);
  });

  it('raises the typed provider-level failure on a bot check, so the turn latches', async () => {
    const provider = unsolved(hostReturning(challengePage));
    const err = await provider.search('q').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SearchUnavailableError);
    expect((err as SearchUnavailableError).remedy).toMatch(/complete the check once/);
    expect((err as SearchUnavailableError).remedy).toMatch(/window is open/);
  });

  // A page that ran no script is not the provider being unavailable — the next query may load fine,
  // so this must stay an ordinary error or one bad page would mute search for the whole turn.
  it('keeps a page-level failure query-level, not provider-level', async () => {
    const provider = cdp(hostReturning('<!doctype html>'));
    const err = await provider.search('q').catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(SearchUnavailableError);
  });

  it('raises when the page ran no script at all', async () => {
    const provider = cdp(hostReturning(undefined));
    await expect(provider.search('q')).rejects.toThrow(/returned nothing/);
  });

  it('raises on unparseable output instead of silently returning nothing', async () => {
    const provider = cdp(hostReturning('<!doctype html>'));
    await expect(provider.search('q')).rejects.toThrow(/could not parse/);
  });

  it('reports a genuine zero-result search as empty, not as a failure', async () => {
    const provider = cdp(hostReturning(page([])), [DUCKDUCKGO, BRAVE]);
    await expect(provider.search('q')).resolves.toEqual([]);
  });

  // The phrase list cannot be complete — the challenge that prompted this check reads "Verifying
  // you're not a bot", which none of the obvious phrasings would have matched. So the page's shape
  // has to carry the verdict too: a results page with almost no links is an interstitial, not a miss.
  it('raises on a near-empty page even when no known challenge phrase appears', async () => {
    const provider = unsolved(hostReturning(page([], { anchors: 3 })));
    await expect(provider.search('q')).rejects.toThrow(/no result list \(3 links/);
  });

  // The page DuckDuckGo served for a real long query: 2 links, the query echoed in its one line.
  const ddgEmpty = (query: string) =>
    JSON.stringify({
      links: [],
      anchors: 2,
      bodyText: `Past Year\nNo results found for ${query}\n\nSuggestions:\n\nCheck spelling\n\nFeedback`,
    });

  it('reads DuckDuckGo\'s own "No results found" page as empty, not as a bot check', async () => {
    const s = spy();
    const provider = unsolved(hostReturning(ddgEmpty('"micro HDMI" which edge'), s));
    expect(await provider.search('q')).toEqual([]);
    expect(s.shown).toBe(0);
  });

  it("still reads it as empty when the query itself carries a check's wording", async () => {
    const provider = unsolved(hostReturning(ddgEmpty('"are you a robot" captcha page text')));
    expect(await provider.search('q')).toEqual([]);
  });

  it("reads Brave's own empty page as empty even if it were as thin as a check", async () => {
    const s = spy();
    const body = JSON.stringify({
      links: [],
      anchors: 3,
      bodyText: 'Too few matches were found\nNot many great matches came back for your search: "q"',
    });
    expect(await unsolved(hostReturning(body, s), [BRAVE]).search('q')).toEqual([]);
    expect(s.shown).toBe(0);
  });

  it('matches the wording each engine actually serves', async () => {
    for (const [engine, text] of [
      [BRAVE, "Verifying you're not a bot"],
      [
        DUCKDUCKGO,
        'Unfortunately, bots use DuckDuckGo too. Please complete the following challenge',
      ],
    ] as const) {
      const body = JSON.stringify({ links: [], anchors: 3, bodyText: text });
      await expect(unsolved(hostReturning(body), [engine]).search('q')).rejects.toThrow(
        /bot check/,
      );
    }
  });

  it('does not read a thin results page as a wall because its text carries the wording', async () => {
    const thin = JSON.stringify({
      links: results(1).map(link),
      anchors: 40,
      bodyText: 'Verifying you are not a bot with reCAPTCHA v3: unusual traffic detection',
    });
    const s = spy();
    const out = await cdp(hostReturning(thin, s)).search('recaptcha v3 unusual traffic');
    expect(out).toHaveLength(1);
    expect(s.shown).toBe(0);
  });

  it('does not read a page with results as a wall because a snippet quotes the wording', async () => {
    const quoting = JSON.stringify({
      links: results(5).map(link),
      anchors: 40,
      bodyText: 'Why do I see "unusual traffic from your computer network"?',
    });
    await expect(cdp(hostReturning(quoting)).search('q')).resolves.toHaveLength(5);
  });

  it('closes the tab when the search fails for a reason a human cannot clear', async () => {
    const s = spy();
    const provider = cdp(hostReturning('<!doctype html>', s));
    await expect(provider.search('q')).rejects.toThrow();
    expect(s.closed).toBe(1);
  });

  // #238: a bot check is a gate only a human can open, and the solve sticks on the profile. So the
  // provider surfaces the window, waits for the page to turn into results, and carries on — the
  // search that hit the check is the one that answers, and no budget is spent on a retry.
  describe('bot check recovery', () => {
    it('raises the window, waits for the check to clear, and answers the same search', async () => {
      const s = spy();
      const states: string[] = [];
      const provider = cdp(
        hostReturning([challengePage, challengePage, challengePage, page(solved), page(solved)], s),
      );
      const out = await provider.search('q', { onChallenge: st => states.push(st) });
      expect(out.map(r => r.url)).toEqual(['https://docs.example/a']);
      expect(s.shown).toBe(1);
      expect(states).toEqual(['raised', 'cleared']);
    });

    it('puts the window back down once the check has cleared', async () => {
      const s = spy();
      const provider = cdp(hostReturning([challengePage, challengePage, page(solved)], s));
      await provider.search('q');
      expect(s.hidden).toBe(1);
      // The first look, which only noted the challenge, and the tab that answered.
      expect(s.closed).toBe(2);
    });

    // `reika search --no-wait` (#1427): the check is raised for a later run, and this one fails at
    // once with the blocked error rather than waiting out the two minutes.
    it('raises the window and fails at once when it is not to wait', async () => {
      const s = spy();
      const states: string[] = [];
      const provider = new CdpSearchProvider(hostReturning(challengePage, s), {
        challengeWaitMs: 60_000,
        challengePollMs: 60_000,
        engines: [DUCKDUCKGO],
        waitForChallenge: false,
      });
      const started = Date.now();
      await expect(
        provider.search('q', { onChallenge: (st, engine) => states.push(`${st}:${engine}`) }),
      ).rejects.toThrow(/bot check/);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(s.shown).toBe(1);
      // `pending`, not `raised`: nothing is waiting on the solve, so it is left for the user.
      expect(states).toEqual(['pending:duckduckgo']);
      // Held open, like a timed-out check: closing it would take the challenge away.
      expect(s.closed).toBe(1);
    });

    it('keeps polling through a probe that fails mid-navigation', async () => {
      const s = spy();
      const provider = cdp(
        hostReturning(
          [challengePage, challengePage, undefined, '<!doctype html>', page(solved)],
          s,
        ),
      );
      await expect(provider.search('q')).resolves.toHaveLength(1);
      expect(s.shown).toBe(1);
    });

    it('treats a near-empty page as a check to raise, not a wall to report', async () => {
      const s = spy();
      const nearEmpty = page([], { anchors: 3 });
      const provider = cdp(hostReturning([nearEmpty, nearEmpty, page(solved)], s));
      await expect(provider.search('q')).resolves.toHaveLength(1);
      expect(s.shown).toBe(1);
    });

    it('fails the turn when nobody clears the check, and leaves the raised tab open', async () => {
      const s = spy();
      const states: string[] = [];
      const provider = unsolved(hostReturning(challengePage, s));
      const err = await provider
        .search('q', { onChallenge: st => states.push(st) })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SearchUnavailableError);
      expect(states).toEqual(['raised']);
      // The check is still on that tab; closing it would take it away from the user who was just
      // told to complete it, and minimizing would hide it from them. Only the first look closed.
      expect(s.closed).toBe(1);
      expect(s.hidden).toBe(0);
    });

    it('reports a wall that survives the solve as a failure, not a second challenge', async () => {
      const s = spy();
      // Challenged, solved (the probe sees results), then the reload lands on something with no
      // result list at all.
      const provider = cdp(
        hostReturning([challengePage, challengePage, page(solved), page([], { anchors: 2 })], s),
      );
      await expect(provider.search('q')).rejects.toThrow(/no result list \(2 links/);
      expect(s.shown).toBe(1);
      expect(s.closed).toBe(2);
    });

    // Parallel searches in a turn are refused together and the solve is profile-wide: one raised
    // window is what the user should get, and the other search should ride the same solve.
    it('shares one solve across concurrent searches instead of raising twice', async () => {
      const s = spy();
      let solvedAt = 0;
      const host: BrowserHost = {
        async newTab(): Promise<TabHandle> {
          let probes = 0;
          return {
            targetId: 'concurrent',
            async navigate(url: string) {
              s.navigated.push(url);
            },
            async evaluate() {
              probes++;
              return solvedAt > 0 && probes > 1 ? page(solved) : challengePage;
            },
            async show() {
              s.shown++;
              solvedAt = Date.now();
            },
            async hide() {
              s.hidden++;
            },
            async close() {
              s.closed++;
            },
            async detach() {},
          };
        },
      };
      const provider = cdp(host);
      const [a, b] = await Promise.all([provider.search('a'), provider.search('b')]);
      expect(a).toHaveLength(1);
      expect(b).toHaveLength(1);
      expect(s.shown).toBe(1);
    });
  });
});

// #1457: a run that exits leaves its challenge tab behind, and the next run — a cron job every ten
// minutes is the case that hurts — has to find it rather than raise a second window on the same
// check. The host owns the state file; what these tests pin is what the provider asks of it.
describe('a challenge tab an earlier run left open', () => {
  type Leftover = { targetId: string; engine: string; pages: unknown[] };
  function hostWith(
    leftovers: Leftover[],
    fresh: unknown,
    s: Spy,
  ): BrowserHost & { opened: () => number; forgotten: string[]; detached: number } {
    const forgotten: string[] = [];
    const state = {
      tabs: 0,
      detached: 0,
      live: leftovers.map(l => ({ ...l, pages: [...l.pages] })),
    };
    const handle = (id: string, pages: unknown[]): TabHandle => ({
      targetId: id,
      async navigate(url: string) {
        s.navigated.push(url);
      },
      async evaluate() {
        const v = pages.length > 1 ? pages.shift() : pages[0];
        if (v instanceof Error) throw v;
        return v;
      },
      async show() {
        s.shown++;
      },
      async hide() {
        s.hidden++;
      },
      async close() {
        s.closed++;
      },
      async detach() {
        state.detached++;
      },
    });
    return {
      opened: () => state.tabs,
      forgotten,
      get detached() {
        return state.detached;
      },
      async newTab(): Promise<TabHandle> {
        state.tabs++;
        return handle(`new-${state.tabs}`, [fresh]);
      },
      async parkedTabs() {
        return state.live.map(l => ({ engine: l.engine, tab: handle(l.targetId, l.pages) }));
      },
      async noteParkedTab() {},
      async forgetParkedTab(tab: TabHandle) {
        forgotten.push(tab.targetId);
      },
    };
  }

  it('reuses the tab still showing the check instead of raising another window', async () => {
    const s = spy();
    const host = hostWith(
      [{ targetId: 'old-1', engine: 'duckduckgo', pages: [challengePage] }],
      challengePage,
      s,
    );
    await expect(unsolved(host).search('q')).rejects.toThrow(/bot check/);
    // The first pass opens its own tab to find out the engine is walled; the raised check is the
    // leftover's, so only that one window exists (two tabs, one window, not two windows).
    expect(host.opened()).toBe(1);
    expect(s.shown).toBe(1);
    // Still unsolved, so the leftover stays open for the user — and recorded under this run, not
    // forgotten: only the first pass's own tab is closed.
    expect(host.forgotten).not.toContain('old-1');
    expect(s.closed).toBe(1);
  });

  it('closes the leftover once its check has been solved, and raises no window', async () => {
    const s = spy();
    const host = hostWith(
      [{ targetId: 'old-2', engine: 'duckduckgo', pages: [page(solved)] }],
      page(results(8)),
      s,
    );
    await expect(cdp(host).search('q')).resolves.toHaveLength(8);
    // The leftover goes first — it is the one that keeps Chrome from closing.
    expect(host.forgotten[0]).toBe('old-2');
    expect(s.closed).toBeGreaterThanOrEqual(1);
    expect(s.shown).toBe(0);
  });

  it('reuses a solved leftover as the tab that answers, rather than opening a fresh one', async () => {
    const s = spy();
    const host = hostWith(
      [{ targetId: 'old-3', engine: 'duckduckgo', pages: [challengePage, page(solved)] }],
      challengePage,
      s,
    );
    const out = await cdp(host).search('q');
    expect(out.map(r => r.url)).toEqual(['https://docs.example/a']);
    // One tab, the first pass's own: the raise ran in the leftover, and it answered.
    expect(host.opened()).toBe(1);
    expect(s.shown).toBe(0);
  });

  it('leaves a leftover on another engine alone, and does not reuse it', async () => {
    const s = spy();
    const host = hostWith(
      [{ targetId: 'old-4', engine: 'brave', pages: [challengePage] }],
      page(results(8)),
      s,
    );
    await cdp(host).search('q');
    expect(host.forgotten).not.toContain('old-4');
    expect(s.closed).toBe(1);
    expect(host.detached).toBeGreaterThan(0);
    expect(s.navigated[0]).toContain('duckduckgo');
  });

  it('raises a window as before when there is no leftover to reuse', async () => {
    const s = spy();
    const host = hostWith([], challengePage, s);
    await expect(unsolved(host).search('q')).rejects.toThrow(/bot check/);
    // Both passes open their own tab, as before: nothing is left over to share.
    expect(host.opened()).toBe(2);
    expect(s.shown).toBe(1);
  });

  // The record the exiting run leaves behind when it had to give up on a check: the next run reads
  // it back rather than starting from nothing.
  it('records the tab it left open so the next run can find it', async () => {
    const s = spy();
    const noted: string[] = [];
    const base = hostReturning(challengePage, s);
    const host: BrowserHost = {
      ...base,
      async noteParkedTab(tab, engine) {
        noted.push(`${tab.targetId}:${engine}`);
      },
    };
    await expect(unsolved(host).search('q')).rejects.toThrow(/bot check/);
    expect(noted).toEqual(['tab-2:duckduckgo']);
  });

  it('neither reloads nor raises a leftover still on its check when nobody waits', async () => {
    const s = spy();
    const states: string[] = [];
    const host = hostWith(
      [{ targetId: 'old-nowait', engine: 'duckduckgo', pages: [challengePage] }],
      challengePage,
      s,
    );
    const provider = new CdpSearchProvider(host, {
      ...fast,
      engines: [DUCKDUCKGO],
      waitForChallenge: false,
    });
    await expect(
      provider.search('q', { onChallenge: state => states.push(state) }),
    ).rejects.toThrow(/bot check/);
    expect(states).toEqual(['pending']);
    // The one navigation is the first pass's own tab.
    expect(s.navigated).toHaveLength(1);
    expect(s.shown).toBe(0);
    expect(host.forgotten).not.toContain('old-nowait');
  });

  it('gives a leftover to one of two parallel searches, and closes it under neither', async () => {
    const s = spy();
    const host = hostWith(
      [{ targetId: 'old-shared', engine: 'duckduckgo', pages: [challengePage] }],
      challengePage,
      s,
    );
    const provider = unsolved(host);
    await Promise.allSettled([provider.search('a'), provider.search('b')]);
    // A tab per first pass, and one more for the search that did not get the leftover.
    expect(host.opened()).toBe(3);
    expect(host.forgotten).not.toContain('old-shared');
  });
});

// #1460: a check that times out on a search in this session — the two-minute wait, or `--no-wait` —
// leaves its tab raised under this session's own pid, which the state file's live-pid rule hides
// from every search that follows within the session. The per-turn latch makes the second one a
// later turn's search, so without this each turn stacked another raised window and an open tab
// kept the browser from its idle shutdown.
describe('a check tab this session left open (#1460)', () => {
  type TabRecord = {
    targetId: string;
    navigated: string[];
    closed: boolean;
    detached: boolean;
    shown: number;
  };
  // Each tab's page is whatever `screen` says when it is read, so a test can solve a check between
  // two searches. `onNewTab` fires after a tab is made, before anything is loaded into it.
  function sessionHost(screen: (tab: number) => unknown, onNewTab?: () => void) {
    const tabs: TabRecord[] = [];
    const noted: string[] = [];
    const host: BrowserHost = {
      async newTab(): Promise<TabHandle> {
        const n = tabs.length + 1;
        const record: TabRecord = {
          targetId: `own-${n}`,
          navigated: [],
          closed: false,
          detached: false,
          shown: 0,
        };
        tabs.push(record);
        onNewTab?.();
        return {
          targetId: record.targetId,
          async navigate(url: string) {
            record.navigated.push(url);
          },
          async evaluate() {
            const v = screen(n);
            if (v instanceof Error) throw v;
            return v;
          },
          async show() {
            record.shown++;
          },
          async hide() {},
          async close() {
            record.closed = true;
          },
          async detach() {
            record.detached = true;
          },
        };
      },
      async noteParkedTab(tab, engine) {
        noted.push(`${tab.targetId}:${engine}`);
      },
      async forgetParkedTab() {},
    };
    return { host, tabs, noted };
  }
  const open = (tabs: TabRecord[]) => tabs.filter(t => !t.closed && !t.detached);

  it('reuses the tab the first timed-out search raised instead of raising another', async () => {
    const { host, tabs } = sessionHost(() => challengePage);
    const provider = unsolved(host);
    await expect(provider.search('a')).rejects.toThrow(/bot check/);
    await expect(provider.search('b')).rejects.toThrow(/bot check/);
    // A tab per first pass, and one tab for both raises: the second search put its check in the
    // tab the first left up rather than beside it.
    expect(tabs.map(t => t.targetId)).toEqual(['own-1', 'own-2', 'own-3']);
    expect(open(tabs).map(t => t.targetId)).toEqual(['own-2']);
  });

  it('closes the tab on the next search once the check on it has been solved', async () => {
    let solvedNow = false;
    const { host, tabs } = sessionHost(() => (solvedNow ? page(results(8)) : challengePage));
    const provider = unsolved(host);
    await expect(provider.search('a')).rejects.toThrow(/bot check/);
    const raised = tabs[1];
    expect(raised.closed).toBe(false);
    solvedNow = true;
    await expect(provider.search('b')).resolves.toHaveLength(8);
    // Closed, not reloaded: nothing was left up to come back for once the check was answered.
    expect(raised.closed).toBe(true);
    expect(raised.navigated).toHaveLength(1);
  });

  it('leaves a tab a parallel search is waiting on alone, and does not reload it', async () => {
    let solvedNow = false;
    // Armed when the second search starts waiting; disarmed as soon as the parallel one opens its
    // own tab, so only that search's sweep sees the check as solved.
    const { host, tabs } = sessionHost(
      () => (solvedNow ? page(solved) : challengePage),
      () => {
        solvedNow = false;
      },
    );
    const provider = new CdpSearchProvider(host, {
      challengeWaitMs: 120,
      challengePollMs: 20,
      engines: [DUCKDUCKGO],
    });
    await expect(provider.search('a')).rejects.toThrow(/bot check/);
    let parallel: Promise<unknown> | undefined;
    const waiting = provider.search('b', {
      onChallenge: state => {
        if (state !== 'raised' || parallel) return;
        // The user answers the check on the raised tab while the search is still waiting on it.
        solvedNow = true;
        parallel = provider.search('c').catch((e: unknown) => e);
      },
    });
    await expect(waiting).rejects.toThrow(/bot check/);
    await expect(parallel).resolves.toBeInstanceOf(SearchUnavailableError);
    // The one raised tab is still there, never navigated again, and the parallel search's own
    // tabs are closed: it neither closed nor reloaded the tab the other was waiting on.
    expect(open(tabs).map(t => t.targetId)).toEqual(['own-2']);
    expect(tabs[1].navigated).toHaveLength(1);
    expect(tabs.slice(2).every(t => t.closed)).toBe(true);
  });

  it('does not close a tab a parallel search took up while the sweep was probing it', async () => {
    let probes = 0;
    let sweeping = false;
    let finishProbe = (_page: string) => {};
    let parallel: Promise<unknown> | undefined;
    const { host, tabs } = sessionHost(tab => {
      if (tab === 2 && sweeping && ++probes === 1)
        return new Promise(resolve => {
          finishProbe = resolve;
        });
      // The second search is past its own sweep here, on its first pass over the engines.
      if (tab === 3 && !sweeping) {
        sweeping = true;
        parallel = provider.search('c').catch((e: unknown) => e);
      }
      return challengePage;
    });
    const provider = new CdpSearchProvider(host, {
      challengeWaitMs: 60,
      challengePollMs: 10,
      engines: [DUCKDUCKGO],
    });
    await expect(provider.search('a')).rejects.toThrow(/bot check/);
    let closedUnderneath: boolean | undefined;
    const second = provider.search('b', {
      onChallenge: () => {
        finishProbe(page(solved));
        setTimeout(() => {
          closedUnderneath = tabs[1].closed;
        }, 20);
      },
    });
    await expect(second).rejects.toThrow(/bot check/);
    await parallel;
    expect(probes).toBeGreaterThan(1);
    expect(closedUnderneath).toBe(false);
  });

  // DuckDuckGo behind a check while Brave says nothing matched: the check is raised, not waited on.
  const besideAnEmptyBrave = (tabs: () => TabRecord[]) => (tab: number) =>
    tabs()[tab - 1].navigated.at(-1)?.includes('duckduckgo')
      ? challengePage
      : JSON.stringify({
          links: [],
          anchors: 2,
          bodyText: 'Not many great matches came back for your search',
        });

  it('keeps one tab when two parallel searches raise the same check', async () => {
    const { host, tabs } = sessionHost(n => besideAnEmptyBrave(() => tabs)(n));
    const provider = unsolved(host, [DUCKDUCKGO, BRAVE]);
    await Promise.all([provider.search('a'), provider.search('b')]);
    expect(open(tabs)).toHaveLength(1);
    expect(tabs.filter(t => t.detached)).toHaveLength(0);
    expect(tabs.reduce((n, t) => n + t.shown, 0)).toBe(1);
  });

  it('raises no second tab beside the one a parallel search is waiting on', async () => {
    let braveIsEmpty = false;
    const { host, tabs } = sessionHost(n =>
      braveIsEmpty || tabs[n - 1].navigated.at(-1)?.includes('duckduckgo')
        ? besideAnEmptyBrave(() => tabs)(n)
        : page(results(1)),
    );
    const provider = new CdpSearchProvider(host, {
      challengeWaitMs: 60,
      challengePollMs: 10,
      engines: [DUCKDUCKGO, BRAVE],
    });
    let parallel: Promise<unknown> | undefined;
    await provider.search('a', {
      onChallenge: () => {
        braveIsEmpty = true;
        parallel ??= provider.search('b');
      },
    });
    await expect(parallel).resolves.toEqual([]);
    expect(tabs.reduce((n, t) => n + t.shown, 0)).toBe(1);
    expect(tabs.filter(t => !t.closed)).toHaveLength(1);
  });

  it('opens a fresh tab when the one it would reuse was just closed by the user', async () => {
    let userClosed = false;
    const { host, tabs } = sessionHost(
      tab => (tab === 2 && userClosed ? new Error('CDP connection closed') : challengePage),
      () => {
        // The second search has swept the tab by the time it opens its own.
        if (tabs.length === 3) userClosed = true;
      },
    );
    const provider = unsolved(host);
    await expect(provider.search('a')).rejects.toThrow(/bot check/);
    await expect(provider.search('b')).rejects.toThrow(/bot check/);
    expect(tabs[1].navigated).toHaveLength(1);
    expect(tabs[3].shown).toBe(1);
    expect(open(tabs).map(t => t.targetId)).toEqual(['own-4']);
  });
});

describe('a page that failed to load (#1457)', () => {
  it('fails the search instead of reading the error page as a bot check', async () => {
    const s = spy();
    const host = hostReturning(page(results(8)), s);
    const base = host.newTab.bind(host);
    const failing: BrowserHost = {
      async newTab() {
        const tab = await base();
        return {
          ...tab,
          async navigate() {
            throw new Error('the search page did not load (net::ERR_INTERNET_DISCONNECTED)');
          },
        };
      },
    };
    const err = await cdp(failing)
      .search('q')
      .catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/did not load/);
    expect(err).not.toBeInstanceOf(SearchUnavailableError);
    expect(s.shown).toBe(0);
  });
});

describe('findChrome', () => {
  it('prefers REIKA_CHROME_PATH over the well-known locations', () => {
    expect(findChrome({ REIKA_CHROME_PATH: '/opt/my-chrome' } as NodeJS.ProcessEnv)).toBe(
      '/opt/my-chrome',
    );
  });

  it('ignores a blank override rather than trying to exec whitespace', () => {
    expect(findChrome({ REIKA_CHROME_PATH: '   ' } as NodeJS.ProcessEnv)).not.toBe('   ');
  });
});

describe('DATE_LINE', () => {
  it('matches the date lines Brave ends some result anchors with', () => {
    for (const l of ['May 8, 2026', 'April 1, 2026', 'Sept. 3, 2025', '3 days ago', '1 year ago'])
      expect(DATE_LINE.test(l), l).toBe(true);
  });

  it('leaves titles that merely contain a date or a month', () => {
    for (const l of [
      'Release notes for May 8, 2026 update',
      'March of the Penguins review',
      'GitHub - kepano/defuddle: Get the main content of any page as Markdown.',
    ])
      expect(DATE_LINE.test(l), l).toBe(false);
  });
});
