import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';
import type {
  ApprovalAnswer,
  ApprovalRequest,
  Config,
  ContextBundle,
  QuestionAnswer,
  QuestionRequest,
} from '../types.js';
import type * as ConfigModule from '../config.js';
import type * as LastStateModule from '../laststate.js';

// #1241: an image pasted into an `ask_user` answer or an approval's decline reason reached the
// model as the bare `[Image 1]` marker. The typed text stays what the row quotes; `expanded` is
// what the model is sent. Driven through the real App, since the ctrl-v and the dialog's field are
// both App wiring.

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
  cwd: '/tmp/app-answerattach-test',
  hash: 'deadbeef',
  fileIndex: [],
  ignore: { ignores: () => false } as unknown as ContextBundle['ignore'],
  skills: [],
};

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof ConfigModule>('../config.js');
  return { ...actual, loadConfig: () => ({ ...CONFIG }) };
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
const ocr = vi.hoisted(() => ({ hang: false, waiting: 0 }));
vi.mock('../ocr/select.js', () => ({
  imageReader: () => (_image: Uint8Array, signal?: AbortSignal) => {
    if (!ocr.hang) return Promise.resolve({ ok: true, text: 'TEXT READ FROM THE SCREENSHOT' });
    ocr.waiting++;
    return new Promise(resolve => {
      signal?.addEventListener('abort', () => {
        ocr.waiting--;
        resolve({ ok: false, reason: 'failed', detail: 'cancelled' });
      });
    });
  },
  figureReader: () => undefined,
  pasteIsNative: () => false,
}));

const QUESTION: QuestionRequest = {
  question: 'Which layout?',
  options: [{ label: 'Grid' }, { label: 'List' }],
};
const APPROVAL: ApprovalRequest = { tool: 'bash', subject: 'npm test', preview: 'npm test' };

type TurnOpts = {
  onMessage: (m: unknown) => void;
  userInput: string;
  requestApproval?: (req: ApprovalRequest) => Promise<ApprovalAnswer>;
  requestQuestion?: (req: QuestionRequest) => Promise<QuestionAnswer | null>;
};

const answers: unknown[] = [];
const runTurn = vi.fn(async (opts: TurnOpts) => {
  opts.onMessage({ role: 'user', content: opts.userInput });
  if (opts.userInput.includes('ask')) answers.push(await opts.requestQuestion!(QUESTION));
  else answers.push(await opts.requestApproval!(APPROVAL));
});
vi.mock('../agent/loop.js', () => ({ runTurn: (...a: unknown[]) => runTurn(...(a as [never])) }));

const { App } = await import('./App.js');

function plain(frame: string | undefined): string {
  return (frame ?? '').replace(/\x1b\[[0-9;]*m/g, '');
}
const tick = (ms = 60): Promise<void> => new Promise(r => setTimeout(r, ms));

type Harness = { stdin: { write: (s: string) => void }; lastFrame: () => string | undefined };

async function until(app: Harness, want: string, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (plain(app.lastFrame()).includes(want)) return;
    await tick(20);
  }
  throw new Error(`never saw ${what} (${JSON.stringify(want)}):\n${plain(app.lastFrame())}`);
}

async function press(app: Harness, key: string, want?: string, what = ''): Promise<void> {
  app.stdin.write(key);
  await tick();
  if (want) await until(app, want, what || want);
}

const CTRL_V = '\x16';
const DOWN = '\x1b[B';

async function mountApp() {
  const app = render(<App />);
  for (let i = 0; i < 400 && !plain(app.lastFrame()).includes('╭'); i++) await tick(25);
  if (!plain(app.lastFrame()).includes('╭')) throw new Error('App never finished loading');
  return app;
}

async function send(app: Harness, prompt: string): Promise<void> {
  for (let i = 0; i < 200 && !plain(app.lastFrame()).includes(prompt); i++) {
    app.stdin.write(prompt);
    await tick(20);
  }
  await press(app, '\r');
}

async function answered(): Promise<unknown> {
  for (let i = 0; i < 100 && answers.length === 0; i++) await tick(20);
  return answers[0];
}

