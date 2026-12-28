import { describe, expect, it, vi, afterEach } from 'vitest';
import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import {
  DEFAULT_BASE_URL,
  SESSION_ID,
  createSSEDecoder,
  parseRetryAfter,
  rateLimitWaitMs,
  streamChatCompletion,
  tokenize,
} from './transport.js';
import type { ChatCompletionChunk, ChatCompletionRequest, SSEEvent } from './transport.js';
import { resetStreamDispatcher } from './dispatcher.js';
import { StreamDroppedError, StreamEndedShortError } from './streamdropped.js';
import { API_USER_AGENT } from '../version.js';

const enc = new TextEncoder();

// Feed a string to the decoder, optionally splitting it into byte fragments at the given
// boundaries, to simulate arbitrary network read boundaries.
function decodeAll(text: string, splitAt: number[] = []): SSEEvent[] {
  const bytes = enc.encode(text);
  const cuts = [0, ...splitAt, bytes.length];
  const decoder = createSSEDecoder();
  const events: SSEEvent[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    events.push(...decoder.push(bytes.slice(cuts[i], cuts[i + 1])));
  }
  events.push(...decoder.flush());
  return events;
}

function chunks(events: SSEEvent[]): ChatCompletionChunk[] {
  return events
    .filter(e => e.kind === 'chunk')
    .map(e => (e as { chunk: ChatCompletionChunk }).chunk);
}

describe('createSSEDecoder', () => {
  it('decodes a simple data frame', () => {
    const events = decodeAll('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    expect(chunks(events)).toHaveLength(1);
    expect(chunks(events)[0].choices?.[0]?.delta?.content).toBe('hi');
  });

  it('emits a done event for [DONE]', () => {
    const events = decodeAll('data: {"choices":[]}\n\ndata: [DONE]\n\n');
    expect(events.map(e => e.kind)).toEqual(['chunk', 'done']);
  });

  it('reassembles a frame split across reads at an arbitrary byte boundary', () => {
    const frame = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n';
    // Split mid-JSON — the decoder must buffer until the newline arrives.
    for (const cut of [5, 20, frame.length - 3]) {
      const out = chunks(decodeAll(frame, [cut]));
      expect(out).toHaveLength(1);
      expect(out[0].choices?.[0]?.delta?.content).toBe('hello');
    }
  });

  it('reassembles a multi-byte UTF-8 char split across two reads', () => {
    // "café" — the é is two bytes; cut between them so a naive per-chunk decode would corrupt it.
    const frame = 'data: {"choices":[{"delta":{"content":"café"}}]}\n\n';
    const bytes = enc.encode(frame);
    const eIdx = frame.indexOf('é');
    // Byte offset of the first byte of é (ASCII prefix means char index == byte index here).
    const out = chunks(decodeAll(frame, [eIdx + 1]));
    expect(out[0].choices?.[0]?.delta?.content).toBe('café');
    expect(bytes.length).toBeGreaterThan(frame.length); // sanity: é really is multi-byte
  });

  it('skips keep-alive comment lines and non-data fields', () => {
    const text = ': keep-alive\nevent: message\ndata: {"choices":[{"delta":{"content":"x"}}]}\n\n';
    const out = chunks(decodeAll(text));
    expect(out).toHaveLength(1);
    expect(out[0].choices?.[0]?.delta?.content).toBe('x');
  });

  it('tolerates CRLF line endings', () => {
    const out = chunks(decodeAll('data: {"choices":[{"delta":{"content":"y"}}]}\r\n\r\n'));
    expect(out).toHaveLength(1);
    expect(out[0].choices?.[0]?.delta?.content).toBe('y');
  });

  it('parses a trailing frame with no terminating newline on flush', () => {
    const out = chunks(decodeAll('data: {"choices":[{"delta":{"content":"tail"}}]}'));
    expect(out).toHaveLength(1);
    expect(out[0].choices?.[0]?.delta?.content).toBe('tail');
  });

  it('drops an unparseable frame without crashing the stream', () => {
    const text = 'data: {bad json\n\ndata: {"choices":[{"delta":{"content":"ok"}}]}\n\n';
    const out = chunks(decodeAll(text));
    expect(out).toHaveLength(1);
    expect(out[0].choices?.[0]?.delta?.content).toBe('ok');
  });

  it('decodes a usage-only final frame (cache + tokens)', () => {
    const text =
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,' +
      '"prompt_tokens_details":{"cached_tokens":4}}}\n\n';
    const u = chunks(decodeAll(text))[0].usage;
    expect(u?.prompt_tokens).toBe(10);
    expect(u?.prompt_tokens_details?.cached_tokens).toBe(4);
  });

  it('handles multiple frames delivered in one read', () => {
    const text =
      'data: {"choices":[{"delta":{"content":"a"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"b"}}]}\n\n';
    const out = chunks(decodeAll(text));
    expect(out.map(c => c.choices?.[0]?.delta?.content)).toEqual(['a', 'b']);
  });
});

describe('tokenize', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('posts to /tokenize at the server root, stripping a trailing /v1', async () => {
    const fetchMock = vi.fn(
      async (_url: string) => new Response(JSON.stringify({ tokens: [1, 2, 3] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const ids = await tokenize({
      baseURL: 'http://localhost:8080/v1',
      apiKey: '',
      content: ' word',
    });
    expect(ids).toEqual([1, 2, 3]);
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:8080/tokenize');
  });

  it('returns null on a non-2xx (endpoint absent on this backend)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 404 })),
    );
    expect(await tokenize({ baseURL: 'http://x/v1', apiKey: '', content: 'a' })).toBeNull();
  });

  it('returns null on an unrecognized response shape', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ nope: 1 }), { status: 200 })),
    );
    expect(await tokenize({ baseURL: 'http://x/v1', apiKey: '', content: 'a' })).toBeNull();
  });

  it('returns null on a network error rather than throwing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    expect(await tokenize({ baseURL: 'http://x/v1', apiKey: '', content: 'a' })).toBeNull();
  });
});

