import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { render } from 'ink-testing-library';
import type { Config, ContextBundle } from '../types.js';
import type * as ConfigModule from '../config.js';
import type * as LastStateModule from '../laststate.js';

// Esc stops a running turn from an empty box, but not when it is the first byte of an arrow key
// that a loaded pty split, and not while a line is being typed.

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
  pasteFetch: 'ask',
  skillAuto: 'off',
  anon: false,
  sandbox: false,
};

const BUNDLE: ContextBundle = {
  projectSummary: '',
  repoMap: '',
  instructions: '',
  cwd: '/tmp/app-escstop-test',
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

vi.mock('./clipboard.js', () => ({
  clipboardImageSupported: () => true,
  readClipboardImage: async () => Buffer.from('png'),
}));
vi.mock('../ocr/select.js', () => ({
  imageReader: () => async () => ({ ok: true, text: 'TEXT READ FROM THE SCREENSHOT' }),
  figureReader: () => undefined,
  pasteIsNative: () => false,
}));

const signals: AbortSignal[] = [];
const runTurn = vi.fn(
  (opts: { onMessage: (m: unknown) => void; userInput: string; signal?: AbortSignal }) =>
    new Promise<void>(resolve => {
      opts.onMessage({ role: 'user', content: opts.userInput });
      if (opts.signal) {
        signals.push(opts.signal);
        opts.signal.addEventListener('abort', () => resolve(), { once: true });
      }
    }),
);
vi.mock('../agent/loop.js', () => ({ runTurn: (...a: unknown[]) => runTurn(...(a as [never])) }));

const { App } = await import('./App.js');

function plain(frame: string | undefined): string {
  return (frame ?? '').replace(/\x1b\[[0-9;]*m/g, '');
}
const tick = (ms = 60): Promise<void> => new Promise(r => setTimeout(r, ms));

type Harness = { stdin: { write: (s: string) => void }; lastFrame: () => string | undefined };

async function mountApp() {
  const app = render(<App />);
  for (let i = 0; i < 400 && !plain(app.lastFrame()).includes('╭'); i++) await tick(25);
  if (!plain(app.lastFrame()).includes('╭')) throw new Error('App never finished loading');
  return app;
}

function inputLine(app: Harness): string {
  const rows = plain(app.lastFrame())
    .split('\n')
    .filter(l => l.includes('│') && l.includes('> '));
  return rows[rows.length - 1] ?? '';
}

async function type(app: Harness, text: string) {
  for (let i = 0; i < 200 && !inputLine(app).includes(text); i++) {
    app.stdin.write(text);
    await tick(20);
  }
  if (!inputLine(app).includes(text)) throw new Error(`input never echoed: ${text}`);
}

async function startTurn(app: Harness) {
  await type(app, 'go');
  app.stdin.write('\r');
  await tick(120);
  expect(runTurn).toHaveBeenCalledTimes(1);
  return signals[0];
}

const ESC = '\x1b';

describe('Esc stops a running turn', () => {
  beforeEach(() => {
    runTurn.mockClear();
    signals.length = 0;
  });

  it('aborts from an empty box', async () => {
    const app = await mountApp();
    const signal = await startTurn(app);
    app.stdin.write(ESC);
    await tick(200);
    expect(signal.aborted).toBe(true);
  });

  it('does not abort when the rest of a split arrow sequence follows', async () => {
    const app = await mountApp();
    const signal = await startTurn(app);
    app.stdin.write(ESC);
    await tick(10);
    app.stdin.write('[A');
    await tick(200);
    expect(signal.aborted).toBe(false);
    app.stdin.write('\x03');
    await tick(60);
  });

  it('does not abort while a line is being typed', async () => {
    const app = await mountApp();
    const signal = await startTurn(app);
    await type(app, 'next');
    app.stdin.write(ESC);
    await tick(200);
    expect(signal.aborted).toBe(false);
    app.stdin.write('\x03');
    await tick(60);
    app.stdin.write('\x03');
    await tick(60);
  });
});
