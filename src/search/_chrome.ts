import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { debugLog } from '../debug.js';
import { protectLoopbackPort } from '../tools/_sandbox.js';
import { SearchUnavailableError } from './types.js';

// A tab, as the search provider needs it. The provider depends on this and nothing else, so its
// extraction and parsing are testable without a browser on the machine running the suite.
export interface TabHandle {
  navigate(url: string): Promise<void>;
  evaluate(expression: string): Promise<unknown>;
  // Window state, for the one moment a human has to look at the browser: a bot check. `show`
  // restores the window from minimized and brings this tab to the front; `hide` minimizes it
  // again. Both best-effort — a window the OS declined to move must never fail a search.
  show(): Promise<void>;
  hide(): Promise<void>;
  close(): Promise<void>;
}

export interface BrowserHost {
  newTab(): Promise<TabHandle>;
}

const DEFAULT_PORT = 9222;
const LAUNCH_TIMEOUT_MS = 20_000;
const LAUNCH_POLL_MS = 150;
const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 200;
// Chrome is ~375MB resident. ds4 never kills it ("keeping it alive makes repeated web tool calls
// cheaper and less suspicious") but ds4 isn't sharing a 16GB machine with a local model. Ten idle
// minutes keeps a burst of searches on one warm browser while not holding the memory all session.
// The profile lives on disk, so cookies survive the kill and only the process cost is reclaimed.
const IDLE_SHUTDOWN_MS = 10 * 60_000;
// Long enough for a tab another session just opened to leave `about:blank` (#920).
const BROWSER_CLOSE_SETTLE_MS = 1000;

// Tabs this process has open, by the address that closes each one. Per process rather than per host,
// because an interrupt has no host in hand.
const ownTabCloseUrls = new Set<string>();

// For a one-shot command stopped by a signal (#1427): nobody is coming back for its tabs, and an
// open one keeps the browser from closing.
export async function closeOwnTabs(): Promise<void> {
  const urls = [...ownTabCloseUrls];
  ownTabCloseUrls.clear();
  await Promise.allSettled(urls.map(url => fetch(url, { signal: AbortSignal.timeout(1500) })));
}

export type ChromeOptions = {
  port?: number;
  binary?: string;
  profileDir?: string;
};

