import { describe, expect, it, vi } from 'vitest';
import type { Config, ToolCallProgress } from '../types.js';
import type { ChatCompletionChunk } from './transport.js';

const h = vi.hoisted(() => ({
  now: 0,
  chunks: [] as { at: number; delta: object }[],
  fail: false,
}));
vi.mock('./transport.js', () => ({
  streamChatCompletion: () =>
    (async function* () {
      for (const { at, delta } of h.chunks) {
        h.now = at;
        yield { choices: [{ delta }] } as ChatCompletionChunk;
      }
      if (h.fail) throw new Error('socket closed');
    })(),
}));

const { callModel } = await import('./client.js');

const config = { baseURL: 'http://localhost:8080/v1', apiKey: 'x', model: 'test' } as Config;
const call = (index: number, name: string | undefined, args: string) => ({
  tool_calls: [{ index, function: { ...(name ? { name } : {}), arguments: args } }],
});

async function progress(chunks: typeof h.chunks, fail = false) {
  h.chunks = chunks;
  h.fail = fail;
  const seen: (ToolCallProgress | undefined)[] = [];
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => h.now);
  try {
    await callModel({
      system: 's',
      history: [],
      tools: [],
      config,
      onToolCallProgress: p => seen.push(p),
    }).catch(() => {});
  } finally {
    clock.mockRestore();
  }
  return seen;
}

describe('onToolCallProgress', () => {
  it('says nothing for a call written within a second', async () => {
    expect(
      await progress([
        { at: 0, delta: call(0, 'read', '{"path":') },
        { at: 900, delta: call(0, undefined, '"a.ts"}') },
      ]),
    ).toEqual([]);
  });

  it('reports a long call once a second, then clears', async () => {
    expect(
      await progress([
        { at: 0, delta: call(0, 'bash', 'x'.repeat(10)) },
        { at: 1000, delta: call(0, undefined, 'x'.repeat(10)) },
        { at: 1500, delta: call(0, undefined, 'x'.repeat(10)) },
        { at: 2000, delta: call(0, undefined, 'x'.repeat(10)) },
      ]),
    ).toEqual([{ name: 'bash', chars: 20 }, { name: 'bash', chars: 40 }, undefined]);
  });

  it('names the call being written when a reply makes several', async () => {
    expect(
      await progress([
        { at: 0, delta: call(0, 'read', 'x'.repeat(50)) },
        { at: 1000, delta: call(1, 'write', 'x'.repeat(5)) },
      ]),
    ).toEqual([{ name: 'write', chars: 5 }, undefined]);
  });

  it('clears when the stream dies', async () => {
    const seen = await progress(
      [
        { at: 0, delta: call(0, 'bash', 'x') },
        { at: 1000, delta: call(0, undefined, 'x') },
      ],
      true,
    );
    expect(seen.at(-1)).toBeUndefined();
    expect(seen).toHaveLength(2);
  });
});
