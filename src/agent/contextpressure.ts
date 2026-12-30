// Context-pressure notice: a standing, band-gated line in the request tail that tells the agent
// where the window sits BEFORE a shed, not after it.
//
// Why, measured over 1,368 saved logs (`evals/fill-knee-report.ts`, `evals/preshed-report.ts`):
//
//   - Every column that says a model lost track steps at the shed, not before it. `dup-aged`
//     re-reads are 0% by construction until something has been aged, then 14-42% at the event and
//     10-25% for the next 8+ rounds on the weak arms; `withdrawn` rounds run 8-47% after it. The
//     strong arm (deepseek-v4.1-flash) is 4% at +0, 5% at +1 and 0% from +2. So the line is not
//     fixing a measured pre-shed failure — it is handing the model the fact the harness already
//     computes and currently only shows the human.
//   - The arrival at the first shed is 5-19 rounds, 3-9 reads, 15-33k payload tokens added on a
//     ~27k threshold, payloads 55-75% of the adjusted estimate. That is about ONE tool call per
//     round, so "batch your reads into one round" moves wall-clock and not the window: the same
//     bytes enter. The lever is NARROWER per-call reads (offset/limit, grep first, subagent), so
//     that is the advice this line carries and the only one.
//   - Forced folds (`short>0` on the batch-age line: the sweep ran dry) are 0-5% on the first
//     event and 17-65% across all events — the hard crossings are the REPEAT ones, 5.7-11.8
//     rounds apart. So this is a standing line recomputed per request, and only a band crossing
//     may change its bytes: a line read as a fresh event is the inkling failure the dropped
//     payload ledger already paid for (a standing notice was read as "the user sent a context
//     limit warning again", and the model re-read slices it still had).
//
// Placement (in `runTurnRounds`, the `agedThisRound` re-composition beside the dropped ledger):
// computed from the POST-shed history, so the number it states is the one the request about to be
// sent actually carries — the same reason that block exists. Never in a tool result: the
// `underPressure` footer reads the estimate BEFORE its own payload is appended (one payload
// stale), freezes once rendered, and ages away with its payload at the very shed it warned about.
//
// Default ON since 2026-12-24 (`REIKA_CONTEXT_NOTICE=0` is the baseline arm): one standing line in
// the request tail, agent turns (grind's included), its bytes changing only at a band crossing, so
// the worst case is the ink it costs. The band is still a guess until it is run against a baseline.
// Read per call; strict no-op when off.

import type { PromptMode } from './prompt.js';
import { READ_COST_TOKENS } from './subagentpressure.js';

// Fraction of the compaction threshold at which the line appears. `preshed-report` puts the
// arrival at fill 0.92-0.99 with ~1 call/round adding 1.5-3k tokens, so 0.6 leaves a handful of
// rounds of runway on a 27k window — 3 default read pages at READ_COST_TOKENS, priced at the
// band's top edge — while staying about the crossing rather than becoming a general "you are
// using context" nag.
export const CONTEXT_NOTICE_BAND = 0.6;

// Identifies the line in the composed request bytes, so a debug check can look for this rather
// than re-deriving "did it fire?" from the gate (the `DROPPED_LEDGER_MARKER` rule). Independent of
// the band, so it matches at every tenth.
export const PRESSURE_LINE_MARKER = 'of the context limit is in use';

export function contextNoticeEnabled(): boolean {
  return process.env.REIKA_CONTEXT_NOTICE !== '0';
}

// Which turns the line belongs to: agent turns, grind's included. Plan mode already gets a fill
// ladder of its own (`planpressure.ts`, same `planFill` number) and would otherwise read two
// thresholds for one quantity; chat has no edit for the line to ask for; basic has no tools at all
// (#1474) so its advice ("read narrower", "grep first", "make the edit now") is all unavailable;
// minimal is the fixed work surface with nothing to read narrowly; and a subagent is a report
// round with its own directive (`SUBAGENT_REPORT_DIRECTIVE`). Grind reads more and runs longer than
// any other turn shape, which is the case the line was written for — withholding it there was the
// background-tool exclusion applied by analogy, and it did not hold.
export function contextNoticeScope(opts: {
  promptMode?: PromptMode;
  minimalPrompt?: boolean;
  grindPrompt?: boolean;
  basicPrompt?: boolean;
  reportAtCap?: boolean;
}): boolean {
  if (opts.reportAtCap) return false;
  if (opts.promptMode === 'plan' || opts.promptMode === 'chat') return false;
  return !opts.minimalPrompt && !opts.basicPrompt;
}

// Band in whole tenths of the threshold: 0 = no line, 60..100 = the floor of the fill, in percent.
// Quantized on purpose — the number is `rawEstimate() * compactCalibration` against the threshold,
// a heuristic with error bars, and a live percentage would claim a precision it does not have AND
// churn the request bytes every round. Inside a band the text is byte-identical.
export function contextPressureBand(fill: number): number {
  if (!(fill >= CONTEXT_NOTICE_BAND)) return 0;
  return Math.min(10, Math.floor(fill * 10)) * 10;
}

// Default read pages (`READ_COST_TOKENS`, the page size the subagent affordance already prices)
// that still fit before the threshold, priced at the band's TOP edge rather than the live fill:
// the text must be byte-identical inside a band (a horizon that drops from 4 to 3 mid-band is a
// fresh number every round, the churn the band exists to avoid), and pricing the ceiling is the
// conservative side — it never tells the model there is more runway than there is. Floored at 1
// so the top band still says the next read crosses it rather than zero.
export function readPagesLeft(percent: number, thresholdTokens: number): number {
  const room = (1 - (percent + 10) / 100) * thresholdTokens;
  return Math.max(1, Math.floor(room / READ_COST_TOKENS));
}

// Pure text builder for one band, exported separately so a test (and the wiring) can check the
// wording without the env gate. `canSubagent` is the round's tool list: the `subagent` clause is
// dropped when there is no such tool (`buildAgentLoopLedger`'s toolNames rule), so the line never
// names a call the model cannot make.
export function buildContextPressureLine(opts: {
  percent: number;
  readsLeft: number;
  canSubagent?: boolean;
}): string {
  const { percent, readsLeft } = opts;
  const canSubagent = opts.canSubagent ?? true;
  const pages =
    readsLeft === 1 ? '1 more default read page' : `${readsLeft} more default read pages`;
  const advice = canSubagent
    ? [
        'ranges, grep for the lines first, or hand a multi-file question to subagent. Do not re-read',
        'what you already have, and if you already know the change, make the edit now instead of',
        'reading more.',
      ]
    : [
        'ranges, grep for the lines first. Do not re-read what you already have, and if you already',
        'know the change, make the edit now instead of reading more.',
      ];
  return [
    '--- reika status (auto-generated — not user input; repeated every round, not a new message) ---',
    `About ${percent}% ${PRESSURE_LINE_MARKER} — the point where older tool output starts getting`,
    `summarized, not deleted. Roughly ${pages} would cross it. Read narrowly from here: offset/limit`,
    ...advice,
  ].join('\n');
}

// The whole notice for a request: '' when the gate is off or the fill is under the first band, so
// a windowless session (no threshold to measure against) can never see it.
export function contextPressureNotice(opts: {
  fill: number;
  thresholdTokens: number;
  canSubagent?: boolean;
}): string {
  if (!contextNoticeEnabled()) return '';
  const band = contextPressureBand(opts.fill);
  if (band === 0) return '';
  return buildContextPressureLine({
    percent: band,
    readsLeft: readPagesLeft(band, opts.thresholdTokens),
    canSubagent: opts.canSubagent,
  });
}