export class ChromeHost implements BrowserHost {
  private readonly port: number;
  private readonly binary?: string;
  private readonly profileDir: string;
  private idleTimer?: NodeJS.Timeout;
  private launching?: Promise<void>;
  // Armed only by launch: a browser reattached on the port may be one the user started (#920).
  private readonly closeBrowserAfterExit = () => {
    spawn(process.execPath, ['-e', buildBrowserCloseScript(this.port)], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  };

  constructor(opts: ChromeOptions = {}) {
    this.port = opts.port ?? DEFAULT_PORT;
    this.binary = opts.binary;
    this.profileDir = opts.profileDir ?? join(homedir(), '.config', 'reika', 'chrome');
    // The debugging port takes commands from any local process (`--remote-allow-origins=*`), so a
    // sandboxed command could tell this browser to load any URL: the network deny and the exfil
    // check, both bypassed. Held for the whole session, since the port may answer before we launch.
    protectLoopbackPort(this.port);
  }

  async newTab(): Promise<TabHandle> {
    await this.ensure();
    this.touch();
    // Not `PUT /json/new`: that opens a foreground tab, which activates Chrome and takes focus on
    // every search. A background target in a minimized window of its own never shows, and
    // minimizing or showing one tab's window never moves another search's tab.
    const browser = await openSession(await this.browserWsUrl());
    let targetId: string | undefined;
    try {
      const res = (await browser.call('Target.createTarget', {
        url: 'about:blank',
        newWindow: true,
        background: true,
        windowState: 'minimized',
      })) as { result?: { targetId?: string }; error?: { message?: string } };
      if (res.error) throw new Error(`could not open a tab (CDP ${res.error.message ?? 'error'})`);
      targetId = res.result?.targetId;
    } finally {
      browser.close();
    }
    if (!targetId) throw new Error('CDP returned a tab with no target id');
    const closeUrl = `http://127.0.0.1:${this.port}/json/close/${targetId}`;
    ownTabCloseUrls.add(closeUrl);
    const list = (await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json()) as {
      id?: string;
      webSocketDebuggerUrl?: string;
    }[];
    const tab = list.find(t => t.id === targetId);
    if (!tab?.webSocketDebuggerUrl || !tab.id)
      throw new Error('CDP returned a tab with no debugger URL');
    const session = await openSession(tab.webSocketDebuggerUrl);
    const touch = () => this.touch();
    const activate = () => this.activate();
    // The window should already be minimized from creation; this covers a Chrome that predates
    // `windowState` on `Target.createTarget`. Only a bot check (`show`) is allowed to surface it;
    // see CdpSearchProvider.
    await setWindowState(session, 'minimized');
    return {
      async navigate(url: string) {
        touch();
        await session.call('Page.enable');
        await session.call('Page.navigate', { url });
        await waitForReady(session, url);
      },
      async evaluate(expression: string) {
        touch();
        const res = await session.call('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        return (res as { result?: { result?: { value?: unknown } } }).result?.result?.value;
      },
      async show() {
        touch();
        await setWindowState(session, 'normal');
        // Page.bringToFront raises the tab within its own browser, but a browser that never took
        // focus stays behind the active app, so the instance is activated too — by pid, since
        // activating by name would raise the user's own Chrome instead (#238).
        await session.call('Page.bringToFront').catch(() => undefined);
        await activate();
      },
      async hide() {
        await setWindowState(session, 'minimized');
      },
      async close() {
        session.close();
        // Best-effort: a leaked tab costs memory but must never fail a search that already answered.
        try {
          await fetch(closeUrl);
        } catch {
          /* ignore */
        }
        ownTabCloseUrls.delete(closeUrl);
      },
    };
  }

  // Reattach beats relaunch: an already-running instance on this port is warm, and launching a
  // second one against the same profile dir fails outright (Chrome holds a lock on it).
  private async ensure(): Promise<void> {
    if (await this.alive()) return;
    // Concurrent searches in one turn must not race two launches at the same profile.
    if (!this.launching) {
      this.launching = this.launch().finally(() => {
        this.launching = undefined;
      });
    }
    return this.launching;
  }

  private async alive(): Promise<boolean> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/json/version`, {
        signal: AbortSignal.timeout(1500),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async launch(): Promise<void> {
    const exe = this.binary ?? findChrome();
    if (!exe) {
      throw new SearchUnavailableError(
        'no Chrome or Chromium found',
        'CDP search needs a browser. Install Chrome or Chromium, set REIKA_CHROME_PATH to its binary, or set REIKA_CDP_SEARCH=0 to fall back to SearXNG.',
      );
    }
    mkdirSync(this.profileDir, { recursive: true });
    const flags = [
      `--remote-debugging-port=${this.port}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${this.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--password-store=basic',
      '--mute-audio',
      // Not `--no-startup-window`: Chrome then ignores Quit from the Dock, and it kept focus no
      // better than a hidden launch does (measured on macOS 26, Chrome 155).
      'about:blank',
    ];
    debugLog(`[cdp] launching ${exe} on port ${this.port}`);
    // Not headless, deliberately: a fresh headless profile is the shape search engines CAPTCHA.
    // `open -g` alone still let Chrome activate itself when its first window opened, so macOS
    // also launches it hidden (`-j`): a real browser that never takes focus.
    const hidden = platform() === 'darwin' && !this.binary;
    if (hidden) {
      spawn(
        '/usr/bin/open',
        ['-g', '-j', '-na', macAppName() ?? 'Google Chrome', '--args', ...flags],
        { detached: true, stdio: 'ignore' },
      ).unref();
    } else {
      spawn(exe, flags, { detached: true, stdio: 'ignore' }).unref();
    }
    const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (await this.alive()) {
        debugLog(`[cdp] browser ready on port ${this.port}`);
        // Searches open their own windows, and the startup one would surface beside the first bot
        // check's tab. macOS only: elsewhere closing the last window quits Chrome.
        if (hidden) await this.closeStartupWindow();
        process.off('exit', this.closeBrowserAfterExit);
        process.once('exit', this.closeBrowserAfterExit);
        return;
      }
      await sleep(LAUNCH_POLL_MS);
    }
    throw new Error(`Chrome did not expose a debugging port within ${LAUNCH_TIMEOUT_MS}ms`);
  }

