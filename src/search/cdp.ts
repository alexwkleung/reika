import { debugLog } from '../debug.js';
import { ChromeHost, type BrowserHost, type TabHandle } from './_chrome.js';
import { ENGINE_ORDER, type SearchEngine } from './engines.js';
import { collectScript, pickResults, type PageRecord } from './extract.js';
import { SearchUnavailableError } from './types.js';
import type { SearchOptions, SearchProvider, SearchResult } from './types.js';

export { DATE_LINE } from './extract.js';

// Bot-check wording any engine might use, beside each engine's own (`engines.ts`). The list cannot
// be complete (the challenge that prompted it says "Verifying you're not a bot", which none of the
// obvious phrasings would have caught), so a page's shape carries the verdict too: see
// `SearchEngine.minAnchors`.
const SHARED_CHALLENGE_TEXT =
  /not a bot|unusual traffic|are you a robot|verify you are human|complete the security check/i;

// Fewer usable results than this from one engine, and the next engine is asked too (#1130). An
// engine whose page changed does not fail: it answers with one footer link, which only a count
// can tell from a real answer.
const MIN_USABLE_RESULTS = 3;

// A bot check is a gate, not noise: it does not clear on its own, and a solve persists on the
// profile (observed on a real run — one manual solve, served normally since; #238). So on a
// challenge the provider does the one thing that can work — puts the window in front of the user
// and waits for the page to turn into results — rather than retrying with backoff against a wall.
// It does so only when no other engine answered well enough: a challenge another engine can route
// around is not worth interrupting the user for. The wait is bounded because nobody may be at the
// desk; past it the search fails the way it did before, with the tab left open and raised so the
// check can still be completed later.
const CHALLENGE_WAIT_MS = 120_000;
const CHALLENGE_POLL_MS = 1_000;

// Left-over tabs a search in this process has taken, to reuse or to close. Per process, since each
// tool list has a provider of its own; Chrome never repeats a target id. A tab put back on its
// check (#1460) is released so this session can take it up again on its next search.
const claimedTabs = new Set<string>();

// Synchronous, so of two parallel searches that both attached a tab exactly one gets it.
function claimTab(tab: TabHandle): boolean {
  if (claimedTabs.has(tab.targetId)) return false;
  claimedTabs.add(tab.targetId);
  return true;
}

function releaseTab(tab: TabHandle): void {
  claimedTabs.delete(tab.targetId);
}

export type CdpProviderOptions = {
  challengeWaitMs?: number;
  challengePollMs?: number;
  engines?: readonly SearchEngine[];
  // false: raise a check's window and fail at once instead of waiting for someone to solve it.
  // `reika search --no-wait` (#1427) is for unattended runs, where nobody is at the desk to wait.
  waitForChallenge?: boolean;
};

// `empty`: the engine itself said nothing matched, as against a page that yielded no links.
type EngineAnswer = SearchResult[] | 'challenged' | 'empty';

// A tab this session left open on an engine's unsolved check, with the engine it was raised for.
type HeldTab = { tab: TabHandle; engine: SearchEngine };

export class CdpSearchProvider implements SearchProvider {
  private readonly waitMs: number;
  private readonly pollMs: number;
  private readonly engines: readonly SearchEngine[];
  private readonly waitForChallenge: boolean;
  // One challenge at a time. Parallel searches in a turn are all refused together, and the solve
  // is profile-wide: the first to hit it raises its own tab and waits, the rest wait on the same
  // promise and then simply reload — a second raised window would compete for the user's one solve.
  private challenge?: Promise<void>;
  // The tab up on an engine's unsolved check, one per engine: waited on, raised without a wait by
  // `park`, or timed out on (#1460). An entry stays while a search in this session holds its tab
  // (`claimedTabs`), and is dropped when the tab closes. A second tab on the same check is closed,
  // never kept: solving one does not clear the other, so nothing would ever close it. Raised
  // windows are announced once: the tab is the reminder after that.
  private parked = new Map<string, HeldTab>();
  private parkAnnounced = false;

