import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { render } from 'ink-testing-library';
import type { Config, ContextBundle } from '../types.js';
import type * as ConfigModule from '../config.js';
import type * as LastStateModule from '../laststate.js';

// `/reika` is scenery: nothing it does may reach a turn, the scrollback or the input history.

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
  skillAuto: 'off',
  anon: false,
  sandbox: false,
};

const BUNDLE: ContextBundle = {
  projectSummary: '',
  repoMap: '',
  instructions: '',
  cwd: '/nonexistent/app-bloom-test',
  hash: 'deadbeef',
  fileIndex: [],
  ignore: { ignores: () => false } as unknown as ContextBundle['ignore'],
  skills: [],
};

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof ConfigModule>('../config.js');
  return { ...actual, loadConfig: () => CONFIG, resolveDefaultMode: () => 'agent' };
});

vi.mock('../context/bootstrap.js', async importActual => ({
  ...(await importActual<object>()),
  bootstrap: async () => BUNDLE,
}));

// The real module reads and writes ~/.config/reika/state.json (#365); the test must neither start
// in whoever ran it last's mode nor leave its own behind.
vi.mock('../laststate.js', async () => {
  const actual = await vi.importActual<typeof LastStateModule>('../laststate.js');
  return { ...actual, loadLastState: () => ({}), saveLastState: () => {} };
});
vi.mock('./pr.js', () => ({ resolvePr: async () => null }));

type TurnOpts = { onMessage: (m: unknown) => void; userInput: string };
// The real loop's first act: the prompt's own row, which is what says a conversation has begun.
const runTurn = vi.fn(async (opts: TurnOpts) => {
  opts.onMessage({ role: 'user', content: opts.userInput });
});
vi.mock('../agent/loop.js', () => ({ runTurn: (opts: TurnOpts) => runTurn(opts) }));

const { App } = await import('./App.js');

const tick = (ms = 60): Promise<void> => new Promise(r => setTimeout(r, ms));

function plain(frame: string | undefined): string {
  return (frame ?? '').replace(/\x1b\[[0-9;]*m/g, '');
}

async function mountApp() {
  const app = render(<App />);
  for (let i = 0; i < 400 && !plain(app.lastFrame()).includes('╭'); i++) await tick(25);
  if (!plain(app.lastFrame()).includes('╭')) throw new Error('App never finished loading');
  return app;
}

// See App.save.test.tsx: the input row only, and the write is retried until it echoes.
function inputLine(app: { lastFrame: () => string | undefined }): string {
  const rows = plain(app.lastFrame())
    .split('\n')
    .filter(l => l.includes('│') && /[>$] /.test(l));
  return rows[rows.length - 1] ?? '';
}

async function submit(
  app: { stdin: { write: (s: string) => void }; lastFrame: () => string | undefined },
  text: string,
) {
  for (let i = 0; i < 200 && !inputLine(app).includes(text); i++) {
    app.stdin.write(text);
    await tick(20);
  }
  if (!inputLine(app).includes(text)) throw new Error(`input never echoed: ${text}`);
  app.stdin.write('\r');
  await tick(120);
}

// Grass is the one row that is there from the first second to the last.
const GRASS = /^[ ,."|/\\\\]{20,}$/;
const blooming = (app: { lastFrame: () => string | undefined }): boolean =>
  plain(app.lastFrame())
    .split('\n')
    .some(row => row.trim() !== '' && GRASS.test(row));

describe('/reika', () => {
  // Braces: vitest runs a function a hook returns, and mockClear returns the mock.
  beforeEach(() => {
    runTurn.mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('blooms above the input, then leaves nothing behind', async () => {
    const app = await mountApp();
    const before = plain(app.lastFrame());
    await submit(app, '/reika');
    await tick(900);
    expect(blooming(app)).toBe(true);
    await tick(5200);
    expect(plain(app.lastFrame())).toBe(before);
    expect(runTurn).not.toHaveBeenCalled();
    // ↑ would bring back a recorded line.
    app.stdin.write('\x1b[A');
    await tick();
    expect(plain(app.lastFrame())).not.toContain('/reika');
    app.unmount();
  }, 15_000);

  it('gives way to a keypress, which still reaches the input', async () => {
    const app = await mountApp();
    await submit(app, '/reika');
    await tick(900);
    expect(blooming(app)).toBe(true);
    app.stdin.write('h');
    await tick();
    expect(blooming(app)).toBe(false);
    expect(inputLine(app)).toContain('h');
    app.unmount();
  });

  it('is not ended by the window losing focus', async () => {
    const app = await mountApp();
    await submit(app, '/reika');
    app.stdin.write('\x1b[O');
    await tick(900);
    expect(blooming(app)).toBe(true);
    app.unmount();
  });

  it('answers to the bare name only until the conversation begins', async () => {
    const app = await mountApp();
    await submit(app, 'Reika');
    await tick(900);
    expect(blooming(app)).toBe(true);
    expect(runTurn).not.toHaveBeenCalled();
    await submit(app, 'name the package');
    await vi.waitFor(() => expect(runTurn).toHaveBeenCalledTimes(1));
    await tick(200);
    await submit(app, 'reika');
    await vi.waitFor(() => expect(runTurn).toHaveBeenCalledTimes(2));
    await tick(900);
    expect(blooming(app)).toBe(false);
    app.unmount();
  }, 15_000);

  it('runs the bare name as a command in shell mode', async () => {
    const app = await mountApp();
    await submit(app, '/shell');
    // BUNDLE's folder does not exist, so this never starts a real reika.
    await submit(app, 'reika');
    await vi.waitFor(() => expect(plain(app.lastFrame())).toContain('$ reika'));
    expect(blooming(app)).toBe(false);
    app.unmount();
  });

  it('blooms at startup only when asked to', async () => {
    const quiet = await mountApp();
    await tick(900);
    expect(blooming(quiet)).toBe(false);
    quiet.unmount();
    vi.stubEnv('REIKA_BLOOM', '1');
    vi.stubEnv('REIKA_BASIC_GLYPHS', '0');
    const app = await mountApp();
    await tick(900);
    expect(blooming(app)).toBe(true);
    app.unmount();
  });
});