  // The idle clock is this process's, but the browser is shared by every reika on the port, so
  // shutdown also checks for open tabs (see below). Unref'd so a pending timer can't hold the CLI
  // open at exit.
  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.shutdown(), IDLE_SHUTDOWN_MS);
    this.idleTimer.unref?.();
  }

  private async closeStartupWindow(): Promise<void> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/json/list`);
      const targets = (await res.json()) as { id?: string; type?: string; url?: string }[];
      for (const t of targets) {
        if (t.type === 'page' && t.url === 'about:blank' && t.id)
          await fetch(`http://127.0.0.1:${this.port}/json/close/${t.id}`);
      }
    } catch {
      /* cosmetic: a leftover blank window never fails a search */
    }
  }

  private async browserWsUrl(): Promise<string> {
    const res = await fetch(`http://127.0.0.1:${this.port}/json/version`, {
      signal: AbortSignal.timeout(1500),
    });
    const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl?: string };
    if (!webSocketDebuggerUrl) throw new Error('CDP reported no browser debugger URL');
    return webSocketDebuggerUrl;
  }

  // The pid comes from CDP because `open` doesn't report the one it launched. Best-effort, and a
  // no-op off macOS: the window is restored either way, activation only saves the user a click.
  private async activate(): Promise<void> {
    if (platform() !== 'darwin') return;
    try {
      const browser = await openSession(await this.browserWsUrl());
      let pid: number | undefined;
      try {
        const res = (await browser.call('SystemInfo.getProcessInfo')) as {
          result?: { processInfo?: { type?: string; id?: number }[] };
        };
        pid = res.result?.processInfo?.find(p => p.type === 'browser')?.id;
      } finally {
        browser.close();
      }
      if (!Number.isInteger(pid)) return;
      const script = `ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}).activateWithOptions($.NSApplicationActivateAllWindows)`;
      await new Promise<void>(resolve => {
        execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], () => resolve());
      });
    } catch {
      /* best-effort */
    }
  }

  async shutdown(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (await this.hasOpenTabs()) {
      debugLog('[cdp] idle shutdown skipped: a tab is still open');
      return;
    }
    // Closing the browser is a CDP call on the *browser* target, not an HTTP path — /json/close
    // takes a tab id, so the earlier spelling silently did nothing and left Chrome resident.
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/json/version`, {
        signal: AbortSignal.timeout(1500),
      });
      const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl?: string };
      if (!webSocketDebuggerUrl) return;
      const session = await openSession(webSocketDebuggerUrl);
      await session.call('Browser.close').catch(() => undefined);
      session.close();
    } catch {
      /* already gone */
    }
    process.off('exit', this.closeBrowserAfterExit);
    debugLog('[cdp] browser shut down after idle timeout');
  }

  // Every search closes its tab when it answers, and a bot check leaves its tab open on purpose, so
  // an open page means some session — this one or another reika reattached to the same browser —
  // is mid-search or waiting on a human. `about:blank` is the tab the launch itself opens.
  private async hasOpenTabs(): Promise<boolean> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/json/list`, {
        signal: AbortSignal.timeout(1500),
      });
      const targets = (await res.json()) as { type?: string; url?: string }[];
      return targets.some(t => t.type === 'page' && t.url !== 'about:blank');
    } catch {
      return false;
    }
  }
}

// The idle timer dies with the process that armed it, and an exit hook cannot await the open-tab
// check, so a detached child does what shutdown() would (#920). It looks twice because another
// session's new tab is `about:blank` until it navigates, which reads the same as the launch tab.
// No imports: it runs from `node -e`.
export function buildBrowserCloseScript(port: number, settleMs = BROWSER_CLOSE_SETTLE_MS): string {
  return [
    `const base = 'http://127.0.0.1:${port}';`,
    'const get = async path => (await fetch(base + path, { signal: AbortSignal.timeout(1500) })).json();',
    'const blankPageIds = async () => {',
    "  const pages = (await get('/json/list')).filter(t => t.type === 'page');",
    "  return pages.every(t => t.url === 'about:blank') ? pages.map(t => t.id).sort().join() : null;",
    '};',
    '(async () => {',
    '  const first = await blankPageIds();',
    '  if (first === null) return;',
    `  await new Promise(resolve => setTimeout(resolve, ${settleMs}));`,
    '  if ((await blankPageIds()) !== first) return;',
    "  const { webSocketDebuggerUrl } = await get('/json/version');",
    '  if (!webSocketDebuggerUrl) return;',
    '  const socket = new WebSocket(webSocketDebuggerUrl);',
    "  socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }));",
    '  socket.onmessage = socket.onerror = socket.onclose = () => process.exit(0);',
    '  setTimeout(() => process.exit(0), 3000);',
    '})().catch(() => {});',
  ].join('\n');
}