  constructor(
    private host: BrowserHost = new ChromeHost(),
    opts: CdpProviderOptions = {},
  ) {
    this.waitMs = opts.challengeWaitMs ?? CHALLENGE_WAIT_MS;
    this.pollMs = opts.challengePollMs ?? CHALLENGE_POLL_MS;
    this.engines = opts.engines ?? ENGINE_ORDER;
    this.waitForChallenge = opts.waitForChallenge ?? true;
  }

  async search(query: string, opts: SearchOptions = {}): Promise<SearchResult[]> {
    const max = opts.maxResults ?? 8;
    const enough = Math.min(max, MIN_USABLE_RESULTS);
    let results: SearchResult[] = [];
    let challenged: SearchEngine | undefined;
    let empty = false;
    let failure: unknown;
    await this.sweepParked(max);
    await this.sweepLeftovers(max);
    for (const engine of this.engines) {
      try {
        const answer = await this.searchEngine(engine, query, max, opts, false);
        if (answer === 'challenged') challenged ??= engine;
        else if (answer === 'empty') empty = true;
        else results = mergeResults(results, answer, max);
      } catch (e) {
        failure ??= e;
      }
      if (results.length >= enough) return results;
    }
    // An engine answered that nothing matches, so the check on another is not worth a raised
    // two-minute wait: the window is raised for the user and the search returns.
    if (challenged && empty) {
      await this.park(challenged, query, max, opts);
      return results;
    }
    if (challenged) {
      try {
        const answer = await this.searchEngine(challenged, query, max, opts, true);
        // The challenged engine was asked first for a reason, so its results lead once it answers.
        if (typeof answer !== 'string') results = mergeResults(answer, results, max);
      } catch (e) {
        // A refused search must not read as an empty one (#236), but a partial answer from another
        // engine is neither: it is what the turn has, and the challenge stays open for later.
        if (results.length === 0) throw e;
        debugLog(
          `[cdp] ${challenged.name}: check not completed, keeping the other engines' results`,
        );
      }
      return results;
    }
    if (results.length === 0 && failure) throw failure;
    return results;
  }

  private async searchEngine(
    engine: SearchEngine,
    query: string,
    max: number,
    opts: SearchOptions,
    allowChallenge: boolean,
  ): Promise<EngineAnswer> {
    const url = engine.searchUrl(query);
    // A check another run raised and left open is the one to use, not a second window: a cron job
    // would otherwise stack one up per run until someone solves it (#1457).
    const { tab, onCheck } = allowChallenge
      ? await this.tabForCheck(engine, max)
      : { tab: await this.host.newTab(), onCheck: false };
    // Set when this tab is showing an unsolved check: closing it would take the challenge away
    // from the user who was just told to complete it.
    let holdOpen = false;
    try {
      if (!onCheck) await tab.navigate(url);
      let page = parsePage(await tab.evaluate(collectScript()));
      let picked = pickResults(page, engine, max);

      if (onCheck || interstitial(engine, page, picked.length)) {
        if (!allowChallenge) {
          debugLog(`[cdp] ${engine.name} "${query}" -> challenge, trying the next engine`);
          return 'challenged';
        }
        const owner = !this.challenge;
        if (owner) {
          this.registerRaised(tab, engine);
          this.challenge = this.awaitSolve(tab, engine, max, opts, onCheck).finally(() => {
            this.challenge = undefined;
          });
        }
        try {
          await this.challenge;
        } catch (e) {
          holdOpen = owner || onCheck;
          throw e;
        }
        // The solve is profile-wide, but another tab left up on this check still shows it.
        const other = this.parked.get(engine.name)?.tab;
        if (owner && other && claimTab(other)) await this.dropTab(other);
        // The solved tab has usually landed on the results by itself; the reload is for the tabs
        // that waited on it, which still show the check they never got to answer.
        await tab.navigate(url);
        page = parsePage(await tab.evaluate(collectScript()));
        picked = pickResults(page, engine, max);
        // Passed the check and still walled: not a challenge any more, and not something waiting
        // longer can fix. Report it as the wall it is.
        if (interstitial(engine, page, picked.length)) throw unavailable(engine, page);
      }

      if (picked.length === 0 && engine.emptyText?.test(page.bodyText)) {
        debugLog(`[cdp] ${engine.name} "${query}" -> the engine reports no results`);
        return 'empty';
      }
      debugLog(
        `[cdp] ${engine.name} "${query}" -> ${picked.length} result(s), ${page.anchors} links on page`,
      );
      return picked.map(r => ({ ...r, source: engine.name }));
    } finally {
      // The tab closes even when extraction threw; leaking one per failed search would grow the
      // browser's memory for the rest of the session. One left on an unsolved check is kept
      // instead (#1457, #1460): this session's next search reuses it, and the state file says the
      // same to a run that comes after this one.
      if (holdOpen) await this.holdParked(tab, engine);
      else await this.dropTab(tab);
    }
  }

