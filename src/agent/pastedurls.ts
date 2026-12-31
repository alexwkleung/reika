// A URL the user pastes into the prompt is fetched by the harness before the turn starts, the same
// harness-drives-the-tool move as tools/_urls.ts — but for the opposite direction. There the model
// wrote a URL and we check it; here the user handed one over and we read it, so the content is in
// context whether or not a weak model would have thought to call `fetch_url`. It removes two
// failure modes at once: ignoring the link, and answering from a guess about what's behind it.
//
// Scope is deliberately the user's raw input only. URLs the *model* produces belong to
// tools/_urls.ts (grounding), and URLs inside an @mention'd file are file content, not a request.
//
// Not every URL in a prompt is a request to read it (#448). A three-line error, a log line, a
// commit body — each carries links nobody meant to open, and a GET on a tracking, confirm or
// unsubscribe link has already acted by the time it "reads". The fetch also lands in the user
// message, the most privileged slot there is. So the trigger is the SHAPE of the prompt, not the
// presence of a URL: only a prompt that is nothing but the link(s), or names a read verb right
// before the link, is the case the feature exists for and fetches unprompted; anything else is
// asked about first (the TUI's confirm dialog, cf. the skill confirm #425) or, headless, left
// alone. A link merely at the start or end of a short prompt is NOT enough (#1307): that is the
// shape an unsubscribe or confirm link arrives in ("why did I get this email https://…").
import type { FigureReader, PasteFetchMode } from '../types.js';
import { extractUrl, savePdf } from '../tools/fetch.js';
import { spillEnabled } from '../tools/_spill.js';
import { extractUrls } from '../tools/_urls.js';

// Two per prompt, matching the grounder's cap — a pasted wall of links must not fan out a wall of
// requests, and beyond two the user is better served asking for them one at a time.
const MAX_PASTED_URLS = 2;

// Tighter than the tool's 64KB payload cap. This content lands in the *user message*, which the
// fit-to-window payload cap in toolcall.ts doesn't truncate, so an unbounded page could crowd out
// the task on a small window. A turn with `fetch_url` can call it for the rest.
const MAX_PASTED_URL_CHARS = 8000;

// ---- Shape gate (#448): is the URL what the prompt is about? ----------------------------------
// One-directional like the skill gate: a wrong `true` is an outbound request nobody meant, a wrong
// `false` is one keystroke in the confirm dialog. So it under-fetches.

// Non-URL words. A request is short; a pasted error that happens to contain a link runs long.
const REQUEST_MAX_WORDS = 20;
// Verbs a request may open with before a URL. English-only on purpose: a prompt in another
// language gets the confirm dialog first, which is the safe direction. Not prepositions ("the
// error from https://…" is the incidental shape), not "GET"/"POST" (a log line's shape), not
// "see" — "see https://… for details" is how an error message ends — and not the loose
// "use"/"follow"/"open", which carry more prose than request now that the verb opens it.
const READ_VERBS = [
  'read',
  'fetch',
  'look at',
  'check',
  'check out',
  'summarize',
  'summarise',
  'review',
  'visit',
  'explain',
  'describe',
  'compare',
  'implement',
  'what does',
  "what's at",
  "what's on",
  'what is at',
  'what is on',
];
// Courtesy words a request may open with before the verb: "please read https://…", "can you
// summarize https://…". Same set the bare-link test allows around the URL.
const COURTESY_WORDS = new Set(['ok', 'okay', 'hey', 'hi', 'please', 'pls']);
const COURTESY_PHRASES = ['can you', 'could you', 'would you'];
// Words allowed between the verb and the URL: "read this link https://…", "summarize the page at".
const VERB_FILLERS = new Set([
  'this',
  'that',
  'the',
  'link',
  'page',
  'url',
  'site',
  'article',
  'doc',
  'docs',
  'pdf',
  'paper',
  'document',
  'website',
  'issue',
  'pr',
  'at',
  'from',
  'on',
  'of',
  'in',
  // Joiners, so a read verb covers every link in "read https://a and https://b".
  'and',
  'or',
  'vs',
  'plus',
  'then',
]);
// The link after the sentence that asks for it: "read this pdf and tell me what it contains? https://…".
// The sentence must name the page as the verb's object, go on only with "and"/"then", and end before
// the link: in "check this page and fix the call to https://…" the link is something else.
const LINK_AFTER_REQUEST_RE =
  /^\s*(?:this|that|the)\s+(?:link|page|url|site|website|article|docs?|document|pdf|paper)(?:,?\s+(?:and|then)\s[^.?!:]*)?[.?!:]\s*$/;
