import { randomUUID } from 'node:crypto';
import { isStreamTimeout, streamDispatcher, streamTimeoutMessage } from './dispatcher.js';
import type { ToolParameters } from '../types.js';
import { API_USER_AGENT } from '../version.js';
import { errorCode, rootMessage } from '../tools/_net.js';
import { StreamDroppedError, StreamEndedShortError } from './streamdropped.js';
import { noteStreamEnd } from './streamend.js';
import { formatDurationMs } from '../display/format.js';

// llama-server's default since llama.cpp v0.7.0 (ggml-org/llama.cpp#30159); it was 8080 before.
export const DEFAULT_BASE_URL = 'http://localhost:9931/v1';

// Minimal client for the OpenAI-compatible `/v1/chat/completions` streaming API.
//
// reika talks to a *wire format*, not a vendor SDK: llama.cpp, DeepSeek, Kimi, OpenRouter
// and OpenAI all speak this same protocol, and it is the de-facto-frozen lingua franca for
// local model servers. The `openai` npm package, by contrast, churns its API (and drags in
// legacy fetch shims). So we model the wire format directly here — the subset reika uses —
// and own the ~one POST + SSE decode that the SDK was doing for us. Everything reika-specific
// (tool-call dialect parsing, field unions, budgeting) was already our own code.
//
// Unknown response fields pass through harmlessly: we JSON.parse each frame and read only the
// fields we model, so a provider adding fields never breaks us.

// A multimodal user turn: text plus image parts. Built only for the *last* user message of a
// request, and only when the active profile sends pasted images natively (see VisionRoute) — the
// rest of the request stays string-only, which is what keeps the string-shaped machinery (aging,
// compaction, spill, transcripts) from ever having to reason about a non-string content field.
export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export type ChatMessageParam =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ChatContentPart[] }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: {
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }[];
      // Non-OpenAI field: thinking models (DeepSeek/Kimi) round-trip prior reasoning here.
      reasoning_content?: string;
    }
  | { role: 'tool'; tool_call_id: string; content: string; name?: string };

