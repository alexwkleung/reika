import { exfiltrationRisk } from './_exfil.js';
import { lookup } from 'node:dns/promises';
import type { ToolContext } from '../types.js';
import { classifyPrivateHost, classifyPrivateUrl } from './_hosts.js';
import { extractUrl, type UrlExtraction } from './fetch.js';

// Local models sometimes write a plausible-looking URL into code or a comment — an API endpoint, a
// docs link, a `fetch()` target — that is subtly wrong or wholly invented. Unlike a hallucinated
// symbol (typecheck / groundcheck catch those) a bad URL fails silently: it survives the edit and
// only breaks at runtime. This grounds any http(s) URL a write/edit introduces by fetching it on the
// model's behalf — confirming the real ones with a short snippet and flagging the ones that don't
// resolve — so the model fixes a dead link instead of shipping it. Harness-driven and deterministic,
// mirroring tools/_deps.ts. Gated behind REIKA_URL_GROUNDING so it can be A/B'd; strict no-op when
// off or when the change names no URL.

// Cap URLs grounded per call so one change pasting a wall of links can't fan out a wall of fetches.
const MAX_URLS = 2;
// Grounding never takes the last fetch slots of a turn: the model's own fetch_url calls are the
// ones someone asked for, and grounding spending them first starved those calls without a word.
const FETCH_SLOTS_KEPT_FOR_MODEL = 2;
// How many eligible URLs get a DNS check per call. Bounded because a change naming a wall of links
// would otherwise cost a wall of lookups, and only MAX_URLS of them can be grounded anyway.
const MAX_HOST_LOOKUPS = 8;
// A lookup that has not answered by now is treated as public and left to the fetch, which then
// reports it on its own terms (unverified when offline). Two seconds against the fetch's fifteen.
const HOST_LOOKUP_TIMEOUT_MS = 2000;
// Tight per-URL snippet cap. The grounder confirms "this resolves and is roughly X", NOT "read me
// the page" — a small-context model can't afford a 64KB dump on every edit, and the window-physics
// cost would swamp the grounding value. The model can call `fetch_url` for the full content when it
// actually needs to read the page.
const MAX_SNIPPET_CHARS = 600;

