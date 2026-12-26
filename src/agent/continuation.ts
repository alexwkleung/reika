// Truncation continuation (#284): when generation is cut off mid-thought, carry the model's own
// work forward instead of discarding it and nudging a restart.
//
// The failure this replaces, measured on a real run: a 30,270-char reasoning block was cut by the
// token limit one clause after solving the problem, the partial was pushed to history where the
// chat template rendered `reasoning_content` as nothing, and the nudge ("continue concisely ... no
// long preamble") read as *start over, briefly*. The model restarted cold and re-ran the same
// `gh issue view` plus two greps — so the same payloads landed in context twice, which is the
// re-fetch → grow → fold cascade of #251/#252. Roughly three hours of work reset to zero.
//
// Three pure pieces, wired in loop.ts:
//   - the ratio gate: is this block worth carrying, or is it degenerate?
//   - the tail: how much of it comes back, cut at a boundary and marked.
//   - the progress ladder: how long may continuing go on without producing anything?
//
// Coherence and burn are deliberately separate knobs. The tail budget decides how much context the
// model gets back; the ladder decides how long it may keep asking for more. A bigger tail does not
// make a runaway more likely — that is the ladder's job — so the two are tuned independently rather
// than traded against each other.

import { crossRoundSimilarity, selfRepeatRatio, verbatimAbortThreshold } from './reasoningtrace.js';

// How much of the cut-off block comes back, in chars. The conclusion of a truncated block sits at
// its END — the model was mid-derivation when the wall hit — so a tail carries the payoff and drops
// the earlier circling by ordering alone, with no classifier needed to separate them. 6000 ≈ 1500
// tokens: on the measured block the resolved answer and its immediate derivation sat in the last
// ~2-3k chars, so this holds it with room to spare. Deliberately generous for calibration — the
// failure mode of a too-small tail (the model lacks the conclusion and restarts) reproduces the
// existing baseline and teaches nothing, while an over-large one re-seeds the rumination and shows
// up as a raised selfRepeatRatio on the continuation round. Only one of those is new information.
// Tighten with data; the carried tail is shed once spent, so this is not a standing window cost.
export const CONTINUATION_TAIL_CHARS = envInt('REIKA_CONTINUE_TAIL_CHARS', 6000);

// A boundary this far into the trimmed window is not worth honoring: a tail whose first blank line
// sits at 90% would lose almost everything to cosmetics. Past this fraction, fall back to a line
// break and then to the raw cut — opening mid-sentence is a smaller harm than dropping the answer.
const BOUNDARY_SEARCH_FRACTION = 0.25;

// Consecutive continuations allowed without progress, where progress is a tool call or a committed
// answer. A count is the wrong unit on its own — it cannot separate a long session that legitimately
// truncates thirty-two times from one that truncates thirty-two times at the same spot — so this
// bounds only the *unproductive* run and resets the moment the model does something. There is deliberately no
// ceiling on how many times a session may continue in total.
export const MAX_CONSECUTIVE_CONTINUATIONS = envInt('REIKA_CONTINUE_MAX', 32);

// Jaccard bar above which a continuation is not continuing but repeating. Sits well above the ~0.2
// healthy 8-gram base rate noted in reasoningtrace.ts: a continuation legitimately shares vocabulary
// and subject matter with the round it resumes, so only a near-restatement should count. This is the
// novelty half of the ladder — a model that keeps producing fresh text is still working, however many
// continuations that takes, while one restating itself is stopped regardless of the count.
export const CONTINUATION_NOVELTY_LIMIT = 0.8;

