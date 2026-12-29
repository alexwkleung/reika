import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../types.js';
import type { ChatCompletionChunk } from './transport.js';

const h = vi.hoisted(() => ({
  // No delta: a keep-alive comment, which reaches the client as bytes and no chunk.
  chunks: [] as { after: number; delta?: object }[],
  fail: false,
  offline: false,
}));
vi.mock('./transport.js', () => ({
  streamChatCompletion: (opts: { onBytes?: () => void }) =>
    (async function* () {
      for (const { after, delta } of h.chunks) {
        await new Promise(resolve => setTimeout(resolve, after));
        opts.onBytes?.();
        if (delta) yield { choices: [{ delta }] } as ChatCompletionChunk;
      }
      if (h.fail) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        throw new Error('socket closed');
      }
    })(),
}));
// The real one reads this machine's interfaces; the stall callback reports what it says (#1410).
vi.mock('../tools/_net.js', () => ({ isOffline: () => h.offline }));

const { callModel } = await import('./client.js');

// What the route check said at each report, parallel to the numbers `stalls` returns.
let offlines: boolean[] = [];
let noData: number[] = [];

async function stalls(chunks: typeof h.chunks, baseURL = 'https://api.example.com/v1') {
  h.chunks = chunks;
  const seen: number[] = [];
  offlines = [];
  noData = [];
  const done = callModel({
    system: 's',
    history: [],
    tools: [],
    config: { baseURL, apiKey: 'x', model: 'test' } as Config,
    onStreamStall: (ms, offline, noDataMs) => {
      seen.push(ms);
      offlines.push(offline);
      noData.push(noDataMs);
    },
  }).catch(() => {});
  await vi.runAllTimersAsync();
  await done;
  return seen;
}

const args = (text: string) => ({
  tool_calls: [{ index: 0, function: { name: 'bash', arguments: text } }],
});

describe('onStreamStall', () => {
  beforeEach(() => {
    h.fail = false;
    h.offline = false;
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('counts a silence part-way through a reply, then clears when output resumes', async () => {
    expect(
      await stalls([
        { after: 0, delta: { reasoning_content: 'a' } },
        { after: 2500, delta: args('{}') },
      ]),
    ).toEqual([1000, 2000, 0]);
  });

  it('says nothing about the wait for the first token', async () => {
    expect(await stalls([{ after: 9000, delta: { content: 'a' } }])).toEqual([]);
  });

  it('says nothing while output keeps arriving, tool-call arguments included', async () => {
    expect(
      await stalls([
        { after: 0, delta: { content: 'a' } },
        { after: 900, delta: args('{') },
        { after: 900, delta: args('}') },
      ]),
    ).toEqual([]);
  });

  it('keeps counting through chunks that carry no output', async () => {
    expect(
      await stalls([
        { after: 0, delta: { content: 'a' } },
        { after: 800, delta: {} },
        { after: 800, delta: { content: 'b' } },
      ]),
    ).toEqual([1000, 0]);
  });

  it('stays off for a local engine', async () => {
    expect(
      await stalls(
        [
          { after: 0, delta: { content: 'a' } },
          { after: 3000, delta: { content: 'b' } },
        ],
        'http://localhost:9931/v1',
      ),
    ).toEqual([]);
  });

  it('reports whether the machine still has a route with each silence, never with 0', async () => {
    h.offline = true;
    expect(
      await stalls([
        { after: 0, delta: { content: 'a' } },
        { after: 2500, delta: { content: 'b' } },
      ]),
    ).toEqual([1000, 2000, 0]);
    expect(offlines).toEqual([true, true, false]);
  });

  it('counts time without bytes apart from time without output (#1410)', async () => {
    expect(
      await stalls([
        { after: 0, delta: { content: 'a' } },
        { after: 2500 },
        { after: 2000, delta: { content: 'b' } },
      ]),
    ).toEqual([1000, 2000, 3000, 4000, 0]);
    expect(noData).toEqual([1000, 2000, 0, 1000, 0]);
  });

  it('clears when the stream dies', async () => {
    h.fail = true;
    expect(await stalls([{ after: 0, delta: { content: 'a' } }])).toEqual([1000, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
