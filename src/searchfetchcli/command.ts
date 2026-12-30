import { searchSettings } from '../config.js';
import type { CdpProviderOptions } from '../search/cdp.js';
import { SearchUnavailableError, type SearchProvider, type SearchResult } from '../search/types.js';
import { classifyPrivateUrl } from '../tools/_hosts.js';
import { isOffline } from '../tools/_net.js';
import { extractUrl, type ExtractOptions, type UrlExtraction } from '../tools/fetch.js';
import {
  chooseSearchBackend,
  makeSearchProvider,
  searchPrecedenceNotice,
  type SearchConfig,
} from '../tools/index.js';
import { EXIT, type FetchCliArgs, type SearchCliArgs } from './args.js';

// `reika search` and `reika fetch` (#1427): what the web tools do, with no model in the way. No
// saved copy, no per-turn budget, no untrusted-page header, no PDF: those are all for a model
// reading the result. Notices and bot checks go to stderr so stdout stays scriptable.

const MAX_RESULTS = 8;

export type SearchFetchCliIo = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  // Tests: the search settings, the provider, the route check and the extractor, instead of the
  // environment, a browser and the network.
  config?: SearchConfig;
  provider?: (cdp: CdpProviderOptions) => SearchProvider | undefined;
  offline?: () => boolean;
  extract?: (url: string, opts: ExtractOptions) => Promise<UrlExtraction>;
};

export async function runSearch(args: SearchCliArgs, io: SearchFetchCliIo): Promise<number> {
  const config = io.config ?? searchSettings();
  const notice = searchPrecedenceNotice(chooseSearchBackend(config));
  if (notice) io.stderr(`${notice}\n`);
  const provider = (io.provider ?? (cdp => makeSearchProvider(config, undefined, cdp)))({
    waitForChallenge: !args.noWait,
  });
  if (!provider) {
    io.stderr(
      'reika: no search provider is configured. Set REIKA_SEARXNG_URL, or REIKA_CDP_SEARCH=1 with ' +
        'Chrome installed.\n',
    );
    return EXIT.failed;
  }
  // Chrome's own error page has almost no links, which the provider reads as a bot check: a window
  // raised and a two-minute wait for a check that is not there.
  if ((io.offline ?? isOffline)()) {
    io.stderr('reika: search failed: this machine has no network connection\n');
    return EXIT.failed;
  }
  let raw: SearchResult[];
  // An engine whose check was raised with nobody waiting on it. An empty answer beside one is a
  // refusal, not an empty search: the provider returns the other engines' (empty) answer rather
  // than throwing, so the two are only told apart here (#236).
  let parked: string | undefined;
  try {
    raw = await provider.search(args.query, {
      maxResults: MAX_RESULTS,
      onChallenge: (state, engine) => {
        if (state === 'raised') {
          io.stderr(
            'The search engine served a bot check. Complete it in the browser window that just opened — the search resumes on its own.\n',
          );
        } else if (state === 'cleared') io.stderr('Bot check completed.\n');
        else {
          parked = engine ?? 'a search engine';
          io.stderr(
            `The search engine ${parked} is asking for a bot check, and this run did not wait for it. Complete it in the search browser's window, and later runs can use it again.\n`,
          );
        }
      },
    });
  } catch (e) {
    if (e instanceof SearchUnavailableError) {
      io.stderr(`reika: search ${e.unreachable ? 'failed' : 'blocked'}: ${e.message}\n`);
      if (e.remedy) io.stderr(`${e.remedy}\n`);
      return e.unreachable ? EXIT.failed : EXIT.refused;
    }
    io.stderr(`reika: search failed: ${(e as Error).message}\n`);
    return EXIT.failed;
  }
  // Without a URL a result cannot be cited or fetched, the same cut the `search` tool makes.
  const results = raw.filter(r => r.url && r.url.trim().length > 0);
  if (results.length === 0) {
    if (parked) {
      io.stderr(
        `reika: search blocked: nothing came back, and the ${parked} search page is showing a bot check\n`,
      );
      return EXIT.refused;
    }
    io.stderr(`reika: no results for "${args.query}"\n`);
    return EXIT.noResults;
  }
  io.stdout(
    args.json
      ? `${JSON.stringify(
          {
            query: args.query,
            results: results.map(r => ({
              title: r.title || '',
              url: r.url,
              snippet: r.snippet || '',
            })),
          },
          null,
          2,
        )}\n`
      : `${formatSearchResults(results)}\n`,
  );
  return EXIT.ok;
}

// The same shape the `search` tool hands the model: numbered, the address and snippet indented
// under the title.
export function formatSearchResults(results: SearchResult[]): string {
  return results
    .map((r, i) => `${i + 1}. ${r.title || '(no title)'}\n   ${r.url}\n   ${r.snippet || ''}`)
    .join('\n\n');
}

export async function runFetch(args: FetchCliArgs, io: SearchFetchCliIo): Promise<number> {
  // A URL on the command line is the user's when a person types it, but an agent's `reika fetch`
  // reaches its prompt, its search results and its model's invention alike — so the private-address
  // refusal is the default, and `--allow-private` is the one thing that says a human meant it.
  if (!args.allowPrivate) {
    const blocked = classifyPrivateUrl(args.url);
    if (blocked) {
      io.stderr(
        `reika: fetch refused: ${args.url} is ${blocked}, which only resolves on this machine or your LAN. Add --allow-private to fetch it.\n`,
      );
      return EXIT.refused;
    }
  }
  const extract = io.extract ?? extractUrl;
  const result = await extract(args.url, { allowPrivate: args.allowPrivate, untruncated: true });
  if (!result.ok) {
    io.stderr(`reika: fetch ${result.refused ? 'refused' : 'failed'}: ${result.error}\n`);
    if (result.refused && !args.allowPrivate && result.error.startsWith('blocked by host policy')) {
      io.stderr(
        'The host, or a redirect from it, leads to an address that only resolves on this machine or your LAN; --allow-private covers those too.\n',
      );
    }
    return result.refused ? EXIT.refused : EXIT.failed;
  }
  if (!result.content.trim()) {
    io.stderr(
      `reika: no readable text at ${args.url} (the page may be empty, or built by JavaScript)\n`,
    );
    return EXIT.noResults;
  }
  if (result.bodyCut) {
    io.stderr('reika: the page is too large to read whole; this is its start only\n');
  }
  if (args.json) {
    io.stdout(`${JSON.stringify({ url: args.url, content: result.content }, null, 2)}\n`);
  } else {
    io.stdout(result.content.endsWith('\n') ? result.content : `${result.content}\n`);
  }
  return EXIT.ok;
}