// 0 is a real setting for both knobs, not an unset: REIKA_CONTINUE_MAX=0 carries the tail but spends
// no continuation, and REIKA_CONTINUE_TAIL_CHARS=0 is the nudge-only ablation — the arm that says
// whether the win came from the carried text or from the rewritten nudge. A knob that reads as
// disabled and silently runs at the default would misattribute the run it was set for.
function envInt(name: string, fallback: number): number {
  const raw = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

// Marker for the trimmed head, in reika's voice so it can't be mistaken for the model's own text.
// States what was dropped AND that what remains is the most recent working — the omitted part is
// superseded, not a gap to reconstruct, and saying so keeps an over-thinking model from auditing it.
export function continuationMarker(omitted: number): string {
  return (
    `[reika: ${omitted} chars of your earlier reasoning trimmed to fit — ` +
    `what follows is your most recent working]`
  );
}

// The resume nudge, sent after a carried tail. Four jobs, and the string it replaced ("continue
// concisely ... no long preamble") failed all four — it read as *start over, briefly*, and the
// model did exactly that. Attribute the text above as the model's own; anchor the resume point (the
// tail ends mid-sentence, so "that exact point" needs no interpretation); frame the trim as
// superseded working rather than a gap, since an over-thinker will audit a gap; and forbid the
// restart explicitly, because the observed failure re-ran `gh issue view` and two greps and put
// identical payloads in context twice.
const CONTINUE_NUDGE_BASE =
  '(your previous response was cut off at the token limit. the text above is your own work — it ' +
  'ends mid-thought. continue from that exact point. any earlier part was trimmed to fit; what ' +
  'remains is your most recent working. do not start over, and do not re-run tools you have ' +
  'already called — their results are above.)';
// EXPERIMENT (#1214, REIKA_CONTINUE_NUDGE=think, default off): the base never says WHERE to
// continue, and the text above is a reply, so after two carries qwen4 kept writing it — thinking as
// the visible answer. This arm names the channel and what follows the thought. It can only ask: a
// think block opens by the model's choice and its template. The risk is the base's history, a
// resume read as a restart, so the restart clause stays. Decided on 3+ runs per arm.
const CONTINUE_NUDGE_THINK =
  '(your previous response was cut off at the token limit while you were still reasoning. the ' +
  'text above is that reasoning, your own — it ends mid-thought. pick the thought up in your ' +
  'thinking from where it stops, then give your answer or call the next tool. any earlier part ' +
  'was trimmed to fit; what remains is your most recent working. do not start over, and do not ' +
  're-run tools you have already called — their results are above.)';

export type ContinueNudgeArm = 'base' | 'think';

// Only the exact value selects the arm: a typo runs the baseline, and the debug line says which ran.
export function continueNudgeArm(raw: string | undefined): ContinueNudgeArm {
  return raw?.trim().toLowerCase() === 'think' ? 'think' : 'base';
}

export function continueNudge(arm: ContinueNudgeArm): string {
  return arm === 'think' ? CONTINUE_NUDGE_THINK : CONTINUE_NUDGE_BASE;
}

// Which channel the carried tail rides in (#1214; default reasoning, REIKA_CONTINUE_TAIL_IN=content
// is the baseline arm). In content, qwen4's template renders it as `<think></think>TAIL`, an empty
// thought followed by prose, which is the leak's own shape; in reasoning it renders as a thought.
// On qwen4, leaks fell 11 → 1 in 110 replayed samples and 2 → 0 over 9 whole runs per arm.
export type ContinueTailIn = 'content' | 'reasoning';

export function continueTailIn(raw: string | undefined): ContinueTailIn {
  return raw?.trim().toLowerCase() === 'content' ? 'content' : 'reasoning';
}

// Reasoning only where the note-slot probe saw it render behind a user note, since the nudge after
// the tail is one: on a template that drops earlier reasoning there, the tail would reach nothing,
// the failure #798 fixed by moving the tail INTO content. A session the live check moved to the
// tool-result slot is such a template too, whatever the probe said.
export function tailChannel(
  requested: ContinueTailIn,
  latches: { reasoningRendersBehindNote: boolean; noteOnToolResult: boolean },
): ContinueTailIn {
  return requested === 'reasoning' &&
    latches.reasoningRendersBehindNote &&
    !latches.noteOnToolResult
    ? 'reasoning'
    : 'content';
}

// A reply that copies the marker (#1214). After a carried tail or two, a model shown its own
// thinking as assistant CONTENT may keep thinking there: qwen4 skipped its think block and opened
// the reply with `[reika: 138257 chars … trimmed to fit …]`, a count reika never sent, then 10.9k
// chars of working prose. The copied marker is the one boundary there is, so a reply opening with
// it is reasoning, whole: thinking followed by an answer in one block cannot be split, and the
// empty-reply nudge asks for the answer again — one round, against thinking shown as the reply.
const MARKER_ECHO_RE = /^\s*\[reika:[^\]\n]{0,240}\]\s*/;
const MARKER_OPEN = '[reika:';
// Past this a marker that has not closed is not one, and the held text goes out as content.
const MARKER_ECHO_DECIDE_CHARS = 280;

