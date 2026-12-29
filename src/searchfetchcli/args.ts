// `reika search` and `reika fetch` (#1427): web search and page text without a model, for scripts
// and for other agents that have a shell but no web tool. Apart from the command so a bad command
// line never loads the config, the extractor or a provider.

export type SearchCliArgs = {
  command: 'search';
  query: string;
  json: boolean;
  noWait: boolean;
  help: boolean;
};

export type FetchCliArgs = {
  command: 'fetch';
  url: string;
  json: boolean;
  allowPrivate: boolean;
  help: boolean;
};

export type SearchFetchCliArgs = SearchCliArgs | FetchCliArgs;

// Shared by both commands. `noResults` and `refused` are apart because a search that was turned
// away must never read as one that found nothing (#236): a script reworded and retried against a
// bot check would burn every attempt on the same wall.
export const EXIT = {
  ok: 0,
  noResults: 1,
  usage: 2,
  refused: 3,
  failed: 4,
} as const;

export const SEARCH_USAGE = `usage: reika search <query> [--json] [--no-wait]    web search results, no model

  --json         print { "query", "results": [{ "title", "url", "snippet" }] } instead of text
  --no-wait      do not wait for a bot check to be solved; fail with status 3 at once
  -h, --help     show this

Prints a numbered title, URL and snippet for each result, and nothing else. Notices go to stderr.
A bot check opens a browser window and waits up to two minutes for someone to solve it; the same
search then finishes.

Exit status: 0 results, 1 no results, 2 bad arguments, 3 blocked (a bot check, no browser, every
engine refused), 4 the search failed (no network, or SearXNG did not answer).`;

export const FETCH_USAGE = `usage: reika fetch <url> [--json] [--allow-private]   a page's text, no model

  --json           print { "url", "content" } instead of the text alone
  --allow-private  allow an address that only resolves on this machine or your LAN (loopback,
                   private ranges). Refused by default: nothing here proves a person typed the URL
  -h, --help       show this

Prints the page as readable text on stdout and nothing else. Notices go to stderr. A PDF or other
binary is refused with its type named; a saved copy, a per-turn budget and a PDF's text are the
model's fetch_url, not this.

Exit status: 0 page printed, 1 no readable text on the page, 2 bad arguments, 3 refused (a non-text page, or a private address
without --allow-private), 4 the fetch failed.`;

// Null unless the first word is one of the commands, so every other command line falls through to
// the TUI and headless parsers. Throws on what it does not know, as parseCommandLine does.
export function parseSearchFetchCliArgs(argv: string[]): SearchFetchCliArgs | null {
  if (argv[0] === 'search') return parseSearchArgs(argv.slice(1));
  if (argv[0] === 'fetch') return parseFetchArgs(argv.slice(1));
  return null;
}

function parseSearchArgs(argv: string[]): SearchCliArgs {
  const args: SearchCliArgs = {
    command: 'search',
    query: '',
    json: false,
    noWait: false,
    help: false,
  };
  const words: string[] = [];
  for (const a of argv) {
    if (a === '--json') args.json = true;
    else if (a === '--no-wait') args.noWait = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else if (a.startsWith('-')) throw new Error(`unexpected argument ${a}\n${SEARCH_USAGE}`);
    else words.push(a);
  }
  // Words rather than one quoted argument: `reika search duck duck go` is the same query.
  args.query = words.join(' ').trim();
  if (!args.help && !args.query) throw new Error(`a query is needed\n${SEARCH_USAGE}`);
  return args;
}

function parseFetchArgs(argv: string[]): FetchCliArgs {
  const args: FetchCliArgs = {
    command: 'fetch',
    url: '',
    json: false,
    allowPrivate: false,
    help: false,
  };
  for (const a of argv) {
    if (a === '--json') args.json = true;
    else if (a === '--allow-private') args.allowPrivate = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else if (a.startsWith('-') || args.url)
      throw new Error(`unexpected argument ${a}\n${FETCH_USAGE}`);
    else args.url = a;
  }
  if (args.help) return args;
  if (!args.url) throw new Error(`a URL is needed\n${FETCH_USAGE}`);
  if (!/^https?:\/\//i.test(args.url)) {
    throw new Error(`not an http(s) URL — ${args.url}\n${FETCH_USAGE}`);
  }
  return args;
}
