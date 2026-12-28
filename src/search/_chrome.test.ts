import type * as ChildProcess from 'node:child_process';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sandboxProfile } from '../tools/_sandbox.js';
import {
  buildBrowserCloseScript,
  ChromeHost,
  closeOwnTabs,
  openSession,
  readSearchState,
  STATE_FILE,
} from './_chrome.js';

const spawnedDetached = vi.hoisted(() => vi.fn(() => ({ unref() {} })));
vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof ChildProcess>()),
  spawn: spawnedDetached,
}));

// shutdown() asks /json/list before it goes near the browser target; reaching /json/version is
// the proof it decided to close. The version stub carries no debugger URL, so the test stops
// there without a WebSocket.
function stubCdp(tabs: { type: string; url: string }[]): string[] {
  const requested: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url).pathname;
    requested.push(path);
    return new Response(JSON.stringify(path === '/json/list' ? tabs : {}));
  });
  return requested;
}

describe('ChromeHost sandbox port', () => {
  // A sandboxed command reaching the debugging port could have the browser load any URL.
  it('denies its debugging port to sandboxed commands from construction, before any launch', () => {
    new ChromeHost({ port: 48761 });
    for (const p of [sandboxProfile({ network: false }), sandboxProfile({ network: true })]) {
      expect(p).toContain('(deny network-outbound (remote ip "localhost:48761"))');
    }
  });
});

describe('ChromeHost idle shutdown', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('leaves the browser up while another session has a search tab open', async () => {
    const requested = stubCdp([
      { type: 'page', url: 'about:blank' },
      { type: 'page', url: 'https://search.brave.com/search?q=x' },
    ]);
    await new ChromeHost().shutdown();
    expect(requested).toEqual(['/json/list']);
  });

  it('closes a browser holding only the launch tab and non-page targets', async () => {
    const requested = stubCdp([
      { type: 'page', url: 'about:blank' },
      { type: 'service_worker', url: 'https://search.brave.com/sw.js' },
    ]);
    await new ChromeHost().shutdown();
    expect(requested).toEqual(['/json/list', '/json/version']);
  });
});

describe('ChromeHost exit close', () => {
  const exitListenersBefore = process.listeners('exit');

  afterEach(() => {
    vi.unstubAllGlobals();
    spawnedDetached.mockClear();
    for (const listener of process.listeners('exit'))
      if (!exitListenersBefore.includes(listener)) process.off('exit', listener);
  });

  const addedExitListeners = () =>
    process.listeners('exit').filter(listener => !exitListenersBefore.includes(listener));

  // newTab fails right after ensure() on the stub's empty /json/version, which is as far as these
  // tests need: the browser is up, and whether this process launched it is decided.
  function stubBrowser(upBeforeLaunch: boolean) {
    let up = upBeforeLaunch;
    vi.stubGlobal('fetch', async (url: string) => {
      if (!up) throw new Error('connection refused');
      const path = new URL(url).pathname;
      return new Response(path === '/json/list' ? '[]' : '{}');
    });
    return () => {
      up = true;
    };
  }

  async function launch(host: ChromeHost) {
    const markUp = stubBrowser(false);
    spawnedDetached.mockImplementationOnce(() => {
      markUp();
      return { unref() {} };
    });
    await host.newTab().catch(() => undefined);
  }

  it('closes a browser this process launched', async () => {
    await launch(new ChromeHost({ binary: '/bin/chrome', port: 9555 }));
    spawnedDetached.mockClear();
    for (const listener of addedExitListeners()) listener(0);
    const [exe, args] = spawnedDetached.mock.calls[0] as unknown as [string, string[]];
    expect(exe).toBe(process.execPath);
    expect(args[1]).toContain('127.0.0.1:9555');
  });

  it("leaves a browser it only reattached to, which may be the user's own", async () => {
    stubBrowser(true);
    await new ChromeHost().newTab().catch(() => undefined);
    expect(addedExitListeners()).toEqual([]);
  });

  it('has nothing left to close once the idle shutdown finds the browser gone', async () => {
    const host = new ChromeHost({ binary: '/bin/chrome' });
    await launch(host);
    expect(addedExitListeners()).toHaveLength(1);
    vi.stubGlobal('fetch', async () => {
      throw new Error('connection refused');
    });
    await host.shutdown();
    expect(addedExitListeners()).toEqual([]);
  });

  it('does not stack a second close when the same host launches again', async () => {
    const host = new ChromeHost({ binary: '/bin/chrome' });
    await launch(host);
    await launch(host);
    expect(addedExitListeners()).toHaveLength(1);
  });
});