  // Raise the engine's check in a tab of its own and say so, once, without waiting. Never fails the
  // search: the tab is a convenience, and the check is raised properly when the engine is needed.
  private async park(
    engine: SearchEngine,
    query: string,
    max: number,
    opts: SearchOptions,
  ): Promise<void> {
    if (this.parked.has(engine.name)) return;
    try {
      const { tab, onCheck } = await this.tabForCheck(engine, max);
      try {
        if (!onCheck) {
          await tab.navigate(engine.searchUrl(query));
          if (!(await showsCheck(tab, engine, max))) {
            await this.dropTab(tab);
            return;
          }
        }
      } catch (e) {
        await this.dropTab(tab);
        throw e;
      }
      // A parallel search put this check in front of the user while this tab was loading.
      if (!this.registerRaised(tab, engine)) {
        await this.dropTab(tab);
        return;
      }
      releaseTab(tab);
      await this.host.noteParkedTab?.(tab, engine.name);
      // Raised, or the tab is a minimized window in a second Chrome that nobody finds; not waited
      // on, since the search has its answer.
      if (!onCheck) await tab.show().catch(() => undefined);
      debugLog(`[cdp] ${engine.name} bot check: left open, not waited on`);
      if (!this.parkAnnounced) opts.onChallenge?.('pending', engine.name);
      this.parkAnnounced = true;
    } catch {
      /* best-effort */
    }
  }

  // Makes this the engine's one tab up on its check, held by the caller; false when another tab
  // already is. Synchronous, so two searches cannot both register.
  private registerRaised(tab: TabHandle, engine: SearchEngine): boolean {
    const held = this.parked.get(engine.name);
    if (held && held.tab.targetId !== tab.targetId) return false;
    this.parked.set(engine.name, { tab, engine });
    claimTab(tab);
    return true;
  }

  // A parked tab the user solved (or closed) is done: left alone it would keep the browser from
  // its idle shutdown for good. A tab another search in this session holds — waiting on the check
  // it is showing — is left for that search to put down.
  private async sweepParked(max: number): Promise<void> {
    for (const parked of [...this.parked.values()]) {
      if (claimedTabs.has(parked.tab.targetId)) continue;
      try {
        if (await showsCheck(parked.tab, parked.engine, max)) continue;
        debugLog(`[cdp] ${parked.engine.name} bot check has cleared; closing its tab`);
      } catch {
        /* closed by the user, or mid-navigation after a solve */
      }
      // Claimed only now: a parallel search may have taken the tab up during the probe.
      if (claimTab(parked.tab)) await this.dropTab(parked.tab);
    }
  }

  // A tab this session left open on the engine's check, if it still has one and no search in
  // flight is holding it. Finished with it, this session's next search would raise another
  // window on the same check otherwise (#1460).
  private takeParked(engine: SearchEngine): TabHandle | undefined {
    const parked = this.parked.get(engine.name);
    if (!parked || !claimTab(parked.tab)) return undefined;
    debugLog(`[cdp] ${engine.name} bot check: reusing the tab this session left open`);
    return parked.tab;
  }

  // The tab timed out (or was raised without a wait) with an unsolved check on it. Kept here as
  // well as recorded with the host, so the next search in this session finds it.
  private async holdParked(tab: TabHandle, engine: SearchEngine): Promise<void> {
    if (!this.registerRaised(tab, engine)) {
      await this.dropTab(tab);
      return;
    }
    releaseTab(tab);
    await this.host.noteParkedTab?.(tab, engine.name).catch(() => undefined);
  }