export type MarkerEcho = { echo: true; body: string } | { echo: false } | 'pending';

// Pure: what the reply's opening says so far. 'pending' only while it could still be a marker.
export function readMarkerEcho(text: string): MarkerEcho {
  const m = MARKER_ECHO_RE.exec(text);
  if (m && /chars/.test(m[0])) return { echo: true, body: text.slice(m[0].length) };
  const head = text.trimStart();
  if (head.length < MARKER_OPEN.length) {
    return MARKER_OPEN.startsWith(head) && text.length < MARKER_ECHO_DECIDE_CHARS
      ? 'pending'
      : { echo: false };
  }
  if (!head.startsWith(MARKER_OPEN)) return { echo: false };
  // Open but not closed: wait for the `]`, unless the line ended or it ran too long.
  const firstLine = head.split('\n')[0];
  return !head.includes('\n') && !firstLine.includes(']') && text.length < MARKER_ECHO_DECIDE_CHARS
    ? 'pending'
    : { echo: false };
}

// Routes a reply's content deltas: held until its opening decides, then to `reasoning` (marker
// dropped) when it is a copied marker, else to `content` unchanged, held text first.
export function markerEchoStream(
  content: (delta: string) => void,
  reasoning: (delta: string) => void,
): (delta: string) => void {
  let held = '';
  let route: ((delta: string) => void) | undefined;
  return delta => {
    if (route) return route(delta);
    held += delta;
    const read = readMarkerEcho(held);
    if (read === 'pending') return;
    route = read.echo ? reasoning : content;
    const out = read.echo ? read.body : held;
    held = '';
    if (out) route(out);
  };
}

// The committed response, read the same way: a copied marker moves the content to reasoning.
export function reclassifyMarkerEcho<T extends { content: string; reasoning?: string }>(
  response: T,
): T {
  const read = readMarkerEcho(response.content);
  if (read === 'pending' || !read.echo) return response;
  const reasoning = response.reasoning ? `${response.reasoning}\n\n${read.body}` : read.body;
  return { ...response, content: '', reasoning };
}

// Is this cut-off block worth carrying forward, or is it degenerate?
//
// The discriminator is the repetition ratio, NOT which cut fired. Two different cuts can end the
// same round — the max_tokens wall and REASONING_HARD_CEIL — and on the measured run they were 5.4%
// apart (30,270 chars against a 32,000 ceiling), so which one landed first was near-arbitrary. They
// cannot be allowed to carry opposite semantics (carry the work vs. discard it as degenerate) when
// they are that close to coin-flip neighbors.
//
// `verbatimAbortThreshold` is reused rather than given its own curve. It is calibrated against 84
// real blocks and is the right shape, but it was tuned for "should I cut this stream?" — a different
// question from "is this worth keeping?", with different error costs. Both the ratio and the verdict
// are returned so the caller can log them on every event and a continuation-specific bar can be
// derived from real data rather than guessed now. Known compromise; see the issue.
export function continuationGate(reasoning: string): {
  continuable: boolean;
  ratio: number;
  threshold: number;
} {
  const ratio = selfRepeatRatio(reasoning);
  // Infinity under 2000 chars — too short to judge, so nothing is ever called degenerate on it.
  const threshold = verbatimAbortThreshold(reasoning.length);
  return { continuable: ratio < threshold, ratio, threshold };
}