describe('a pasted image in a typed answer (#1241)', () => {
  beforeEach(() => {
    runTurn.mockClear();
    answers.length = 0;
  });

  it("carries the image's text with an ask_user answer", async () => {
    const app = await mountApp();
    await send(app, 'ask me');
    await until(app, 'Which layout?', 'the question dialog');
    await press(app, '3', '› 3. Something else', 'the own-answer row');
    await press(app, '\r', 'Type your answer below.', 'the answer field');
    await press(app, 'like this', 'like this', 'the typed answer');
    await press(app, CTRL_V, 'Attached [Image 1]', 'the attachment receipt');
    await press(app, '\r');
    const a = (await answered()) as QuestionAnswer;
    expect(a.text).toBe('like this [Image 1]');
    expect(a.expanded).toContain('<image id="1" source="clipboard">');
    expect(a.expanded).toContain('TEXT READ FROM THE SCREENSHOT');
    expect(a.expanded).toContain('like this [Image 1]');
    app.unmount();
  });

  it("carries the image's text with a decline reason", async () => {
    const app = await mountApp();
    await send(app, 'run it');
    await until(app, 'Decline, and say what to do instead', 'the approval dialog');
    for (let i = 0; i < 3; i++) await press(app, DOWN);
    await press(app, '\r', 'type what to do instead below', 'the reason field');
    await press(app, 'see', 'see', 'the typed reason');
    await press(app, CTRL_V, 'Attached [Image 1]', 'the attachment receipt');
    await press(app, '\r');
    const a = (await answered()) as { feedback: string; expanded?: string };
    expect(a.feedback).toBe('see [Image 1]');
    expect(a.expanded).toContain('TEXT READ FROM THE SCREENSHOT');
    app.unmount();
  });

  it('sends a plain answer with no expanded copy', async () => {
    const app = await mountApp();
    await send(app, 'ask me');
    await until(app, 'Which layout?', 'the question dialog');
    await press(app, '3', '› 3. Something else', 'the own-answer row');
    await press(app, '\r', 'Type your answer below.', 'the answer field');
    await press(app, 'cards', 'cards', 'the typed answer');
    await press(app, '\r');
    expect(await answered()).toEqual({ text: 'cards' });
    app.unmount();
  });

  // The read never answers on its own, as a hung vision server would not.
  it('ctrl-c ends a hung paste, and the next paste goes through', async () => {
    const app = await mountApp();
    ocr.hang = true;
    app.stdin.write(CTRL_V);
    await until(app, 'Extracting text', 'the read spinner');
    ocr.hang = false;
    await press(app, '\x03', 'Image paste cancelled.', 'the cancel receipt');
    await press(app, CTRL_V, 'Attached [Image 1]', 'the attachment receipt');
    app.unmount();
  });

  it('shows the prompt while its image is described, and drops the row on a cancel', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reika-sending-'));
    const shot = join(dir, 'shot.png');
    await writeFile(shot, 'png');
    CONFIG.visionModel = 'vis';
    const app = await mountApp();
    ocr.hang = true;
    try {
      await send(app, `@${shot}`);
      await until(app, 'Describing image with vis', 'the wait label');
      expect(plain(app.lastFrame())).toContain('sending › @/');
      await press(app, '\x03', 'Cancelled. The prompt was not sent.', 'the cancel receipt');
      expect(plain(app.lastFrame())).not.toContain('sending ›');
      await until(app, 'shot.png', 'the prompt back in the box');
    } finally {
      ocr.hang = false;
      delete CONFIG.visionModel;
      app.unmount();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('ctrl-c ends a prompt whose image is still being read, and puts it back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reika-cancel-'));
    const shot = join(dir, 'shot.png');
    await writeFile(shot, 'png');
    const app = await mountApp();
    ocr.hang = true;
    try {
      await send(app, `@${shot}`);
      for (let i = 0; i < 100 && ocr.waiting === 0; i++) await tick(20);
      expect(ocr.waiting).toBe(1);
      expect(plain(app.lastFrame())).not.toContain('shot.png');
      await press(app, '\x03', 'Cancelled. The prompt was not sent.', 'the cancel receipt');
      await until(app, 'shot.png', 'the prompt back in the box');
      expect(runTurn).not.toHaveBeenCalled();
    } finally {
      ocr.hang = false;
      app.unmount();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
