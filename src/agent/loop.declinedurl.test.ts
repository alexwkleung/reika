import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ignore from 'ignore';
import type { ModelResponse } from '../provider/client.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message } from '../types.js';

// #1307: a "no" in the pasted-link confirm dialog also covers the model's own fetch_url on that
// link for the rest of the turn, with a result saying the user declined it — and only that turn.
const h = vi.hoisted(() => ({ scripted: [] as ModelResponse[] }));
vi.mock('../provider/client.js', () => ({
  callModel: vi.fn(async () => h.scripted.shift() ?? { content: 'done', toolCalls: undefined }),
}));

const { fetchUrlTool, resetSavedPages } = await import('../tools/fetch.js');
const { runTurn } = await import('./loop.js');

const URL_ = 'https://example.com/unsubscribe?t=abc123';
const originalFetch = globalThis.fetch;

beforeEach(() => {
  h.scripted.length = 0;
  resetSavedPages();
  vi.stubEnv('REIKA_SPILL', '0');
  globalThis.fetch = vi.fn(
    async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => '<html><body><p>hi page</p></body></html>',
      }) as unknown as Response,
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllEnvs();
});

const bundle: ContextBundle = {
  projectSummary: '',
  repoMap: '',
  instructions: '',
  cwd: tmpdir(),
  hash: 'test',
  fileIndex: [],
  ignore: ignore(),
  skills: [],
};

const config: Config = {
  baseURL: 'http://localhost',
  apiKey: 'x',
  model: 'test',
  models: ['test'],
  maxTurns: 10,
  repoMapBudget: 1000,
  autoApprove: 'bypass',
  subagentMaxTurns: 5,
  profiles: {},
  minGenTokens: 1024,
  reasoningRounds: 1,
  maxSearchesPerTurn: 0,
  maxFetchesPerTurn: 5,
  bashTimeoutMs: 5000,
  bashIdleMs: 5000,
  pasteFetch: 'off',
  skillAuto: 'off',
  anon: false,
  sandbox: false,
};

const toolResults = (history: Message[]) =>
  history.filter((m): m is Extract<Message, { role: 'tool' }> => m.role === 'tool');

describe('declined pasted links cover fetch_url for the turn (#1307)', () => {
  it('refuses the fetch after a decline, and the next turn can fetch it', async () => {
    const history: Message[] = [];
    h.scripted.push(
      { content: '', toolCalls: [{ id: 'a', name: 'fetch_url', args: { url: URL_ } }] },
      { content: 'done' },
    );
    await runTurn({
      userInput: `why did I get this email ${URL_}`,
      declinedUrls: [URL_],
      history,
      bundle,
      config,
      tools: [fetchUrlTool],
      payloads: new PayloadStore(),
      onMessage: () => {},
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    const [declined] = toolResults(history);
    expect(declined.summary).toContain('Fetch declined by user');
    expect(declined.summary).toContain(URL_);

    h.scripted.push(
      { content: '', toolCalls: [{ id: 'b', name: 'fetch_url', args: { url: URL_ } }] },
      { content: 'done' },
    );
    await runTurn({
      userInput: `ok, read ${URL_}`,
      history,
      bundle,
      config,
      tools: [fetchUrlTool],
      payloads: new PayloadStore(),
      onMessage: () => {},
    });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const fetched = toolResults(history).at(-1)!;
    expect(fetched.summary).toMatch(/^Fetched https:\/\/example\.com\/unsubscribe\?t=abc123/);
  });

  it('matches the declined link in its canonical form', async () => {
    const history: Message[] = [];
    h.scripted.push(
      { content: '', toolCalls: [{ id: 'a', name: 'fetch_url', args: { url: URL_ } }] },
      { content: 'done' },
    );
    await runTurn({
      userInput: `why did I get this email ${URL_}`,
      // As the dialog reports it (extracted from the prompt), the loop canonicalises both sides.
      declinedUrls: ['HTTPS://Example.com/unsubscribe?t=abc123'],
      history,
      bundle,
      config,
      tools: [fetchUrlTool],
      payloads: new PayloadStore(),
      onMessage: () => {},
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(toolResults(history)[0].summary).toContain('Fetch declined by user');
  });
});