// The slice of the cut-off block that comes back, with the trimmed head marked.
//
// Cuts at a boundary so the carried text does not OPEN mid-sentence; it still ENDS mid-sentence,
// which is the point — that is the exact resume anchor the nudge refers to. Returns the text
// unchanged (and omitted 0) when it already fits, so a short truncated block carries verbatim.
export function continuationTail(
  text: string,
  budget: number = CONTINUATION_TAIL_CHARS,
): { text: string; omitted: number } {
  if (text.length <= budget) return { text, omitted: 0 };
  // The nudge-only arm (budget 0): the model is told its work was cut and asked to resume from it,
  // with none of it carried. Guarded explicitly because `slice(-0)` is `slice(0)` — the whole string,
  // i.e. a budget of zero would otherwise carry everything.
  if (budget <= 0) return { text: continuationMarker(text.length), omitted: text.length };

  const window = text.slice(-budget);
  const limit = Math.floor(budget * BOUNDARY_SEARCH_FRACTION);
  // Prefer a paragraph break, then a line break, then accept the raw cut. Each candidate is honored
  // only if it lands early in the window (see BOUNDARY_SEARCH_FRACTION) — a boundary deep in the
  // tail would trade the answer for a tidy opening.
  const para = window.indexOf('\n\n');
  const line = window.indexOf('\n');
  let start = 0;
  if (para >= 0 && para <= limit) start = para + 2;
  else if (line >= 0 && line <= limit) start = line + 1;

  const body = window.slice(start);
  const omitted = text.length - body.length;
  return { text: `${continuationMarker(omitted)}\n\n${body}`, omitted };
}

// The burn control: how long may continuing go on without producing anything?
//
// Two independent stops, either of which ends the run of continuations:
//   - count  — MAX_CONSECUTIVE_CONTINUATIONS in a row with no tool call and no committed answer.
//   - novelty — a continuation that merely restates the previous one is not continuing.
//
// `noteProgress` resets both, so the bound is on unproductive continuation rather than on
// continuation itself. Mirrors the existing `lengthRetries = 0` discipline in loop.ts, with a
// meaningful predicate in place of "any successful round".
export class ContinuationGate {
  private consecutive = 0;
  private lastText = '';

  // May another continuation be spent?
  //
  // `reasoning` must be the round's NEWLY GENERATED text, never the carried tail. A continuation's
  // tail contains the round it resumes, so comparing accumulated text against accumulated text
  // reports near-1 similarity by construction and would refuse every second continuation — the same
  // self-trigger the Layer-2 detector falls into when a split round is recorded as two entries.
  // Compared against the previous continuation's new text, a restatement is refused even when the
  // count still allows it.
  allow(reasoning: string): { ok: boolean; reason?: 'count' | 'novelty'; sim: number } {
    const sim = this.lastText ? crossRoundSimilarity(this.lastText, reasoning) : 0;
    if (this.consecutive >= MAX_CONSECUTIVE_CONTINUATIONS)
      return { ok: false, reason: 'count', sim };
    if (sim >= CONTINUATION_NOVELTY_LIMIT) return { ok: false, reason: 'novelty', sim };
    return { ok: true, sim };
  }

  // A continuation was spent on this block.
  noteContinuation(reasoning: string): void {
    this.consecutive++;
    this.lastText = reasoning;
  }

  // The model produced a tool call or committed an answer — the run of unproductive continuations is
  // over, and the next truncation starts from a clean budget.
  noteProgress(): void {
    this.consecutive = 0;
    this.lastText = '';
  }

  // For the debug line: how many continuations have been spent without progress.
  get spent(): number {
    return this.consecutive;
  }
}