// Stripped from the remaining text to tell "nothing but the link" from a prompt that merely starts
// or ends with one: a courtesy word, a joiner or punctuation around a lone link still leaves the
// link alone.
const LEAD_RE = /^(?:(?:ok|okay|hey|hi|please|pls|can you|could you|would you)\b\s*[,:]?\s*)*$/;
const TAIL_RE = /^(?:[\s.,;:!?()[\]'"`>]|please|pls|thanks|thx|ty)*$/;
// What may join two URLs that are the whole prompt: "https://a and https://b".
const JOINER_RE = /\b(?:and|or|vs|plus|then)\b|&/g;

const wordCount = (s: string): number => s.split(/\s+/).filter(Boolean).length;

export function isUrlTheRequest(input: string, url: string): boolean {
  const at = input.indexOf(url);
  if (at < 0) return false;
  const rest = extractUrls(input)
    .reduce((s, u) => s.replaceAll(u, ' '), input)
    .toLowerCase();
  if (wordCount(rest) > REQUEST_MAX_WORDS) return false;
  // Nothing but links (and what joins them): the links are the prompt. A link at the start or end
  // of a prompt that says other things is not enough — "why did I get this email https://…" is how
  // an unsubscribe link arrives, and "https://… is returning a 500" is a question about a failure.
  const joined = rest.replace(JOINER_RE, ' ').trim();
  if (LEAD_RE.test(joined) || TAIL_RE.test(joined)) return true;
  // The verb rule reads the URL's own line only: a verb two lines up is not about this link.
  // Earlier URLs on the line are blanked so "read https://a and https://b" clears for both. The
  // verb must OPEN the request (courtesy words aside) and only fillers/joiners may stand between
  // it and the link; a line that merely ends in one — "the client will follow https://…" — is not
  // a request.
  const before = input.slice(0, at);
  const rawLine = before.slice(before.lastIndexOf('\n') + 1);
  let line = rawLine.toLowerCase();
  for (const u of extractUrls(input)) line = line.replaceAll(u.toLowerCase(), ' ');
  const words = line
    .replace(/[:\-–—,]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  let i = 0;
  for (;;) {
    if (words[i] !== undefined && COURTESY_WORDS.has(words[i])) {
      i++;
      continue;
    }
    if (COURTESY_PHRASES.includes(`${words[i] ?? ''} ${words[i + 1] ?? ''}`)) {
      i += 2;
      continue;
    }
    break;
  }
  const restWords = words.slice(i);
  const verb = READ_VERBS.filter(v => v.split(' ').every((w, j) => restWords[j] === w)).sort(
    (a, b) => b.length - a.length,
  )[0];
  if (verb === undefined) return false;
  if (restWords.slice(verb.split(' ').length).every(w => VERB_FILLERS.has(w))) return true;
  // The verb opens the line, so its first occurrence is the one matched above.
  return LINK_AFTER_REQUEST_RE.test(line.slice(line.indexOf(verb) + verb.length));
}

// A URL carrying credentials (`https://user:pass@host/…`) is never auto-fetched: the receipt a
// fetch leaves would print the secret into the scrollback, and nothing a prompt can say makes a
// harness-driven request with someone's password the right move. Named by host only.
function credentialedHost(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.username || u.password ? u.host : undefined;
  } catch {
    return undefined;
  }
}

// The confirm dialog's answer. 'as-typed' only skips the harness's fetch: the prompt goes out
// unchanged and the model may still open the link. 'keep-closed' refuses the model's fetch too.
export type PastedUrlAnswer = 'as-typed' | 'fetch' | 'keep-closed';

export type PastedUrlPlan = {
  // The fetch candidates: the first MAX_PASTED_URLS found, minus any carrying credentials.
  urls: string[];
  // Every candidate cleared the shape gate — the prompt is about reading them.
  request: boolean;
  // Hosts of the credentialed URLs left out, for the receipt.
  refused: string[];
  found: number;
};

export function planPastedUrls(input: string): PastedUrlPlan {
  const all = extractUrls(input);
  const refused: string[] = [];
  const urls: string[] = [];
  for (const url of all.slice(0, MAX_PASTED_URLS)) {
    const host = credentialedHost(url);
    if (host) refused.push(host);
    else urls.push(url);
  }
  return {
    urls,
    request: urls.length > 0 && urls.every(u => isUrlTheRequest(input, u)),
    refused,
    found: all.length,
  };
}

export type PastedUrlNotice = {
  text: string;
  tone: 'info' | 'warn';
  // 'lead' tints the label before the first ` — ` ("Pasted link not fetched") in the tone's color.
  emphasis?: 'line' | 'lead';
};

export type PastedUrlExpansion = {
  // Blocks to prepend to the model-facing text, structurally identical to the `<file>` blocks a
  // mention produces. Empty when nothing was fetched.
  blocks: string[];
  // Receipts for the scrollback. A network request made on the user's behalf is exactly the
  // must-see signal the persistent-vs-ephemeral rule covers.
  notices: PastedUrlNotice[];
  fetched: string[];
};

function pdfName(url: string): string {
  return new URL(url).pathname.split('/').pop() || url;
}

// The summary leads the block because it names the saved files, and the cut `savePdf` made drops the
// footer that repeats them — and puts any figure descriptions after it.
function pdfBlock(url: string, summary: string, payload: string): string {
  return `<url href="${url}">\n${summary}\n\n${payload}\n</url>`;
}

const EMPTY: PastedUrlExpansion = { blocks: [], notices: [], fetched: [] };

export async function expandPastedUrls(
  input: string,
  opts: {
    mode: PasteFetchMode;
    // The confirm dialog's answer when it was asked (the URLs did not clear the shape gate, or
    // the mode is 'always'): 'fetch' to fetch them anyway, the others to leave them. Undefined when
    // nobody was asked — the gate cleared and mode is not 'always', or headless — in which case
    // 'apply' fetches and 'ask'/'always' leave them with a receipt saying so.
    incidental?: PastedUrlAnswer;
    // Fired once with how many URLs are about to be fetched, before the requests go out — the
    // submit blocks on a network round trip here, and an unnarrated wait reads as a frozen TUI.
    // Reports the count only; the caller owns the wording.
    onStart?: (count: number) => void;
    // Fired before a PDF's text is extracted: a scan goes through OCR, which takes seconds.
    onPdf?: (name: string) => void;
    // The vision model behind figures in a fetched PDF (#1483). Each link gets its own page budget.
    figures?: FigureReader;
    onFigurePage?: (name: string, page: number) => void;
    // Whether the turn has `read`: minimal mode does not. Unset counts as yes.
    canRead?: boolean;
    // Whether the turn has `fetch_url`: minimal mode does not. Unset counts as yes. The notes that
    // name the tool — the cut page here, a PDF's text cut and a scan's pages still unrecognized —
    // drop the sentence without it (#1489).
    canFetch?: boolean;
    signal?: AbortSignal;
    cwd: string;
    sandbox?: boolean;
    ocrLangs?: string[];
  },
): Promise<PastedUrlExpansion> {
  if (opts.mode === 'off') return EMPTY;
  const plan = planPastedUrls(input);
  if (plan.found === 0) return EMPTY;

  const notices: PastedUrlNotice[] = plan.refused.map(host => ({
    text: `Skipped a pasted link with credentials in it (${host}) — never fetched automatically.`,
    tone: 'warn',
  }));
  const { urls } = plan;
  if (urls.length === 0) return { blocks: [], notices, fetched: [] };

  const confirmed = opts.incidental === 'fetch';
  // Under 'always' even a bare link is asked about, so the shape gate never skips the question.
  const request = plan.request && opts.mode !== 'always';
  const fetching = request || confirmed || (opts.incidental === undefined && opts.mode === 'apply');
  if (!fetching) {
    // Leaving the link in the dialog needs no line — the dialog was the line. Headless under 'ask' has
    // nobody to ask, so the receipt names the way to get the fetch.
    if (opts.incidental === undefined) {
      const why =
        opts.mode === 'always'
          ? 'REIKA_PASTE_FETCH=always asks about every pasted link, and there is nobody to ask here'
          : "the prompt doesn't read as a request to open " + (urls.length > 1 ? 'them' : 'it');
      notices.push({
        // "Pasted link not fetched" takes the info color; the explanation stays muted.
        emphasis: 'lead',
        text: `Pasted link${urls.length > 1 ? 's' : ''} not fetched — ${why} (REIKA_PASTE_FETCH=apply fetches anyway).`,
        tone: 'info',
      });
    }
    return { blocks: [], notices, fetched: [] };
  }

  opts.onStart?.(urls.length);
  // allowPrivate: the host policy exists to stop the model and the harness from reaching loopback
  // and LAN addresses off attacker-influenced text (tools/_hosts.ts). A URL the user is asking
  // about is a request, and "why is http://localhost:3000 500ing" is the ordinary case it would
  // otherwise break for no gain — but the provenance of a link inside a pasted log line is the
  // log, so an incidental URL keeps the policy unless a human confirmed the fetch.
  const allowPrivate = request || confirmed;
  const keepPdf = spillEnabled();
  const results = await Promise.all(
    urls.map(url => extractUrl(url, { allowPrivate, keepPdf, signal: opts.signal })),
  );

  const blocks: string[] = [];
  const fetched: string[] = [];
  for (const [i, res] of results.entries()) {
    const url = urls[i];
    if (!res.ok) {
      // `reached` separates a server that answered with an error from a request that got no
      // response — the same distinction the grounder makes, and the difference between "that link
      // is dead" and "you're offline".
      notices.push({
        text: res.reached
          ? `Couldn't fetch ${url} — ${res.error}`
          : `Couldn't reach ${url} — ${res.error}`,
        tone: 'warn',
      });
      continue;
    }
    if (res.pdf) {
      if (opts.signal?.aborted) break;
      const name = pdfName(url);
      opts.onPdf?.(name);
      const { ok, result: saved } = await savePdf(url, res.pdf, {
        cwd: opts.cwd,
        sandbox: opts.sandbox,
        ocrLangs: opts.ocrLangs,
        signal: opts.signal,
        ...(opts.figures
          ? { figures: { ...opts.figures, budget: { used: 0, max: opts.figures.budget.max } } }
          : {}),
        ...(opts.onFigurePage
          ? { onFigurePage: (page: number) => opts.onFigurePage!(name, page) }
          : {}),
        // A link the prompt asked for, or a human confirmed, is one the user chose: a hosted vision
        // model may see its pages. A link only fetched because of headless `apply` is not.
        chosenByUser: allowPrivate,
        payloadCut: MAX_PASTED_URL_CHARS,
        attached: { canRead: opts.canRead !== false },
        canFetch: opts.canFetch !== false,
      });
      if (saved.payload === undefined) {
        notices.push({ text: saved.summary, tone: 'warn' });
        continue;
      }
      blocks.push(pdfBlock(url, saved.summary, saved.payload));
      if (ok) fetched.push(url);
      notices.push({ text: saved.summary, tone: ok ? 'info' : 'warn' });
      if (saved.rowNote) notices.push({ text: `${name}: ${saved.rowNote}.`, tone: 'info' });
      continue;
    }
    const content = res.content.slice(0, MAX_PASTED_URL_CHARS);
    const truncated = res.content.length > MAX_PASTED_URL_CHARS;
    blocks.push(
      `<url href="${url}">\n${content || '(no extractable content)'}${
        truncated
          ? `\n…(truncated${opts.canFetch === false ? '' : ' — call fetch_url for the full page'})`
          : ''
      }\n</url>`,
    );
    fetched.push(url);
    notices.push({
      text: `Fetched ${url} (${res.extractedChars} chars extracted)`,
      tone: 'info',
    });
  }
  if (plan.found > MAX_PASTED_URLS) {
    notices.push({
      text: `Only the first ${MAX_PASTED_URLS} pasted URLs were fetched (${plan.found} found).`,
      tone: 'warn',
    });
  }
  return { blocks, notices, fetched };
}