// readyState alone is not enough: it reads `complete` for the document still on screen while the
// navigation is in flight, so a fast poll extracts from the *previous* page — in practice the
// about:blank a new tab starts on, which looks exactly like a search that found nothing. Probe the
// committed URL and a non-empty body alongside it, the way ds4's web_page_probe does.
async function waitForReady(session: CdpSession, target: string): Promise<void> {
  const origin = originOf(target);
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const res = await session.call('Runtime.evaluate', {
      expression:
        "JSON.stringify({href:location.href,ready:document.readyState,len:(document.body&&document.body.innerText||'').length})",
      returnByValue: true,
    });
    const raw = (res as { result?: { result?: { value?: unknown } } }).result?.result?.value;
    if (typeof raw === 'string') {
      try {
        const probe = JSON.parse(raw) as { href?: string; ready?: string; len?: number };
        const committed = !!probe.href && (!origin || probe.href.startsWith(origin));
        if (committed && probe.ready === 'complete' && (probe.len ?? 0) > 0) return;
      } catch {
        /* keep polling */
      }
    }
    await sleep(READY_POLL_MS);
  }
  // Not fatal: a SERP with a slow third-party beacon still has its results in the DOM.
  debugLog('[cdp] page never settled; extracting anyway');
}

// Browser.getWindowForTarget defaults to the session's own target, so both calls work from a page
// session — no browser-level session needed. Best-effort throughout: a window manager that refuses
// is a cosmetic failure, not a search failure.
async function setWindowState(
  session: CdpSession,
  windowState: 'normal' | 'minimized',
): Promise<void> {
  try {
    const res = (await session.call('Browser.getWindowForTarget')) as {
      result?: { windowId?: number };
    };
    const windowId = res.result?.windowId;
    if (windowId === undefined) return;
    await session.call('Browser.setWindowBounds', { windowId, bounds: { windowState } });
  } catch (e) {
    debugLog(`[cdp] could not set window state ${windowState}: ${(e as Error).message}`);
  }
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

// Chrome's own locations first, then PATH. Mirrors ds4's discovery order.
export function findChrome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.REIKA_CHROME_PATH?.trim();
  if (override) return override;
  const candidates =
    platform() === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/snap/bin/chromium',
        ];
  for (const c of candidates) {
    try {
      accessSync(c, constants.X_OK);
      return c;
    } catch {
      /* next */
    }
  }
  return undefined;
}

function macAppName(): string | undefined {
  for (const [app, probe] of [
    ['Google Chrome', '/Applications/Google Chrome.app'],
    ['Chromium', '/Applications/Chromium.app'],
  ]) {
    try {
      accessSync(probe, constants.F_OK);
      return app;
    } catch {
      /* next */
    }
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Minimal CDP client. Node 23 ships a global WebSocket and JSON, so the whole
// protocol is a request id, a send, and a map of pending resolvers — no dependency.
// ---------------------------------------------------------------------------

const CALL_TIMEOUT_MS = 20_000;

export type CdpSession = {
  call(method: string, params?: Record<string, unknown>): Promise<unknown>;
  close(): void;
};

export async function openSession(wsUrl: string): Promise<CdpSession> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP websocket failed to open')), {
      once: true,
    });
  });
  let nextId = 0;
  const pending = new Map<number, (value: unknown) => void>();
  ws.addEventListener('message', event => {
    let msg: { id?: number };
    try {
      msg = JSON.parse(String((event as MessageEvent).data));
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    }
  });
  return {
    call(method, params = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP ${method} timed out`));
        }, CALL_TIMEOUT_MS);
        timer.unref?.();
        pending.set(id, value => {
          clearTimeout(timer);
          resolve(value);
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      pending.clear();
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    },
  };
}
