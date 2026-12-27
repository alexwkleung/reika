import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import React from 'react';
import { render } from 'ink-testing-library';
import type { Config, ContextBundle, PromptProgress, ToolCallProgress } from '../types.js';
import type * as ConfigModule from '../config.js';
import type * as LastStateModule from '../laststate.js';
import type * as WorkingModule from './Working.js';
import { theme } from './theme.js';

// The prefill label against the typecheck linger (#914) and the recovery label (#916), through the
// real App: all are label state in App's own chain, and a test of Working alone cannot see which
// one wins.

const CONFIG: Config = {
  baseURL: 'http://127.0.0.1:1/v1',
  apiKey: 'test',
  model: 'test-model',
  models: ['test-model'],
  maxTurns: 10,
  repoMapBudget: 1000,
  autoApprove: 'off',
  subagentMaxTurns: 5,
  profiles: {
    default: { model: 'test-model', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test' },
  },
  minGenTokens: 512,
  reasoningRounds: 1,
  maxSearchesPerTurn: 3,
  maxFetchesPerTurn: 3,
  bashTimeoutMs: 1000,
  bashIdleMs: 1000,
  pasteFetch: 'off',
  skillAuto: 'ask',
  anon: false,
  sandbox: false,
};

const BUNDLE: ContextBundle = {
  projectSummary: '',
  repoMap: '',
  instructions: '',
  cwd: '/tmp/app-prefilllabel-test',
  hash: 'deadbeef',
  fileIndex: [],
  ignore: { ignores: () => false } as unknown as ContextBundle['ignore'],
  skills: [],
};

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof ConfigModule>('../config.js');
  return { ...actual, loadConfig: () => CONFIG };
});
vi.mock('../context/bootstrap.js', async importActual => ({
  ...(await importActual<object>()),
  bootstrap: async () => BUNDLE,
}));
vi.mock('../laststate.js', async () => {
  const actual = await vi.importActual<typeof LastStateModule>('../laststate.js');
  return { ...actual, loadLastState: () => ({}), saveLastState: () => {} };
});
vi.mock('./pr.js', () => ({ resolvePr: async () => null }));
// The label text is in the frame but a test frame carries no color, so the accent is read off the prop.
let workingAccent: string | undefined;
vi.mock('./Working.js', async importActual => {
  const actual = await importActual<typeof WorkingModule>();
  return {
    ...actual,
    Working: (props: Parameters<typeof actual.Working>[0]) => {
      workingAccent = props.accent;
      return actual.Working(props);
    },
  };
});

type Turn = {
  onMessage: (m: unknown) => void;
  userInput: string;
  onTypecheck?: (checking: boolean) => void;
  onRecovering?: (active: boolean) => void;
  onBackgroundWait?: (tasks: number) => void;
  onPromptProgress?: (p: PromptProgress | undefined) => void;
  onRateLimitWait?: (msLeft: number) => void;
  onToolCallProgress?: (p: ToolCallProgress | undefined) => void;
  onStreamStall?: (quietMs: number, offline: boolean, noDataMs: number) => void;
  onSubagent?: (active: boolean) => void;
};
let turn: Turn | undefined;
let finishTurn: () => void = () => {};
const runTurn = vi.fn(
  (opts: Turn) =>
    new Promise<void>(resolve => {
      opts.onMessage({ role: 'user', content: opts.userInput });
      turn = opts;
      finishTurn = resolve;
    }),
);
vi.mock('../agent/loop.js', () => ({ runTurn: (...a: unknown[]) => runTurn(...(a as [never])) }));

const { App, TYPECHECK_LINGER_MS } = await import('./App.js');

