// Per-turn generation budget: the max_tokens backstop and the one generation-reserve
// number the fit-to-window cap and the compaction trigger also derive from.
//
// The mental model (see also ./toolcall.ts and ../agent/compaction.ts):
//   - max_tokens is the *ceiling*: window − prompt − margin. It only fires on a genuine
//     spiral; on a normal turn there's room to spare.
//   - minGenTokens is the *floor*, enforced upstream by compaction keeping the prompt
//     under window − minGen. So the ceiling lands ≥ minGen on every normal turn — the
//     two meet without either side double-enforcing, and an explicit REIKA_MAX_TOKENS
//     still wins as a hard cap.

// Generation room reserved from the window, in tokens. Reasoning-OFF models need ~2K
// (a tool call plus brief prose); reasoning-ON thinking models want 6–8K of think-room
// before the call. Per-profile via REIKA_MIN_GEN_TOKENS so a 16k thinking model and a
// 128k model tune independently. This is the shared default when none is configured.
export const DEFAULT_MIN_GEN_TOKENS = 2048;

// Subtracted from the computed ceiling as slack for tokenizer-estimate drift and the
// special tokens the chat template adds, so a slightly-off prompt estimate doesn't bump
// the server's hard wall and truncate a tool call mid-emission.
export const BUDGET_MARGIN_TOKENS = 384;

// The per-turn max_tokens to send. Returns the room actually left in the window (or the
// user's fixed cap, whichever is smaller); undefined — meaning "use the server default",
// the pre-existing behavior — when the window is unknown. The minGen floor is NOT applied
// here on purpose: it's guaranteed by compaction, and forcing it up would override an
// intentionally-small REIKA_MAX_TOKENS. The 256 floor is a last-resort so a prompt that
// (even after compaction) nearly fills the window still gets a few tokens to emit an
// error or a terse reply rather than a zero-budget request. `modelMaxOutput` bounds the
// window room: on a hosted 300k window that room is ~295k, and a model capped at 131k
// rejects the request outright rather than clamping it.
export function computeMaxTokens(opts: {
  contextWindow?: number;
  promptTokens: number; // calibrated, real-token estimate of the prompt
  userMaxTokens?: number;
  modelMaxOutput?: number;
}): number | undefined {
  const { contextWindow: cw, promptTokens, userMaxTokens, modelMaxOutput } = opts;
  const outputCap = modelMaxOutput ?? Infinity;
  if (!cw) return userMaxTokens ? Math.min(userMaxTokens, outputCap) : undefined;
  const ceiling = Math.min(outputCap, Math.max(256, cw - promptTokens - BUDGET_MARGIN_TOKENS));
  return userMaxTokens ? Math.min(userMaxTokens, ceiling) : ceiling;
}

// Consecutive length-stops the loop will try to recover from before accepting the partial.
export const MAX_LENGTH_RETRIES = 1;

// Tokens charged per natively-attached image (VisionRoute 'native') when sizing the prompt.
//
// Nothing else in the budget can see an image: every estimate in the codebase is
// `estimateTokens = chars / 4` (./tokens.ts), and an image part has no characters. Without this,
// a full-screen capture — a couple of thousand image tokens at a typical VL patch size — would be
// invisible to the max_tokens backstop and the fit-to-window cap, which is exactly how a 32k local
// window overflows instead of compacting. Deliberately generous: over-charging costs a little
// generation room on that turn, under-charging costs a 400. It's a fixed allowance, not a
// measurement — the real number depends on the model's patching and the capture's aspect ratio.
export const NATIVE_IMAGE_TOKEN_ALLOWANCE = 2000;

// A `length` finish_reason with no usable tool call is generation cut off mid-thought (the
// backstop firing, or a spiral hitting max_tokens) — not a real final answer. The loop
// nudges once to recover; a second consecutive truncation means the model is stuck, so it
// accepts the partial and stops rather than looping. A length-stop that still produced a
// tool call is left alone: dispatch refuses the cut call and says so (agent/cutoffcall.ts).
export function shouldRetryTruncated(opts: {
  finishReason?: string;
  hasToolCalls: boolean;
  priorRetries: number;
}): boolean {
  return (
    opts.finishReason === 'length' && !opts.hasToolCalls && opts.priorRetries < MAX_LENGTH_RETRIES
  );
}