// Bare http(s) URLs. The negated class stops at whitespace, quotes, backticks, angle brackets, and
// parens (markdown-link and code-string delimiters); trailing sentence punctuation is trimmed
// separately below. A URL that legitimately ends in such a char is rare enough to accept the miss —
// the one-directional bias mirrors groundcheck: a skipped URL is silent, a mangled one is noise.
const URL_RE = /\bhttps?:\/\/[^\s'"`<>()]+/g;

export function extractUrls(source: string): string[] {
  const urls = new Set<string>();
  for (const m of source.matchAll(URL_RE)) {
    const url = m[0].replace(/[.,;:!?]+$/, '');
    // A URL carrying a template-literal interpolation (`https://api/${id}`) is not a literal
    // address — fetching it verbatim just 404s and emits a false ✗. Skip it; literal URLs around it
    // still ground. One-directional like the rest of this module: a skipped URL is silent, a
    // mangled fetch is noise.
    if (url.includes('${')) continue;
    // Prose like `https://…` matches the pattern but names no host; fetched, it reports
    // `Invalid URL` as a link the model wrote. Seen in saved sessions after every other guard.
    if (!URL.canParse(url)) continue;
    if (url.length > 'https://'.length) urls.add(url);
  }
  return [...urls];
}

// A host with no dot cannot be a public address: it is a hosts-file or mDNS name, or a fixture
// (`http://vision:8081/v1` in a config test). Fetching it fails DNS every time, and with nothing else
// in the batch to prove connectivity the note then tells the model "the network may be down" — false
// on a machine that is online, and a reason for it to skip fetch_url/search. Observed three times in
// one session, one per turn, on the same fixture host. Silence is the honest report, as for a
// private address. `localhost` is already caught by classifyPrivateUrl; this is its bare cousins.
export function isDotlessHost(url: string): boolean {
  try {
    return !new URL(url).hostname.includes('.');
  } catch {
    return false;
  }
}

// Grounding sends a GET nobody asked for, so a URL whose request would carry a secret is never
// grounded: userinfo, a secret-named query parameter (normalized, so `api_key`, `X-Amz-Signature`
// and `access-token` all match), or a capability URL whose path IS the secret (a webhook). Skipped
// silently like a private address: the fetch would have sent the secret to a server, and the
// receipt would have printed it into the scrollback.
const SECRET_PARAM =
  /token|secret|signature|passw|apikey|accesskey|credential|session|jwt|^(key|sig|auth|code|pwd)$/;
const CAPABILITY_URL =
  /^https?:\/\/(hooks\.slack\.com\/|(discord|discordapp)\.com\/api\/webhooks\/|[^/?#]*\.webhook\.office\.com\/|outlook\.office\.com\/webhook\/)/i;

export function carriesSecret(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return true;
  if (CAPABILITY_URL.test(url)) return true;
  for (const name of parsed.searchParams.keys()) {
    if (SECRET_PARAM.test(name.toLowerCase().replace(/[-_]/g, ''))) return true;
  }
  return false;
}

// Suffixes that are internal by convention or reserved never to resolve publicly (RFC 2606, 6761,
// 8375). A corporate `jira.acme.internal` is reachable only on the user's network, and a fetch to
// `api.example.test` fails DNS and would be flagged as an invented link — neither is ours to check.
const INTERNAL_SUFFIX =
  /\.(internal|intranet|corp|lan|home|home\.arpa|localdomain|private|test|example|invalid)$/;

export function isInternalName(url: string): boolean {
  try {
    return INTERNAL_SUFFIX.test(new URL(url).hostname.toLowerCase().replace(/\.$/, ''));
  } catch {
    return false;
  }
}

// A dotted public-looking name can still point inside the network (split-horizon corporate DNS,
// `grafana.acme.com` → 10.x). classifyPrivateUrl sees the name only, so the grounder resolves it
// and skips any host with a private address. A failed or slow lookup counts as public: the fetch
// that follows fails or answers on its own terms, which is what grounding reported before this.
export async function resolvesPrivate(url: string): Promise<boolean> {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), HOST_LOOKUP_TIMEOUT_MS);
    timer.unref();
  });
  try {
    const addresses = await Promise.race([lookup(host, { all: true }), timeout]);
    return addresses?.some(a => classifyPrivateHost(a.address) !== undefined) ?? false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// A URL introduced into a test or fixture file is a fixture by construction — every one of the
// dotless hosts above arrived this way — so the edit path skips grounding for those files entirely.
// groundcheck's TEST_FILE with the directories anchored at a segment start, since the edit tools
// pass a project-relative path (`tests/setup.ts` has no leading slash). Plan text has no path and is
// unaffected.
const TEST_FILE = /(\.test\.|\.spec\.|(^|\/)(__tests__|tests?|fixtures?)\/)/;

export function isFixturePath(path: string): boolean {
  return TEST_FILE.test(path);
}

export type UrlGroundingResult = { url: string; res: UrlExtraction };

// Per-URL verdict. Only two answers count as dead, because a ✗ tells the model to change the link
// and a wrong one sends it "fixing" a correct URL:
//   reachable  — resolved (2xx).
//   dead       — the server said the page does not exist (404/410) on a path that should be a page,
//                OR the name does not resolve (ENOTFOUND) while the batch proves we're online.
//   unverified — everything else: no proof of connectivity, a refusal (401/403 — sign-in or bot
//                blocking), a rate limit (429), a server error, a timeout, a non-text page, or a 404
//                that is the normal answer for that URL (a code host hiding a private repo, an API
//                base path). Saved sessions showed all six ✗ receipts were one of these, and none a
//                real dead link.
export type UrlVerdict = 'reachable' | 'dead' | 'unverified';

const GONE_STATUSES = new Set([404, 410]);
// A private repository answers 404 to an unauthenticated fetch, exactly like a missing one.
const CODE_HOSTS = /(^|\.)(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)$/;
// An API base or endpoint answers a bare GET with 404 (or 405) by design.
const API_SEGMENT = /^(v\d+(\.\d+)?|api|graphql|rpc)$/i;

function notFoundIsAmbiguous(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (CODE_HOSTS.test(parsed.hostname.toLowerCase())) return true;
  return parsed.pathname.split('/').some(segment => API_SEGMENT.test(segment));
}

// Did any fetch in the batch reach a server (resolve, or get an HTTP error status)? That's proof the
// machine has connectivity, which is what lets us treat an unresolved name as a genuine bad host
// rather than a possibly-offline one.
function batchOnline(results: UrlGroundingResult[]): boolean {
  return results.some(r => r.res.ok || r.res.reached);
}

function verdictOf(url: string, res: UrlExtraction, online: boolean): UrlVerdict {
  if (res.ok) return 'reachable';
  if (res.reached) {
    const gone = res.status !== undefined && GONE_STATUSES.has(res.status);
    return gone && !notFoundIsAmbiguous(url) ? 'dead' : 'unverified';
  }
  return online && res.code === 'ENOTFOUND' ? 'dead' : 'unverified';
}

// Why a URL was left unverified, in the note's words. A server that answered gets its answer
// named; one that didn't keeps the offline wording.
function unverifiedReason(res: UrlExtraction & { ok: false }): string {
  if (!res.reached) return `no response (${res.error}); could not verify (the network may be down)`;
  return `the server answered ${res.error}; not treated as a dead link (it may need sign-in, block automated requests, or not serve a page at this path)`;
}

// Build the model-facing grounding note (edit/write path). Pure (no network) so formatting is
// testable in isolation. Returns '' when there's nothing to report. A ✗ (server-confirmed dead, or a
// bad host while online) is the high-signal case and is stated as an instruction to fix; a ✓ carries
// a whitespace-collapsed snippet; a ? (couldn't reach, maybe offline) is reported honestly as
// unverified, NOT as invented — so the model isn't told to "fix" a link that may be fine.
export function buildUrlGroundingNote(results: UrlGroundingResult[]): string {
  if (results.length === 0) return '';
  const online = batchOnline(results);
  const lines = results.map(({ url, res }) => {
    if (res.ok) {
      const snippet = res.content.replace(/\s+/g, ' ').trim().slice(0, MAX_SNIPPET_CHARS);
      return snippet
        ? `✓ ${url} — resolved: ${snippet}…`
        : `✓ ${url} — resolved (no extractable text).`;
    }
    if (verdictOf(url, res, online) === 'dead') {
      return `✗ ${url} — did NOT resolve (${res.error}). Verify this URL is correct; do not assume it works.`;
    }
    return `? ${url} — ${unverifiedReason(res)}.`;
  });
  return (
    'URL grounding — fetched the URL(s) this change introduces, on your behalf. A ✗ means the link ' +
    'does not resolve (likely wrong or invented) — fix it before relying on it. A ✓ shows a snippet ' +
    'of the real page so you can confirm it matches your intent. A ? means it could not be reached ' +
    'or did not confirm the page (possibly an offline machine, or a site that refuses automated ' +
    'requests) — left unverified, not assumed wrong.\n\n' +
    lines.join('\n')
  );
}

// Build the user-facing notice for a grounding run — distinct from the model-facing note above: the
// user gets a short receipt that the harness fetched on its behalf and how it went. `warn` only when
// a link is genuinely dead (the actionable case); an unverified link (offline, or a server that
// refused rather than denied the page) is a quiet `info` "couldn't verify", never a false dead-link
// alarm. Returns undefined for an empty run (caller emits nothing).
export function buildUrlGroundingNotice(
  results: UrlGroundingResult[],
): { tone: 'info' | 'warn'; content: string; emphasis?: 'lead' } | undefined {
  if (results.length === 0) return undefined;
  const n = results.length;
  const links = `${n} link${n === 1 ? '' : 's'}`;
  const online = batchOnline(results);
  const dead = results.filter(r => !r.res.ok && verdictOf(r.url, r.res, online) === 'dead');
  const unverified = results.filter(
    r => !r.res.ok && verdictOf(r.url, r.res, online) === 'unverified',
  );
  if (dead.length > 0) {
    // Name the dead ones (capped) — that's the actionable detail; the rest is a count.
    const named = dead
      .slice(0, 2)
      .map(r => (r.res.ok ? '' : `${r.url} (${r.res.error})`))
      .join(', ');
    const more = dead.length > 2 ? `, +${dead.length - 2} more` : '';
    return {
      tone: 'warn',
      content: `Grounded ${links} — ${dead.length} unreachable: ${named}${more}.`,
    };
  }
  if (unverified.length > 0) {
    return {
      tone: 'info',
      // "Grounded 1 link" takes the info color; the counts stay muted, like the warn lead.
      emphasis: 'lead',
      content: `Grounded ${links} — couldn't verify ${unverified.length} (${
        online ? 'the server did not confirm the page' : 'no response; network may be down'
      }).`,
    };
  }
  return { tone: 'info', emphasis: 'lead', content: `Grounded ${links} — all reachable.` };
}

// Flag-only note for a finalized plan, mirroring groundcheck.ts's symbol/path advisory: lists the
// URLs the plan named that did NOT resolve (likely wrong or invented). Returns '' when every URL
// resolved — a plan needs dead links called out, not page contents pasted in (that's the edit-path
// note's job). URLs are backticked so the TUI markdown leaves them literal.
export function buildPlanUrlNote(results: UrlGroundingResult[]): string {
  const online = batchOnline(results);
  // Only flag genuinely-dead links — never the 'unverified' (couldn't-reach, maybe-offline) ones, so
  // a plan written on an offline machine isn't stamped with phantom "invented URL" warnings.
  const dead = results.filter(r => !r.res.ok && verdictOf(r.url, r.res, online) === 'dead');
  if (dead.length === 0) return '';
  const list = dead.map(r => (r.res.ok ? '' : `\`${r.url}\` (${r.res.error})`)).join(', ');
  return (
    '\n\n--- reika: plan URL check (auto-generated) ---\n' +
    `These URLs named in the plan did not resolve: ${list}. ` +
    'They may be wrong or invented — verify them before relying on them; do not write a dead link.'
  );
}

// A grounding outcome: `note` is the text to inject (model-facing snippets for the edit path, a
// flag-only advisory for the plan path); `notice` is the user-facing receipt the caller emits as a
// scrollback line AFTER the action it describes. Both undefined when nothing was grounded.
export type UrlGroundingOutcome = {
  note?: string;
  notice?: { tone: 'info' | 'warn'; content: string; emphasis?: 'lead' };
  dead?: { url: string; error: string }[];
};

// Shared core: fetch the URLs in `text` not already grounded this turn and return the raw results.
// Strict no-op (returns []) when the flag is off or nothing new is named. Marks every candidate seen
// — resolved or not — so a URL isn't re-fetched on a later edit. Fetches run in parallel, so
// wall-clock is one timeout, not N. Both entry points below share this; they differ only in how they
// render the results into a note. Emits nothing itself: the caller owns where the receipt lands.
async function groundCandidates(ctx: ToolContext, text: string): Promise<UrlGroundingResult[]> {
  if (process.env.REIKA_URL_GROUNDING !== '1') return [];
  const seen = ctx.groundedUrls;
  const sourced = ctx.sourcedUrls?.();
  const eligible = extractUrls(text)
    .filter(u => !seen?.has(u))
    // Drop private/loopback addresses BEFORE the cap rather than letting extractUrl refuse them.
    // extractUrl would refuse correctly, but the refusal would then be rendered as a ✗ "did NOT
    // resolve — likely wrong or invented", and a localhost URL in a config file is usually neither:
    // this project's own model server is one. Silence is the honest report for an address we chose
    // not to check, and filtering first also stops two such URLs from eating the whole per-call cap.
    .filter(u => !classifyPrivateUrl(u))
    .filter(u => !isDotlessHost(u))
    .filter(u => !isInternalName(u))
    .filter(u => !carriesSecret(u))
    // A new URL carrying data (#548) is what fetch_url stops to confirm. Grounding has nobody to
    // ask, so it skips it — the model writing it into a file is exactly the injection chain #164
    // described, and a silent skip leaves the URL for the model to fetch, where a human sees it.
    .filter(u => !exfiltrationRisk(u, sourced));

  // Grounding is harness-driven — the model never asked for these fetches — so it must answer to
  // the same per-turn cap as the ones it does ask for (fetch.ts). Without this, N edits in a turn
  // was up to 2N uncounted requests, and the cap AGENTS.md calls the runaway guard only ever saw
  // the tool-call half of the traffic. Degrades quietly by taking what's left rather than
  // returning an error the way fetch_url does: nothing here was requested, so there is nobody to
  // report a budget refusal to, and a note saying so would be pure noise in the model's context.
  // It also leaves the last FETCH_SLOTS_KEPT_FOR_MODEL slots to the model.
  const budget = ctx.webBudget?.fetches;
  const room = budget
    ? Math.max(0, budget.max - budget.used - FETCH_SLOTS_KEPT_FOR_MODEL)
    : Number.POSITIVE_INFINITY;
  const limit = Math.min(MAX_URLS, room);
  if (limit === 0 || eligible.length === 0) return [];

  // Resolved only once there is room to fetch, so a spent budget sends no DNS query either.
  const checked = eligible.slice(0, MAX_HOST_LOOKUPS);
  const internal = await Promise.all(checked.map(resolvesPrivate));
  const candidates = checked.filter((_, i) => !internal[i]).slice(0, limit);
  if (candidates.length === 0) return [];
  if (budget) budget.used += candidates.length;
  candidates.forEach(u => seen?.add(u));

  return Promise.all(candidates.map(async url => ({ url, res: await extractUrl(url) })));
}

// Ground the http(s) URLs a write/edit introduces. The note carries a snippet of each real page (for
// the model); the notice is the user's receipt. The tool puts the note on its payload and the notice
// on its ToolResult, so the loop renders the receipt after the edit chip. `path` is the edited file:
// a test or fixture file is skipped whole (see isFixturePath).
export async function groundUrls(
  ctx: ToolContext,
  newText: string,
  path?: string,
): Promise<UrlGroundingOutcome> {
  if (path && isFixturePath(path)) return {};
  const results = await groundCandidates(ctx, newText);
  return {
    note: buildUrlGroundingNote(results) || undefined,
    notice: buildUrlGroundingNotice(results),
  };
}

// Ground the http(s) URLs a finalized plan names — the plan-commit analogue of the symbol/path
// groundcheck. The note is a flag-only advisory listing the unreachable ones (appended to the plan so
// it's inherited verbatim by the agent turn); the notice is the user's receipt. Catches URLs that
// live only in a plan or prose and never reach a write, where groundUrls would never see them.
export async function groundUrlsForPlan(
  ctx: ToolContext,
  planText: string,
): Promise<UrlGroundingOutcome> {
  const results = await groundCandidates(ctx, planText);
  const online = batchOnline(results);
  const dead = results.flatMap(r =>
    !r.res.ok && verdictOf(r.url, r.res, online) === 'dead'
      ? [{ url: r.url, error: r.res.error }]
      : [],
  );
  return {
    note: buildPlanUrlNote(results) || undefined,
    notice: buildUrlGroundingNotice(results),
    ...(dead.length > 0 ? { dead } : {}),
  };
}