describe('buildBrowserCloseScript', () => {
  const run = promisify(execFile);
  const launchTab = { id: 'launch', type: 'page', url: 'about:blank' };
  const searchUrl = 'https://search.brave.com/search?q=x';

  // One tab list per look; the last repeats, so a run that keeps looking is visible in the count.
  async function requestsMadeBy(...looks: { id: string; type: string; url: string }[][]) {
    const requested: string[] = [];
    let listed = 0;
    const server = createServer((req, res) => {
      requested.push(req.url ?? '');
      const tabs = looks[Math.min(listed, looks.length - 1)];
      if (req.url === '/json/list') listed++;
      res.end(JSON.stringify(req.url === '/json/list' ? tabs : {}));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await run(process.execPath, ['-e', buildBrowserCloseScript(port, 20)]);
    server.close();
    return requested;
  }

  it('leaves the browser up while a search or a bot check holds a tab', async () => {
    const requested = await requestsMadeBy([
      launchTab,
      { id: 'search', type: 'page', url: searchUrl },
    ]);
    expect(requested).toEqual(['/json/list']);
  });

  it('goes on to close a browser holding only the launch tab, after looking twice', async () => {
    const requested = await requestsMadeBy([launchTab]);
    expect(requested).toEqual(['/json/list', '/json/list', '/json/version']);
  });

  it('leaves the browser up when a blank tab turns out to be a search navigating', async () => {
    const newTab = { id: 'search', type: 'page', url: 'about:blank' };
    const requested = await requestsMadeBy(
      [launchTab, newTab],
      [launchTab, { ...newTab, url: searchUrl }],
    );
    expect(requested).toEqual(['/json/list', '/json/list']);
  });

  it('leaves the browser up when a tab opens between the two looks', async () => {
    const newTab = { id: 'search', type: 'page', url: 'about:blank' };
    const requested = await requestsMadeBy([launchTab], [launchTab, newTab]);
    expect(requested).toEqual(['/json/list', '/json/list']);
  });

  // The hook is armed before the launch, so a signal while Chrome is starting reaches a script
  // that has to wait for the port rather than give up on the first refused fetch (#1457).
  it('exits quietly when no browser ever answers', async () => {
    await expect(
      run(process.execPath, ['-e', buildBrowserCloseScript(1, 20, 300)]),
    ).resolves.toBeDefined();
  });

  it('waits for a browser that is not listening yet, then closes it', async () => {
    let port = 0;
    let closeAsked = false;
    const server = createServer((req, res) => {
      const version = { webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/b` };
      res.end(JSON.stringify(req.url === '/json/version' ? version : []));
    });
    // The script's WebSocket arriving at the browser target is the close being asked for.
    server.on('upgrade', (req, socket) => {
      closeAsked = req.url === '/devtools/browser/b';
      socket.destroy();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    server.close();
    // Nothing listening until the script is already running: the first fetches refuse.
    setTimeout(() => {
      void server.listen(port, '127.0.0.1');
    }, 300);
    await run(process.execPath, ['-e', buildBrowserCloseScript(port, 20, 3000)]);
    server.close();
    expect(closeAsked).toBe(true);
  });
});

describe('openSession', () => {
  afterEach(() => vi.unstubAllGlobals());

  // Node's WebSocket drops a send on a closed socket silently, so without the close event each call
  // waits out the 20s timeout (#1460).
  it('fails calls at once when the socket closes, those in flight and those after', async () => {
    const socket = new EventTarget();
    vi.stubGlobal(
      'WebSocket',
      class extends EventTarget {
        constructor() {
          super();
          socket.addEventListener('close', () => this.dispatchEvent(new Event('close')));
          queueMicrotask(() => this.dispatchEvent(new Event('open')));
        }
        send() {}
        close() {}
      },
    );
    const session = await openSession('ws://x/y');
    const inFlight = session.call('Runtime.evaluate');
    socket.dispatchEvent(new Event('close'));
    await expect(inFlight).rejects.toThrow(/closed/);
    await expect(session.call('Page.enable')).rejects.toThrow(/closed/);
  }, 2_000);
});

describe('closeOwnTabs', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('closes the tabs this process still has open, and not one already closed', async () => {
    let tabs = 0;
    const requested: string[] = [];
    vi.stubGlobal(
      'WebSocket',
      class extends EventTarget {
        constructor() {
          super();
          queueMicrotask(() => this.dispatchEvent(new Event('open')));
        }
        send(raw: string) {
          const { id, method } = JSON.parse(raw) as { id: number; method: string };
          const result = method === 'Target.createTarget' ? { targetId: `tab-${++tabs}` } : {};
          const data = JSON.stringify({ id, result });
          queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data })));
        }
        close() {}
      },
    );
    vi.stubGlobal('fetch', async (url: string) => {
      const path = new URL(url).pathname;
      requested.push(path);
      const webSocketDebuggerUrl = 'ws://127.0.0.1/x';
      return new Response(
        JSON.stringify(
          path === '/json/list'
            ? ['tab-1', 'tab-2', 'someone-else'].map(id => ({ id, webSocketDebuggerUrl }))
            : { webSocketDebuggerUrl },
        ),
      );
    });
    const host = new ChromeHost();
    await (await host.newTab()).close();
    await host.newTab();
    requested.length = 0;
    await closeOwnTabs();
    expect(requested).toEqual(['/json/close/tab-2']);
    await closeOwnTabs();
    expect(requested).toHaveLength(1);
  });
});

// A pid nothing owns: the shell that printed it has already exited.
const deadPid = () => Number(execFileSync('/bin/sh', ['-c', 'echo $$']).toString().trim());

// What a search needs of the browser: a debugger URL per target, and a WebSocket that answers
// every CDP call with an empty result.
function stubBrowserWithTargets(targets: string[]) {
  vi.stubGlobal(
    'WebSocket',
    class extends EventTarget {
      constructor() {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }
      send(raw: string) {
        const { id } = JSON.parse(raw) as { id: number };
        const data = JSON.stringify({ id, result: {} });
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data })));
      }
      close() {}
    },
  );
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/json/list')
      return new Response(
        JSON.stringify(targets.map(id => ({ id, type: 'page', webSocketDebuggerUrl: 'ws://x/y' }))),
      );
    if (path === '/json/version')
      return new Response(JSON.stringify({ webSocketDebuggerUrl: 'ws://x/y' }));
    return new Response('{}');
  });
}

function profileWith(state: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'reika-search-'));
  writeFileSync(join(dir, STATE_FILE), JSON.stringify(state));
  return dir;
}

describe('the tab a run leaves open on a bot check (#1457)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it("hands back a dead run's tab and leaves a live session's alone", async () => {
    const dir = profileWith({
      parked: [
        { targetId: 'tab-live', engine: 'duckduckgo', pid: process.pid },
        { targetId: 'tab-dead', engine: 'brave', pid: deadPid() },
      ],
    });
    stubBrowserWithTargets(['tab-live', 'tab-dead']);
    const parked = await new ChromeHost({ profileDir: dir }).parkedTabs();
    expect(parked.map(p => [p.tab.targetId, p.engine])).toEqual([['tab-dead', 'brave']]);
    // Nothing is rewritten by the look alone: the record still belongs to the run that raised it.
    expect(readSearchState(dir).parked).toHaveLength(2);
  });

  it('leaves a tab it let go of open when a signal stops the run', async () => {
    const dir = profileWith({ parked: [{ targetId: 'kept', engine: 'brave', pid: deadPid() }] });
    stubBrowserWithTargets(['kept']);
    const [{ tab }] = await new ChromeHost({ profileDir: dir }).parkedTabs();
    await tab.detach();
    const requested: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      requested.push(url);
      return new Response('{}');
    });
    await closeOwnTabs();
    expect(requested.filter(url => url.endsWith('/kept'))).toEqual([]);
  });

  it('drops the record of a tab that is no longer there', async () => {
    const dir = profileWith({ parked: [{ targetId: 'gone', engine: 'brave', pid: deadPid() }] });
    stubBrowserWithTargets(['about:blank']);
    expect(await new ChromeHost({ profileDir: dir }).parkedTabs()).toEqual([]);
    expect(readSearchState(dir).parked).toEqual([]);
  });

  it('leaves the records alone when the browser is not answering at all', async () => {
    const dir = profileWith({ parked: [{ targetId: 'gone', engine: 'brave', pid: deadPid() }] });
    vi.stubGlobal('fetch', async () => {
      throw new Error('connection refused');
    });
    expect(await new ChromeHost({ profileDir: dir }).parkedTabs()).toEqual([]);
    expect(readSearchState(dir).parked).toHaveLength(1);
  });

  it('records a tab under this run, and forgets one it closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reika-search-'));
    stubBrowserWithTargets(['tab-1']);
    const host = new ChromeHost({ profileDir: dir });
    const tab = { targetId: 'tab-1' } as Parameters<ChromeHost['noteParkedTab']>[0];
    await host.noteParkedTab(tab, 'duckduckgo');
    expect(readSearchState(dir).parked).toEqual([
      { targetId: 'tab-1', engine: 'duckduckgo', pid: process.pid },
    ]);
    await host.forgetParkedTab(tab);
    expect(readSearchState(dir).parked).toEqual([]);
  });

  it('reads a corrupt or missing state file as no records rather than failing a search', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reika-search-'));
    expect(readSearchState(dir)).toEqual({ launchedBy: undefined, parked: [] });
    writeFileSync(join(dir, STATE_FILE), 'not json');
    expect(readSearchState(dir)).toEqual({ launchedBy: undefined, parked: [] });
  });
});

describe('a browser left behind by a run that is gone (#1457)', () => {
  const exitListenersBefore = process.listeners('exit');

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const listener of process.listeners('exit'))
      if (!exitListenersBefore.includes(listener)) process.off('exit', listener);
  });

  const addedExitListeners = () =>
    process.listeners('exit').filter(listener => !exitListenersBefore.includes(listener));

  // A browser already up on the port: this run reattaches to it rather than launching. The socket
  // never opens, so newTab stops right after the claim is decided.
  function stubBrowserUp(id = 'ours') {
    const version = JSON.stringify({ webSocketDebuggerUrl: `ws://x/devtools/browser/${id}` });
    vi.stubGlobal(
      'fetch',
      async (url: string) =>
        new Response(new URL(url).pathname === '/json/version' ? version : '[]'),
    );
    vi.stubGlobal(
      'WebSocket',
      class extends EventTarget {
        constructor() {
          super();
          queueMicrotask(() => this.dispatchEvent(new Event('error')));
        }
      },
    );
  }

  it('closes a browser a dead reika launched, which it only reattached to', async () => {
    const dir = profileWith({ launchedBy: deadPid(), browserId: 'ours', parked: [] });
    stubBrowserUp();
    await new ChromeHost({ profileDir: dir }).newTab().catch(() => undefined);
    expect(addedExitListeners()).toHaveLength(1);
    expect(readSearchState(dir).launchedBy).toBe(process.pid);
  });

  it("leaves the user's own Chrome alone, and another live reika's", async () => {
    const live = { launchedBy: process.pid, browserId: 'ours', parked: [] };
    for (const state of [{ parked: [] }, live]) {
      const dir = profileWith(state);
      stubBrowserUp();
      await new ChromeHost({ profileDir: dir }).newTab().catch(() => undefined);
      expect(addedExitListeners()).toEqual([]);
      vi.unstubAllGlobals();
    }
  });

  // The exit script closes Chrome without clearing the claim, so a stale one is the ordinary state.
  it("does not take the user's own Chrome for one an earlier run launched", async () => {
    const dir = profileWith({ launchedBy: deadPid(), browserId: 'ours', parked: [] });
    stubBrowserUp('the-users');
    await new ChromeHost({ profileDir: dir }).newTab().catch(() => undefined);
    expect(addedExitListeners()).toEqual([]);
  });

  it('arms the close before the browser is up, and records which browser it launched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reika-search-'));
    vi.stubGlobal('fetch', async () => {
      throw new Error('connection refused');
    });
    let armedAtSpawn = 0;
    spawnedDetached.mockImplementationOnce(() => {
      armedAtSpawn = addedExitListeners().length;
      stubBrowserUp('launched');
      return { unref() {} };
    });
    await new ChromeHost({ profileDir: dir, binary: '/bin/chrome' })
      .newTab()
      .catch(() => undefined);
    expect(armedAtSpawn).toBe(1);
    expect(readSearchState(dir)).toMatchObject({ launchedBy: process.pid, browserId: 'launched' });
  });
});