const plain = (frame: string | undefined) => (frame ?? '').replace(/\x1b\[[0-9;]*m/g, '');
const wait = (ms = 25): Promise<void> => new Promise(r => setTimeout(r, ms));

const LONG = { total: 20000, cached: 0, processed: 0, elapsedMs: 0 };
const SHORT = { total: 20000, cached: 19900, processed: 19900, elapsedMs: 0 };

// A write can beat the input's stdin listener, so keep typing until the text echoes.
async function busyApp() {
  const app = render(<App />);
  for (let i = 0; i < 400 && !plain(app.lastFrame()).includes('╭'); i++) await wait();
  for (let i = 0; i < 200 && !plain(app.lastFrame()).includes('hello'); i++) {
    app.stdin.write('hello');
    await wait();
  }
  app.stdin.write('\r');
  for (let i = 0; i < 400 && !turn; i++) await wait();
  if (!turn) throw new Error('the turn never started');
  return app;
}

async function waitFor(app: Awaited<ReturnType<typeof busyApp>>, text: string) {
  for (let i = 0; i < 400 && !plain(app.lastFrame()).includes(text); i++) await wait();
  expect(plain(app.lastFrame())).toContain(text);
}

// Asserted on the timer rather than the frame, so a slow runner passing 650ms cannot decide it.
function lingerTimer(setTimeoutSpy: MockInstance<typeof setTimeout>) {
  const at = setTimeoutSpy.mock.calls.findIndex(call => call[1] === TYPECHECK_LINGER_MS);
  expect(at).toBeGreaterThanOrEqual(0);
  return setTimeoutSpy.mock.results[at].value as NodeJS.Timeout;
}

describe('prefill label handoff (#914)', { timeout: 30_000 }, () => {
  beforeEach(() => {
    turn = undefined;
    runTurn.mockClear();
  });
  afterEach(() => {
    finishTurn();
    vi.restoreAllMocks();
  });

  it("ends a finished check's linger", async () => {
    const app = await busyApp();
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    turn!.onTypecheck!(true);
    turn!.onTypecheck!(false);
    const timer = lingerTimer(setSpy);
    turn!.onPromptProgress!(LONG);
    expect(clearSpy).toHaveBeenCalledWith(timer);
    await waitFor(app, 'Processing context 0%');
    expect(plain(app.lastFrame())).not.toContain('Typechecking');
    app.unmount();
  });

  it('leaves a running check its label', async () => {
    const app = await busyApp();
    turn!.onTypecheck!(true);
    turn!.onPromptProgress!(LONG);
    await waitFor(app, 'Typechecking');
    expect(plain(app.lastFrame())).not.toContain('Processing context');
    turn!.onTypecheck!(false);
    app.unmount();
  });

  it('keeps the linger for a round too short to name', async () => {
    const app = await busyApp();
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    turn!.onTypecheck!(true);
    turn!.onTypecheck!(false);
    const timer = lingerTimer(setSpy);
    turn!.onPromptProgress!(SHORT);
    expect(clearSpy).not.toHaveBeenCalledWith(timer);
    app.unmount();
  });
});

describe('prefill label during a recovery round (#916)', { timeout: 30_000 }, () => {
  beforeEach(() => {
    turn = undefined;
    runTurn.mockClear();
  });
  afterEach(() => {
    finishTurn();
    vi.restoreAllMocks();
  });

  it('names the prefill, then hands back to the recovery label until the round ends', async () => {
    const app = await busyApp();
    turn!.onRecovering!(true);
    await waitFor(app, 'Recovering from a loop');
    expect(workingAccent).toBe(theme.info);

    turn!.onPromptProgress!(LONG);
    await waitFor(app, 'Processing context 0%');
    expect(plain(app.lastFrame())).not.toContain('Recovering from a loop');
    expect(workingAccent).toBe(theme.prefill);

    turn!.onPromptProgress!(undefined);
    await waitFor(app, 'Recovering from a loop');
    expect(workingAccent).toBe(theme.info);

    turn!.onRecovering!(false);
    for (let i = 0; i < 400 && plain(app.lastFrame()).includes('Recovering'); i++) await wait();
    expect(plain(app.lastFrame())).not.toContain('Recovering from a loop');
    app.unmount();
  });

  it('keeps the recovery label for a prefill too short to name', async () => {
    const app = await busyApp();
    turn!.onRecovering!(true);
    turn!.onPromptProgress!(SHORT);
    await waitFor(app, 'Recovering from a loop');
    expect(plain(app.lastFrame())).not.toContain('Processing context');
    expect(workingAccent).toBe(theme.info);
    turn!.onRecovering!(false);
    app.unmount();
  });
});

describe('background task hold (#1174)', { timeout: 30_000 }, () => {
  beforeEach(() => {
    turn = undefined;
    runTurn.mockClear();
  });
  afterEach(() => finishTurn());

  it('labels the spinner while the turn waits, and drops the label after', async () => {
    const app = await busyApp();
    turn!.onBackgroundWait!(1);
    await waitFor(app, 'Waiting for a background task');
    turn!.onBackgroundWait!(0);
    await wait(100);
    expect(plain(app.lastFrame())).not.toContain('Waiting for a background task');
    app.unmount();
  });
});

// A rate-limited request waiting out its Retry-After (#1312): progress, so the busy label names it
// and counts down, and the label goes when the wait does.
describe('rate limit wait (#1312)', { timeout: 30_000 }, () => {
  beforeEach(() => {
    turn = undefined;
    runTurn.mockClear();
  });
  afterEach(() => finishTurn());

  it('labels the spinner with the wait, counts it down, and drops it after', async () => {
    const app = await busyApp();
    turn!.onRateLimitWait!(12_000);
    await waitFor(app, 'Rate limited, retrying in 12s');
    expect(workingAccent).toBe(theme.info);
    turn!.onRateLimitWait!(11_000);
    await waitFor(app, 'Rate limited, retrying in 11s');
    turn!.onRateLimitWait!(0);
    await wait(100);
    expect(plain(app.lastFrame())).not.toContain('Rate limited');
    app.unmount();
  });

  it("ends a finished check's linger, so the wait is not shown behind Typechecking", async () => {
    const app = await busyApp();
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    turn!.onTypecheck!(true);
    turn!.onTypecheck!(false);
    const timer = lingerTimer(setSpy);
    turn!.onRateLimitWait!(12_000);
    expect(clearSpy).toHaveBeenCalledWith(timer);
    await waitFor(app, 'Rate limited, retrying in 12s');
    expect(plain(app.lastFrame())).not.toContain('Typechecking');
    app.unmount();
  });
});

describe('the label for a call being written', { timeout: 30_000 }, () => {
  beforeEach(() => {
    turn = undefined;
    runTurn.mockClear();
  });
  afterEach(() => finishTurn());

  it("names it over a subagent's label, then hands back", async () => {
    const app = await busyApp();
    turn!.onSubagent!(true);
    await waitFor(app, 'Subagent working');
    turn!.onToolCallProgress!({ name: 'bash', chars: 17003 });
    await waitFor(app, 'Writing tool call (bash) · 17k chars');
    expect(workingAccent).toBe(theme.subagent);
    turn!.onToolCallProgress!(undefined);
    await waitFor(app, 'Subagent working');
    app.unmount();
  });

  it('gives way to a stalled stream, and comes back when output resumes', async () => {
    const app = await busyApp();
    turn!.onToolCallProgress!({ name: 'bash', chars: 4200 });
    await waitFor(app, 'Writing tool call (bash)');
    turn!.onStreamStall!(3000, false, 3000);
    await waitFor(app, 'Waiting 3s for the API');
    expect(workingAccent).toBe(theme.info);
    turn!.onStreamStall!(0, false, 0);
    await waitFor(app, 'Writing tool call (bash)');
    app.unmount();
  });

  it('names a lost connection after a long silence, and offline with no route', async () => {
    const app = await busyApp();
    turn!.onToolCallProgress!({ name: 'bash', chars: 4200 });
    await waitFor(app, 'Writing tool call (bash)');
    turn!.onStreamStall!(45_000, false, 45_000);
    await waitFor(app, 'No data for 45s — connection may be lost');
    expect(workingAccent).toBe(theme.info);
    turn!.onStreamStall!(45_000, true, 45_000);
    await waitFor(app, 'No data for 45s — offline');
    turn!.onStreamStall!(0, false, 0);
    await waitFor(app, 'Writing tool call (bash)');
    app.unmount();
  });
});