// The silent-stream timeout (issue #186), end to end against a real socket: undici's own timers
// are what fire, so a stub can't prove this. `respond` decides what the server does with the
// request — return without writing to hang the client the way a prefilling llama.cpp does.
async function withServer(
  respond: (res: ServerResponse) => void,
  run: (baseURL: string, requests: () => number) => Promise<void>,
): Promise<void> {
  let requests = 0;
  const server: Server = createServer((_req, res) => {
    requests++;
    respond(res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  try {
    await run(`http://127.0.0.1:${port}/v1`, () => requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

describe('a connection lost mid-reply', () => {
  it('says the connection dropped, and does not ask again itself', async () => {
    await withServer(
      res => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
        setTimeout(() => res.destroy(), 20);
      },
      async (baseURL, requests) => {
        const failure = await drain(baseURL).catch(e => e);
        expect(failure).toBeInstanceOf(StreamDroppedError);
        expect(failure.message).toContain('dropped part-way through the reply');
        expect(failure.message).toContain(baseURL);
        expect(requests()).toBe(1);
      },
    );
  });
});

describe('a stream closed cleanly mid-reply', () => {
  it('raises a dropped-reply error naming the missing terminator', async () => {
    await withServer(
      res => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
        res.end();
      },
      async (baseURL, requests) => {
        const failure = await drain(baseURL).catch(e => e);
        expect(failure).toBeInstanceOf(StreamEndedShortError);
        expect(failure).toBeInstanceOf(StreamDroppedError);
        expect(failure.message).toContain(baseURL);
        expect(failure.message).toContain('no finish_reason and no [DONE]');
        expect(requests()).toBe(1);
      },
    );
  });

  it('takes a finish_reason as the end of a stream that sends no [DONE]', async () => {
    await withServer(
      res => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n');
        res.end();
      },
      async baseURL => {
        expect(await drain(baseURL)).toBe('hi');
      },
    );
  });
});

const BODY: ChatCompletionRequest = { model: 'm', messages: [], stream: true };

async function drain(
  baseURL: string,
  apiKey = '',
  opts: {
    signal?: AbortSignal;
    onRateLimitWait?: (msLeft: number) => void;
    onBytes?: () => void;
  } = {},
): Promise<string> {
  let text = '';
  for await (const chunk of streamChatCompletion({ baseURL, apiKey, body: BODY, ...opts })) {
    text += chunk.choices?.[0]?.delta?.content ?? '';
  }
  return text;
}

describe('onBytes (#1410)', () => {
  it('reports a keep-alive comment, which yields no chunk', async () => {
    await withServer(
      res => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
        setTimeout(() => res.write(': keep-alive\n\n'), 50);
        setTimeout(() => res.end('data: [DONE]\n\n'), 100);
      },
      async baseURL => {
        let reads = 0;
        expect(await drain(baseURL, '', { onBytes: () => reads++ })).toBe('hi');
        expect(reads).toBe(3);
      },
    );
  });
});

describe('session header', () => {
  afterEach(() => vi.unstubAllGlobals());

  function sentHeaders(fetchMock: ReturnType<typeof vi.fn>): Record<string, string>[] {
    return fetchMock.mock.calls.map(
      call => (call as unknown as [string, RequestInit])[1].headers as Record<string, string>,
    );
  }

  it('sends one stable session id, under every header name, on every keyed chat request', async () => {
    const fetchMock = vi.fn(async () => new Response('data: [DONE]\n\n', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await drain('http://x/v1', 'sk-test');
    await drain('http://x/v1', 'sk-test');
    const [first, second] = sentHeaders(fetchMock);
    expect(SESSION_ID).toMatch(/^[0-9a-f-]{36}$/);
    expect(first['x-session-id']).toBe(SESSION_ID);
    expect(second['x-session-id']).toBe(SESSION_ID);
    expect(first['x-session-affinity']).toBe(SESSION_ID);
    expect(second['x-session-affinity']).toBe(SESSION_ID);
    expect(first['x-opencode-session']).toBe(SESSION_ID);
    expect(second['x-opencode-session']).toBe(SESSION_ID);
  });

  it('leaves an unkeyed (local) request without the header', async () => {
    const fetchMock = vi.fn(async () => new Response('data: [DONE]\n\n', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await drain('http://x/v1');
    const [headers] = sentHeaders(fetchMock);
    expect(headers).toEqual({ 'Content-Type': 'application/json', 'User-Agent': API_USER_AGENT });
  });

  // undici's default is `node`, the generic-library name providers ask clients not to send.
  it('identifies as reika on chat and tokenize requests, keyed or not', async () => {
    const fetchMock = vi.fn(async () => new Response('data: [DONE]\n\n', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await drain('http://x/v1');
    await drain('http://x/v1', 'sk-test');
    await tokenize({ baseURL: 'http://x/v1', apiKey: '', content: 'hi' });
    expect(API_USER_AGENT).toMatch(/^reika\/\d+\.\d+\.\d+$/);
    for (const headers of sentHeaders(fetchMock)) {
      expect(headers['User-Agent']).toBe(API_USER_AGENT);
    }
  });
});

describe('refused connection at the default base URL', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function refuse(): void {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9931'), {
      code: 'ECONNREFUSED',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed', { cause: refused });
      }),
    );
  }

  async function failure(baseURL: string): Promise<Error> {
    vi.useFakeTimers();
    const run = drain(baseURL).then(
      () => new Error('resolved'),
      (e: Error) => e,
    );
    await vi.runAllTimersAsync();
    return run;
  }

  it('names the pre-v0.7.0 port, since an older llama-server still listens on 8080', async () => {
    refuse();
    const e = await failure(DEFAULT_BASE_URL);
    expect(e.message).toMatch(/8080/);
    expect(e.message).toMatch(/REIKA_BASE_URL/);
  });

  it('names the server and the cause for a refusal at any other URL', async () => {
    refuse();
    const e = await failure('http://localhost:1234/v1');
    expect(e.message).toMatch(
      /^Could not reach the model server at http:\/\/localhost:1234\/v1 \(ECONNREFUSED\)/,
    );
    expect(e.message).toMatch(/REIKA_BASE_URL/);
  });

  it('does not retry a host name that does not resolve', async () => {
    const missing = Object.assign(new Error('getaddrinfo ENOTFOUND nowhere'), {
      code: 'ENOTFOUND',
    });
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed', { cause: missing });
    });
    vi.stubGlobal('fetch', fetchMock);
    const e = await failure('http://nowhere/v1');
    expect(e.message).toMatch(/nowhere\/v1 \(ENOTFOUND\): the host name does not resolve/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('passes on a failure with no socket code unchanged', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    const e = await failure('http://localhost:1234/v1');
    expect(e.message).toBe('fetch failed');
  });
});

describe('retries (#804)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function outcome(): Promise<string> {
    vi.useFakeTimers();
    const run = drain('http://x/v1').then(
      text => `ok:${text}`,
      (e: Error) => e.message,
    );
    await vi.runAllTimersAsync();
    return run;
  }

  it('sends a rejected request once, with the status and body in the error', async () => {
    const fetchMock = vi.fn(async () => new Response('unknown field', { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await outcome()).toMatch(/chat\/completions failed: 400 .*unknown field/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still retries a 503, and succeeds when the server comes back', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('loading', { status: 503 }))
      .mockResolvedValueOnce(new Response('loading', { status: 503 }))
      .mockResolvedValueOnce(
        new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'),
      );
    vi.stubGlobal('fetch', fetchMock);
    expect(await outcome()).toBe('ok:hi');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('gives up on a 503 after the last retry', async () => {
    const fetchMock = vi.fn(async () => new Response('loading', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await outcome()).toMatch(/failed: 503/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('still retries a network error', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(await outcome()).toBe('fetch failed');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

// Waiting out a rate limit (#1312): the server says when to come back, and a wait longer than the
// old 1.5s of retries no longer ends the request. The waits are followed on fake timers, so a test
// asserts when the retry actually goes out rather than sleeping through it.
describe('rate limits (#1312)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const SSE = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
  const limited = (headers: Record<string, string> = {}, body = 'slow down') =>
    new Response(body, { status: 429, headers });

  // Runs the request to completion under fake timers, returning what it settled with.
  async function run(opts: { onRateLimitWait?: (msLeft: number) => void } = {}): Promise<string> {
    vi.useFakeTimers();
    const done = drain('http://x/v1', 'sk-test', opts).then(
      text => `ok:${text}`,
      (e: Error) => e.message,
    );
    await vi.runAllTimersAsync();
    return done;
  }

  it('waits as long as Retry-After asks, in seconds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(limited({ 'Retry-After': '3' }))
      .mockResolvedValueOnce(new Response(SSE));
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();
    const waits: number[] = [];
    const done = drain('http://x/v1', 'sk-test', { onRateLimitWait: ms => waits.push(ms) });
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toBe('hi');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Reported once a second so the busy label counts down, and cleared when the wait ends.
    expect(waits).toEqual([3000, 2000, 1000, 0]);
  });

  it('reads Retry-After as a date too', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(limited({ 'Retry-After': 'Thu, 01 Jan 2026 00:00:04 GMT' }))
      .mockResolvedValueOnce(new Response(SSE));
    vi.stubGlobal('fetch', fetchMock);
    const done = drain('http://x/v1', 'sk-test');
    await vi.advanceTimersByTimeAsync(3999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await done).toBe('hi');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up on a wait past the cap, and says how long the server asked for', async () => {
    const fetchMock = vi.fn(async () => limited({ 'Retry-After': '600' }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await run()).toMatch(/429 .*asked for a 10m 00s wait.*longer than the 2m 00s/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ends the wait at once when the turn is aborted', async () => {
    const fetchMock = vi.fn(async () => limited({ 'Retry-After': '30' }));
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();
    const ac = new AbortController();
    const waits: number[] = [];
    const done = drain('http://x/v1', 'sk-test', {
      signal: ac.signal,
      onRateLimitWait: ms => waits.push(ms),
    }).then(
      () => 'resolved',
      (e: Error) => e.name,
    );
    await vi.advanceTimersByTimeAsync(1500);
    ac.abort();
    expect(await done).toBe('AbortError');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The label goes with the wait rather than counting down behind a dead turn.
    expect(waits.at(-1)).toBe(0);
  });

  it('backs off longer than a 5xx when the 429 sends no Retry-After', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(limited())
      .mockResolvedValueOnce(new Response(SSE));
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();
    const done = drain('http://x/v1', 'sk-test');
    // The quickest the jittered first backoff goes is half of 2s, past the 5xx's 500ms.
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    expect(await done).toBe('hi');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('jitters the backoff so parallel requests do not all retry at once', () => {
    const first = Array.from({ length: 50 }, () => rateLimitWaitMs(null, 0));
    expect(Math.min(...first)).toBeGreaterThanOrEqual(1000);
    expect(Math.max(...first)).toBeLessThanOrEqual(3000);
    expect(new Set(first).size).toBeGreaterThan(1);
    // Each retry waits longer than the last, as a 5xx backoff does.
    const second = Array.from({ length: 50 }, () => rateLimitWaitMs(null, 1));
    expect(Math.min(...second)).toBeGreaterThanOrEqual(2000);
    expect(Math.max(...second)).toBeLessThanOrEqual(6000);
  });

  it('reads Retry-After in both forms, and falls back on anything else', () => {
    expect(parseRetryAfter('12')).toBe(12_000);
    expect(parseRetryAfter(' 0 ')).toBe(0);
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('soon')).toBeNull();
    const at = new Date(1_000_000).toUTCString();
    expect(parseRetryAfter(at, 996_000)).toBe(4_000);
    // A date already past is no wait at all, never a negative one.
    expect(parseRetryAfter(at, 1_000_500)).toBe(0);
  });

  it('fails at once when the 429 says the account is out of credit', async () => {
    const fetchMock = vi.fn(async () =>
      limited(
        {},
        '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    expect(await run()).toMatch(/out of quota or credit.*insufficient_quota/s);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // OpenCode Zen/Go answers a spent plan with a typed 429 rather than a vendor's prose, so the
  // codes are matched too (the set is the one OpenCode's own classifier reads off these responses).
  it.each(['GoUsageLimitError', 'BudgetLimitError', 'CreditLimitExceeded'])(
    'fails at once on the OpenCode Go/Zen quota code %s',
    async code => {
      const fetchMock = vi.fn(async () =>
        limited({}, `{"error":{"type":"${code}","message":"Usage limit reached for this model."}}`),
      );
      vi.stubGlobal('fetch', fetchMock);
      expect(await run()).toMatch(/out of quota or credit.*Usage limit reached/s);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('still retries a FreeUsageLimitError, which is a limit a wait clears', async () => {
    const fetchMock = vi.fn(async () =>
      limited({}, '{"error":{"type":"FreeUsageLimitError","message":"Rate limit exceeded."}}'),
    );
    vi.stubGlobal('fetch', fetchMock);
    expect(await run()).not.toMatch(/out of quota or credit/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps a 5xx retry quiet, with no wait to announce', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('loading', { status: 503 }))
      .mockResolvedValueOnce(new Response(SSE));
    vi.stubGlobal('fetch', fetchMock);
    const waits: number[] = [];
    expect(await run({ onRateLimitWait: ms => waits.push(ms) })).toBe('ok:hi');
    expect(waits).toEqual([]);
  });
});

describe('silent-stream timeout', () => {
  const PRIOR = process.env.REIKA_REQUEST_TIMEOUT_MS;
  afterEach(() => {
    if (PRIOR === undefined) delete process.env.REIKA_REQUEST_TIMEOUT_MS;
    else process.env.REIKA_REQUEST_TIMEOUT_MS = PRIOR;
    resetStreamDispatcher();
  });

  function setTimeoutMs(ms: string): void {
    process.env.REIKA_REQUEST_TIMEOUT_MS = ms;
    resetStreamDispatcher();
  }

  it('aborts a server that never sends headers, and says which knob to raise', async () => {
    setTimeoutMs('300');
    await withServer(
      () => {
        /* never responds — the prefill case */
      },
      async (baseURL, requests) => {
        await expect(drain(baseURL)).rejects.toThrow(/REIKA_REQUEST_TIMEOUT_MS/);
        // Retrying buys the same silent wait over again, so a timeout must not be retried.
        expect(requests()).toBe(1);
      },
    );
  }, 15000);

  it('aborts a stream that stalls after some content', async () => {
    setTimeoutMs('300');
    await withServer(
      res => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
      },
      async baseURL => {
        await expect(drain(baseURL)).rejects.toThrow(/stream stalled.*REIKA_REQUEST_TIMEOUT_MS/s);
      },
    );
  }, 15000);

  it('streams normally with the dispatcher installed', async () => {
    setTimeoutMs('5000');
    await withServer(
      res => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"he"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"llo"}}]}\n\n');
        res.end('data: [DONE]\n\n');
      },
      async baseURL => {
        expect(await drain(baseURL)).toBe('hello');
      },
    );
  }, 15000);
});