// The OpenAI multimodal shape for one image, as a base64 data URL. Shared by the two paths that
// put an image on the wire — the native send (provider/toolcall.ts) and the describe call
// (ocr/vision.ts) — so the two spellings can't drift.
export function imageContentPart(mime: string, bytes: Uint8Array): ChatContentPart {
  return {
    type: 'image_url',
    image_url: { url: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` },
  };
}

export type ChatTool = {
  type: 'function';
  function: { name: string; description: string; parameters: ToolParameters };
};

export type ChatCompletionRequest = {
  model: string;
  messages: ChatMessageParam[];
  tools?: ChatTool[];
  stream: true;
  stream_options?: { include_usage?: boolean };
  // llama.cpp: stream `prompt_progress` while the prompt is processed (#912).
  return_progress?: boolean;
  timings_per_token?: boolean;
  max_tokens?: number;
  // Per-token logit offsets (token id → additive bias), applied for one request. Used only by the
  // last-resort rumination recovery to gently down-weight a looping model's repeated tokens before
  // the honest stop. Honored by llama.cpp/vllm; silently ignored by backends that don't support it
  // (e.g. Ollama's OpenAI shim) — harmless, the recovery is gated on /tokenize being reachable.
  logit_bias?: Record<number, number>;
  // Ask the engine to report per-token logprobs for the generated tokens, and the top-k
  // alternatives at each position. Sent only by the entropy/KL instrumentation (REIKA_ENTROPY,
  // issue #134). Honored by llama.cpp/vllm/OpenAI; backends that don't support it either ignore
  // the fields or reject the request, which client.ts degrades from (one retry without them).
  logprobs?: boolean;
  top_logprobs?: number;
  // `none` keeps the tool list in the request — and so in the prompt the template renders — while
  // forbidding a call. The report rounds (compaction note, subagent bounded return) use it instead
  // of sending no tools: templates render the list into the system turn (Qwen3.8 puts it BEFORE
  // the system prompt), so dropping it diverges the prompt from its first bytes and the round
  // re-prefills everything. Honored by llama.cpp/vllm/OpenAI; client.ts degrades from a rejection.
  tool_choice?: 'none';
  // Cache-routing hint, sent only to hosts that document it (provider/cachehints.ts). Carries the
  // process's SESSION_ID, the same id `x-session-id` sends.
  prompt_cache_key?: string;
  // Top-level cache breakpoint, sent only for Anthropic models on OpenRouter (provider/cachehints.ts).
  cache_control?: { type: 'ephemeral' };
  // Template variables, sent only to local and private hosts (provider/templatekwargs.ts). Read by
  // llama.cpp and vLLM; client.ts degrades from a rejection that names it.
  chat_template_kwargs?: { preserve_thinking: true };
};

// A streamed delta chunk. Field unions cover provider variants:
//   - reasoning lives in `reasoning_content` (DeepSeek/Kimi) or `reasoning` (OpenRouter)
//   - cache accounting in `prompt_tokens_details.cached_tokens` (OpenAI) or
//     `prompt_cache_hit_tokens` (DeepSeek)
// Modeling them here removes the `as`-casts client.ts used to reach past the SDK's types.
export type ChatCompletionChunk = {
  choices?: {
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: {
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }[];
    };
    // Present only when the request set `logprobs` (and the engine supports it). One entry per
    // token in this chunk's delta, each with the sampled token's logprob and — when top_logprobs
    // was requested — the truncated candidate list at that position.
    logprobs?: {
      content?:
        | {
            token: string;
            logprob: number;
            top_logprobs?: { token: string; logprob: number }[] | null;
          }[]
        | null;
    } | null;
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number | null } | null;
    prompt_cache_hit_tokens?: number | null;
  } | null;
  // llama.cpp's prefill progress under `return_progress`: one chunk per processed batch, with no
  // generated content. `processed` counts from `cache`, not from zero.
  prompt_progress?: {
    total?: number;
    cache?: number;
    processed?: number;
    time_ms?: number;
  } | null;
  // llama.cpp's own stats for the call, at the top level next to `usage` (not inside it) on the
  // final chunk of a streaming response — and, under `timings_per_token`, on every chunk, where
  // they are the running totals and the last one is the round's. Only the fields the tok/s chip
  // and the debug log read are modeled here; the server's spelling is kept and normalized in
  // client.ts (#536, #868).
  timings?: {
    predicted_n?: number;
    predicted_ms?: number;
    predicted_per_second?: number;
    prompt_n?: number;
    prompt_ms?: number;
    cache_n?: number;
  } | null;
};

// Matches the openai SDK's old default (2 retries) so behavior is unchanged: a transient
// connection error or 5xx from a local server is quietly retried before it surfaces.
const MAX_RETRIES = 2;
const RETRY_BASE_MS = 500;

// Rate limits (#1312). A 429 is not a blip like a 503: the server is saying when to come back, and
// a turn that gave up after 1.5s ended the request — in a subagent, the whole run, and everything
// it had read with it. So a 429 waits as long as the server asks (`Retry-After`), and failing that
// backs off longer than a 5xx does, with jitter so parallel subagents that hit one limit together
// do not all come back in the same instant.
const RATE_LIMIT_BASE_MS = 2000;
// Past this a wait reads as a hang, and a server can ask for minutes or hours: we stop and say how
// long it asked for. Two minutes outlasts the per-minute windows providers actually use.
export const MAX_RATE_LIMIT_WAIT_MS = 120_000;
// The countdown a rate-limit wait is reported in, so the busy label can tick down.
const WAIT_COUNTDOWN_STEP_MS = 1000;

// Status codes worth retrying: request timeout, conflict, rate limit, and the 5xx family.
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

function isAbort(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}

function backoffMs(attempt: number): number {
  return RETRY_BASE_MS * 2 ** attempt;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// `Retry-After` in either form the header comes in: delay-seconds or an HTTP date (#1312). Null
// when it is absent or unparseable, so the caller falls back to its own backoff.
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const v = value.trim();
  // delay-seconds is a non-negative integer; a decimal is tolerated rather than ignored.
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

// A 429 whose body says the account is out of quota, credit or billing is not a rate limit any wait
// clears (#1312): the providers that answer this way say so only in the error text, in their own
// words, so match the family rather than one vendor's string — OpenAI's `insufficient_quota` /
// "exceeded your current quota", DeepSeek's "Insufficient Balance", Anthropic's "credit balance is
// too low", OpenRouter's "insufficient credits", and the typed codes OpenCode Zen/Go answers with
// (`GoUsageLimitError` for a spent 5-hour/weekly window, `BudgetLimitError`, `CreditLimitExceeded`,
// `usage_not_included`, `billing_error`; the codes are CamelCase, so separators are optional).
// `FreeUsageLimitError` is left out on purpose: that one resets, so a wait can clear it.
const OUT_OF_QUOTA_RE =
  /insufficient[_ ]quota|insufficient[_ ](?:balance|credits?|funds)|exceeded your current quota|credit balance is too low|out of credits?|maximum monthly spend|billing[_ ]hard[_ ]limit|go[_ ]?usage[_ ]?limit|budget[_ ]?limit|credit[_ ]?limit[_ ]?exceeded|usage[_ ]?not[_ ]?included|billing[_ ]?error/i;

export function looksOutOfQuota(detail: string): boolean {
  return OUT_OF_QUOTA_RE.test(detail);
}

// How long to wait out a 429: what the server asked for, or an exponential backoff longer than the
// one a 5xx gets, jittered by up to half either way so parallel subagents that hit one limit
// together do not all retry in the same instant (#1312).
export function rateLimitWaitMs(
  retryAfter: string | null,
  attempt: number,
  now = Date.now(),
): number {
  const asked = parseRetryAfter(retryAfter, now);
  if (asked !== null) return asked;
  return Math.round(RATE_LIMIT_BASE_MS * 2 ** attempt * (0.5 + Math.random()));
}

// Waits `ms` out, reporting what is left of it once a second through `onWait` — 0 when the wait is
// over, so a label built on it cannot outlive the wait — and rejecting at once on abort (#1312).
async function waitWithCountdown(
  ms: number,
  signal?: AbortSignal,
  onWait?: (msLeft: number) => void,
): Promise<void> {
  if (!onWait) return sleep(ms, signal);
  try {
    let left = ms;
    onWait(left);
    while (left > 0) {
      const step = Math.min(WAIT_COUNTDOWN_STEP_MS, left);
      await sleep(step, signal);
      left -= step;
      if (left > 0) onWait(left);
    }
  } finally {
    onWait(0);
  }
}

// POST the request, retrying transient failures *before* any body bytes are read — retrying
// after streaming starts would duplicate content, so retries only cover the connect/headers
// phase. Note: we deliberately impose no total-request timeout. The SDK's 10-min cap would
// kill a legitimately long local-model generation; a live stream keeps the socket fed, and
// user cancellation is handled by `signal`. (bash/fetch tools keep their own timeouts.)
//
// What we DO impose is a silent-stream timeout, via the dispatcher — without one, undici's 300 s
// default kills any turn whose prefill runs longer, which on slow local hardware is the normal
// path once context grows (issue #186). A stream timeout is never retried: the prompt hasn't
// changed, so a retry just buys the same silent wait again, three times over.
// One id per reika process, sent as `x-session-id` on every chat request that carries a key. Some
// hosted routers (OpenCode Go) refuse a request with no session id — they use it to pin a
// conversation to one backend so its prompt cache is reused — and accept this generic name
// alongside their own, `x-opencode-session`, which is sent too: the documented name is the one
// they commit to keeping, and losing the alias would refuse every request, not just miss a cache. The key is a proxy for "hosted": a keyed local server gets the header too
// and ignores it, while an unkeyed local request stays byte-identical to what it always was. Per
// process rather than per conversation on purpose: a /new on the same node costs nothing, and
// the id needs no plumbing through App. The same id goes out as `x-session-affinity`, Fireworks'
// name for the replica-routing hint that keeps a conversation's prompt cache warm.
export const SESSION_ID = randomUUID();

async function postWithRetry(
  url: string,
  body: ChatCompletionRequest,
  apiKey: string,
  signal?: AbortSignal,
  onRateLimitWait?: (msLeft: number) => void,
): Promise<Response> {
  const dispatcher = await streamDispatcher();
  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': API_USER_AGENT,
          ...(apiKey
            ? {
                Authorization: `Bearer ${apiKey}`,
                'x-session-id': SESSION_ID,
                'x-opencode-session': SESSION_ID,
                'x-session-affinity': SESSION_ID,
              }
            : {}),
        },
        body: JSON.stringify(body),
        signal,
        ...(dispatcher ? { dispatcher } : {}),
      });
    } catch (e) {
      if (isAbort(e) || signal?.aborted) throw e;
      if (isStreamTimeout(e))
        throw new Error(`chat/completions timed out: ${streamTimeoutMessage()}`);
      lastErr = e;
      // A name that does not resolve now will not resolve half a second from now.
      if (attempt < MAX_RETRIES && errorCode(e) !== 'ENOTFOUND') {
        await sleep(backoffMs(attempt), signal);
        continue;
      }
      throw refusedAtDefaultPort(url, e) ?? unreachableServer(url, e);
    }
    if (res.ok && res.body) return res;
    const failed = `chat/completions failed: ${res.status} ${res.statusText}`;
    // A 429's body is read before the retry decision: some providers answer 429 for an account that
    // is out of quota or credit, where no wait helps (#1312). Read once — a retry sends a fresh
    // request, and the final error wants the same text.
    const detail = res.status === 429 ? await res.text().catch(() => '') : undefined;
    if (detail && looksOutOfQuota(detail)) {
      throw new Error(
        `${failed} — the account is out of quota or credit, so waiting will not help — ${detail}`,
      );
    }
    if (attempt < MAX_RETRIES && isRetryableStatus(res.status)) {
      const limited = res.status === 429;
      const wait = limited
        ? rateLimitWaitMs(res.headers.get('retry-after'), attempt)
        : backoffMs(attempt);
      if (limited && wait > MAX_RATE_LIMIT_WAIT_MS) {
        throw new Error(
          `${failed} — the server asked for a ${formatDurationMs(wait)} wait (Retry-After), ` +
            `longer than the ${formatDurationMs(MAX_RATE_LIMIT_WAIT_MS)} reika will wait`,
        );
      }
      // Only a rate-limit wait is announced: the quick 5xx/network retries are the same as they
      // always were, and a label for a half-second pause is noise.
      await waitWithCountdown(wait, signal, limited ? onRateLimitWait : undefined);
      continue;
    }
    // Outside the catch (#804): a 4xx is the server's answer, and caught there it was retried as a
    // network error, so every degrade latch saw the same rejected request three times.
    const text = detail ?? (await res.text().catch(() => ''));
    throw new Error(`${failed}${text ? ` — ${text}` : ''}`);
  }
  throw lastErr;
}

export type SSEEvent = { kind: 'chunk'; chunk: ChatCompletionChunk } | { kind: 'done' };

// Incremental Server-Sent-Events decoder for the chat-completions stream. The fiddly,
// load-bearing part of owning the transport: network reads don't align to SSE frame or even
// UTF-8 boundaries, so we (a) decode bytes with a streaming TextDecoder (buffers a multibyte
// char split across two reads) and (b) buffer text until a complete `\n`-terminated line is
// available before parsing. Exported and pure (no I/O) so the framing is unit-testable by
// feeding arbitrarily-split byte fragments. See transport.test.ts.
export function createSSEDecoder(): {
  push(bytes: Uint8Array): SSEEvent[];
  flush(): SSEEvent[];
} {
  let buffer = '';
  const decoder = new TextDecoder();

  function drain(final: boolean): SSEEvent[] {
    const events: SSEEvent[] = [];
    let nl: number;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      const ev = parseSSELine(line);
      if (ev) events.push(ev);
    }
    // On flush, a server that omits the trailing newline still gets its last frame parsed.
    if (final && buffer.trim()) {
      const ev = parseSSELine(buffer.trim());
      if (ev) events.push(ev);
      buffer = '';
    }
    return events;
  }

  return {
    push(bytes) {
      buffer += decoder.decode(bytes, { stream: true });
      return drain(false);
    },
    flush() {
      buffer += decoder.decode();
      return drain(true);
    },
  };
}

// Parse one SSE line. Returns null for blanks, `:` keep-alive comments, and non-`data:`
// fields (`event:`/`id:`), so they're skipped. `data: [DONE]` ends the stream. A frame whose
// JSON won't parse is dropped rather than crashing the stream — a partial/garbled frame
// shouldn't kill an otherwise-good turn.
function parseSSELine(line: string): SSEEvent | null {
  if (!line || line.startsWith(':')) return null;
  if (!line.startsWith('data:')) return null;
  const data = line.slice(5).trim();
  if (data === '[DONE]') return { kind: 'done' };
  if (!data) return null;
  try {
    return { kind: 'chunk', chunk: JSON.parse(data) as ChatCompletionChunk };
  } catch {
    return null;
  }
}

// Nothing answering on the default port is most often a llama-server older than v0.7.0, which
// still listens on 8080 — say so, since a bare ECONNREFUSED reads as "the server is down".
function refusedAtDefaultPort(url: string, e: unknown): Error | undefined {
  if (errorCode(e) !== 'ECONNREFUSED' || !url.startsWith(`${DEFAULT_BASE_URL}/`)) return undefined;
  return new Error(
    `Nothing is listening at ${DEFAULT_BASE_URL}. llama-server uses 9931 since llama.cpp v0.7.0 ` +
      'and 8080 before it (and in its Docker images); set REIKA_BASE_URL to match your server, ' +
      'e.g. http://localhost:8080/v1.',
    { cause: e },
  );
}

// undici's own text for every socket failure is "fetch failed", which names neither the server nor
// the cause. A failure with no socket code is something else, and is passed on as it is.
const UNREACHABLE_HINTS: Record<string, string> = {
  ECONNREFUSED: 'nothing is listening there. Is the server running, and is REIKA_BASE_URL right?',
  ENOTFOUND: 'the host name does not resolve. Check REIKA_BASE_URL.',
  EAI_AGAIN: 'the host name could not be looked up. Check the network and REIKA_BASE_URL.',
  ECONNRESET: 'the server closed the connection before answering.',
  ETIMEDOUT: 'the connection timed out.',
  EHOSTUNREACH: 'there is no route to that host.',
  ENETUNREACH: 'the network is unreachable.',
};

export function unreachableServer(url: string, e: unknown): unknown {
  const code = errorCode(e);
  if (!code) return e;
  const base = url.replace(/\/chat\/completions$/, '');
  const hint = UNREACHABLE_HINTS[code] ?? `${rootMessage(e)}.`;
  return new Error(`Could not reach the model server at ${base} (${code}): ${hint}`, { cause: e });
}

// Stream a chat completion as an async iterable of typed chunks. The caller accumulates
// deltas (content/reasoning/tool-calls) and reads usage/finish_reason off the chunks — same
// shape the SDK's stream yielded, so client.ts's consume loop is unchanged in spirit.
export async function* streamChatCompletion(opts: {
  baseURL: string;
  apiKey: string;
  body: ChatCompletionRequest;
  signal?: AbortSignal;
  // A rate-limited endpoint being waited out (#1312): milliseconds left in the wait, then 0 when
  // it is over. Progress, so it drives the busy label and nothing else.
  onRateLimitWait?: (msLeft: number) => void;
  // Any bytes read off the socket, keep-alive comments included, which yield no chunk (#1410).
  onBytes?: () => void;
}): AsyncGenerator<ChatCompletionChunk> {
  // The wire endpoint is `<baseURL>/chat/completions`; baseURL already includes the `/v1`.
  const url = `${opts.baseURL.replace(/\/+$/, '')}/chat/completions`;
  const res = await postWithRetry(url, opts.body, opts.apiKey, opts.signal, opts.onRateLimitWait);
  const reader = res.body!.getReader();
  const decoder = createSSEDecoder();
  const endpoint = { baseURL: opts.baseURL, model: opts.body.model };
  // Whether the server said the reply was whole: a finish_reason on a chunk, or `data: [DONE]`.
  let ended = false;
  try {
    for (;;) {
      // A mid-stream silence (the server stalled after some tokens) surfaces here rather than on
      // the POST, so it gets the same actionable message instead of a bare undici code.
      let read;
      try {
        read = await reader.read();
      } catch (e) {
        if (isStreamTimeout(e))
          throw new Error(`chat/completions stream stalled: ${streamTimeoutMessage()}`);
        if (isAbort(e) || opts.signal?.aborted) throw e;
        throw new StreamDroppedError(opts.baseURL, e);
      }
      const { done, value } = read;
      if (done) break;
      opts.onBytes?.();
      for (const ev of decoder.push(value)) {
        if (ev.kind === 'done') {
          noteStreamEnd(endpoint);
          return;
        }
        if (ev.chunk.choices?.[0]?.finish_reason) ended = true;
        yield ev.chunk;
      }
    }
    for (const ev of decoder.flush()) {
      if (ev.kind === 'done') {
        noteStreamEnd(endpoint);
        return;
      }
      if (ev.chunk.choices?.[0]?.finish_reason) ended = true;
      yield ev.chunk;
    }
  } finally {
    reader.releaseLock();
  }
  // A body that ends with neither a finish_reason nor a `[DONE]` is a clean close, not an error: a
  // server or proxy that cut the reply off looks identical to one that never sends either.
  if (ended) {
    noteStreamEnd(endpoint);
    return;
  }
  throw new StreamEndedShortError(opts.baseURL);
}

// llama.cpp serves a native `/tokenize` at the server ROOT, not under `/v1` (unlike chat/completions,
// which the SDK appends `/chat/completions` to). Strip a trailing `/v1` so the same configured baseURL
// reaches both.
function tokenizeEndpoint(baseURL: string): string {
  return `${baseURL.replace(/\/+$/, '').replace(/\/v1$/, '')}/tokenize`;
}

// Tokenize text into the model's vocab ids via llama.cpp's `/tokenize`. Returns null on any failure —
// a non-llama.cpp backend (no such endpoint), a non-2xx, a shape we don't recognize, or a network
// error — so the caller treats "can't tokenize" as "logit-bias recovery unavailable" and falls
// through to the honest stop. Never throws; this is a best-effort last resort, not a hot path.
export async function tokenize(opts: {
  baseURL: string;
  apiKey: string;
  content: string;
  signal?: AbortSignal;
}): Promise<number[] | null> {
  try {
    const res = await fetch(tokenizeEndpoint(opts.baseURL), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': API_USER_AGENT,
        ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
      },
      // add_special:false so no BOS/special token is prepended — the first returned id is the actual
      // first token of the content, which the bias logic relies on (the "entry token" of a word).
      body: JSON.stringify({ content: opts.content, add_special: false }),
      signal: opts.signal,
    });
    if (!res.ok) return null;
    // Default llama.cpp shape is `{ tokens: number[] }`. (With `with_pieces` it's objects — we don't
    // request that, so plain numbers.) Anything else → treat as unsupported.
    const data = (await res.json()) as { tokens?: unknown };
    if (!Array.isArray(data.tokens)) return null;
    const ids = data.tokens.filter((t): t is number => typeof t === 'number');
    return ids.length > 0 ? ids : null;
  } catch {
    return null;
  }
}