  // The same sweep for the tabs runs that have exited left behind (#1457). One still showing its
  // check stays where it is — the window the user needs, and what `takeLeftover` reuses when this
  // run meets the check itself. One whose check was solved is closed: an open tab keeps Chrome from
  // closing, and nothing is coming back for a run that is already gone.
  private async sweepLeftovers(max: number): Promise<void> {
    let leftovers;
    try {
      leftovers = (await this.host.parkedTabs?.()) ?? [];
    } catch {
      return;
    }
    for (const { tab, engine } of leftovers) {
      const skin = engineByName(engine, this.engines);
      if (!skin) {
        await tab.detach().catch(() => undefined);
        continue;
      }
      try {
        if (await showsCheck(tab, skin, max)) {
          await tab.detach().catch(() => undefined);
          continue;
        }
        debugLog(`[cdp] ${skin.name} bot check from an earlier run has cleared; closing its tab`);
      } catch {
        /* closed by the user, or mid-navigation after a solve */
      }
      if (claimTab(tab)) await this.dropTab(tab);
      else await tab.detach().catch(() => undefined);
    }
  }

  // The tab to put a check in front of the user with. One this session already left up on the
  // check is used first; then a left-over one an exited run left (#1457). Either comes back as it
  // is when it still shows the check (`onCheck`): reloading it would wipe a solve in progress.
  private async tabForCheck(
    engine: SearchEngine,
    max: number,
  ): Promise<{ tab: TabHandle; onCheck: boolean }> {
    const mine = this.takeParked(engine) ?? (await this.takeLeftover(engine));
    if (!mine) return { tab: await this.host.newTab(), onCheck: false };
    try {
      return { tab: mine, onCheck: await showsCheck(mine, engine, max) };
    } catch {
      // The user closed it: a dead tab cannot be navigated either.
      await this.dropTab(mine);
      return { tab: await this.host.newTab(), onCheck: false };
    }
  }

  // A tab an exited run left open on this engine's check, if there is one. It holds the solve the
  // user is being asked for; a second one is a second thing to solve, and only one gets solved.
  private async takeLeftover(engine: SearchEngine): Promise<TabHandle | undefined> {
    let leftovers;
    try {
      leftovers = (await this.host.parkedTabs?.()) ?? [];
    } catch {
      return undefined;
    }
    const mine = leftovers.find(l => l.engine === engine.name && claimTab(l.tab))?.tab;
    for (const { tab } of leftovers) if (tab !== mine) await tab.detach().catch(() => undefined);
    if (!mine) return undefined;
    this.registerRaised(mine, engine);
    debugLog(`[cdp] ${engine.name} bot check: reusing the tab an earlier run left open`);
    await this.host.noteParkedTab?.(mine, engine.name).catch(() => undefined);
    return mine;
  }

  private async dropTab(tab: TabHandle): Promise<void> {
    for (const [name, parked] of [...this.parked]) {
      if (parked.tab.targetId === tab.targetId) this.parked.delete(name);
    }
    await this.host.forgetParkedTab?.(tab).catch(() => undefined);
    await tab.close().catch(() => undefined);
  }

  // Raise the tab and poll it until the page stops looking like an interstitial. A failed probe
  // (the page is mid-navigation after the solve, or the user closed the tab) is not a verdict;
  // the deadline is. The window goes back down only on success: on timeout it stays where the user
  // will find it, with the unsolved check on it.
  private async awaitSolve(
    tab: TabHandle,
    engine: SearchEngine,
    max: number,
    opts: SearchOptions,
    alreadyRaised: boolean,
  ): Promise<void> {
    // An unattended run leaves a window an earlier one raised where it is: raising it again would
    // take focus on every run of a cron job (#1457).
    if (this.waitForChallenge || !alreadyRaised) await tab.show();
    if (!this.waitForChallenge) {
      // Raised and left where the user will find it, as on a timeout: one solve persists for the
      // profile, so a later run is served. `pending`, not `raised` — nothing is waiting on it.
      debugLog(`[cdp] ${engine.name} bot check: left open, not waited on`);
      opts.onChallenge?.('pending', engine.name);
      throw new SearchUnavailableError(
        `the ${engine.name} search page served a bot check instead of results`,
        'The search browser was challenged and this run does not wait for the check. Its window is open on the challenge — complete the check once (it persists for that profile), then run the command again.',
      );
    }
    opts.onChallenge?.('raised');
    debugLog(`[cdp] ${engine.name} bot check: window raised, waiting for the user`);
    const deadline = Date.now() + this.waitMs;
    let last: PageRecord | undefined;
    for (;;) {
      await sleep(this.pollMs);
      try {
        last = parsePage(await tab.evaluate(collectScript()));
        if (!interstitial(engine, last, pickResults(last, engine, max).length)) break;
      } catch {
        /* mid-navigation; keep polling */
      }
      if (Date.now() >= deadline) {
        debugLog(`[cdp] ${engine.name} bot check: not completed within the wait`);
        throw unavailable(engine, last, true);
      }
    }
    debugLog(`[cdp] ${engine.name} bot check cleared`);
    await tab.hide();
    opts.onChallenge?.('cleared');
  }
}

// A left-over tab names its engine, and a run's own engine list may be a subset: a check left on
// an engine this run does not ask still blocks the browser from closing, so sweep it too.
function engineByName(name: string, engines: readonly SearchEngine[]): SearchEngine | undefined {
  return engines.find(e => e.name === name) ?? ENGINE_ORDER.find(e => e.name === name);
}

// Earlier results first, a later engine's only where they add a page not already listed.
function mergeResults(first: SearchResult[], then: SearchResult[], max: number): SearchResult[] {
  const seen = new Set(first.map(r => r.url));
  const out = [...first];
  for (const r of then) {
    if (out.length >= max) break;
    if (seen.has(r.url)) continue;
    seen.add(r.url);
    out.push(r);
  }
  return out.slice(0, max);
}

function challengeText(engine: SearchEngine, page: PageRecord): boolean {
  return SHARED_CHALLENGE_TEXT.test(page.bodyText) || engine.challengeText.test(page.bodyText);
}

// Same principle as #236: a search the harness could not serve has to say so. A CAPTCHA reported
// as an empty result set reads to the model as a bad query, and it rewords and retries against a
// wall that will refuse every variant identically. Either half needs a page with no results at all:
// a results page prints the query and its matches back, so a thin page for "recaptcha v3" or one
// whose snippet quotes "unusual traffic" would otherwise raise the window for a check that is not
// there, and wait out the whole bound on it.
function interstitial(engine: SearchEngine, page: PageRecord, picked: number): boolean {
  if (picked > 0) return false;
  // The engine said nothing matched. Ahead of the wording check: this page prints the query back,
  // and a query may itself contain a check's phrasing.
  if (engine.emptyText?.test(page.bodyText)) return false;
  return challengeText(engine, page) || page.anchors < engine.minAnchors;
}

async function showsCheck(tab: TabHandle, engine: SearchEngine, max: number): Promise<boolean> {
  const page = parsePage(await tab.evaluate(collectScript()));
  return interstitial(engine, page, pickResults(page, engine, max).length);
}

function unavailable(
  engine: SearchEngine,
  page: PageRecord | undefined,
  timedOut = false,
): SearchUnavailableError {
  const message =
    !page || challengeText(engine, page)
      ? `the ${engine.name} search page served a bot check instead of results`
      : `the ${engine.name} search page returned no result list (${page.anchors} links on the page) — likely a challenge or interstitial`;
  // The remedy is for the user (the model cannot click a checkbox): where the check is, and that
  // one solve is enough. Only on a timeout — the other way here is a wall the check didn't explain.
  return new SearchUnavailableError(
    message,
    timedOut
      ? 'The search browser was challenged and the check was not completed in time. Its window is open on the challenge — complete the check once (it persists for that profile), then ask again.'
      : undefined,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

function parsePage(raw: unknown): PageRecord {
  if (typeof raw !== 'string') {
    // Runtime.evaluate returning a non-string means the page never ran our script — a navigation
    // failure or a detached target, not an answered search.
    throw new Error('the search page returned nothing to extract');
  }
  let page: Partial<PageRecord>;
  try {
    page = JSON.parse(raw) as Partial<PageRecord>;
  } catch {
    throw new Error('could not parse results from the search page');
  }
  return {
    links: Array.isArray(page.links) ? page.links : [],
    anchors: typeof page.anchors === 'number' ? page.anchors : 0,
    bodyText: typeof page.bodyText === 'string' ? page.bodyText : '',
  };
}
