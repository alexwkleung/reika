import { sandboxExecAvailable } from '../tools/_sandbox.js';
import type { SandboxWritePath } from '../tools/_sandboxpaths.js';
import { imageReadTool, pdfFigureReadTool } from '../tools/read.js';
import type { Message, Tool, AutoApproveMode, ContextBundle } from '../types.js';
import { distillPlanHandoff } from './compaction.js';
import { droppedPayloadLedgerFor } from './droppedledger.js';
import { type PlanPressure, planPressureFor } from './planpressure.js';
import { planExamined, buildPlanLedger } from './planprompts.js';
import {
  type PlanStep,
  type PlanMarker,
  buildPlanProgressLedger,
  seedPlanProgress,
} from './plantrack.js';
import { type PromptMode, buildSystemPrompt } from './prompt.js';

// Plan→agent handoff: fold the plan-mode exploration that precedes a written plan into a compact
// digest at the start of each agent turn, so the plan stays salient instead of being buried under
// the raw read transcript (agent/compaction.ts distillPlanHandoff). On by default since 2026-09-19;
// `REIKA_PLAN_HANDOFF=0` is the baseline arm. Independent of REIKA_PLAN_EXPERIMENT (which only sets
// the *starting* mode, so reusing it would skip distillation whenever plan mode is reached via
// /plan). Strict no-op when off.
export const PLAN_HANDOFF_DISTILL = process.env.REIKA_PLAN_HANDOFF !== '0';

// EXPERIMENT (plan alignment, #68): during agent turns that execute a written plan, keep the
// harness-tracked step checklist in the system suffix each round (buildPlanProgressLedger) and
// bounce a turn that tries to finish with file-bearing steps unchecked (decidePlanGate, the plan
// analogue of the typecheck gate). The *tracking* is always on and deterministic (it feeds the UI
// checklist); this flag gates only the model-facing pressure. On by default since 2026-09-26
// (`REIKA_PLAN_ALIGN=0` is the baseline arm).
export const PLAN_ALIGN = process.env.REIKA_PLAN_ALIGN !== '0';

// EXPERIMENT (prefix-stable context, #69): keep consecutive requests append-only between shrink
// events so the inference engine's prompt-prefix cache stays valid. Three per-round prefix
// rewriters move to event-driven or tail-positioned equivalents: payload aging becomes sticky +
// batched (compaction.ts batchAgePayloads), reasoning pruning follows the same sticky boundary,
// and the regenerated ledgers/nudges ride a transient trailing user message instead of a system
// suffix (a system change invalidates the cache from token 0; the tail is rewritten every round
// anyway). Rationale: every mid-history byte change forces the engine to re-process from that
// point — and SWA/hybrid-memory models (no partial-prefix restore) re-process the WHOLE prompt on
// ANY divergence, observed at ~3 min/request on a 35B. Requires REIKA_CONTEXT_WINDOW (sticky
// liveness needs the batch-aging watermark to bound it); silently inactive without one. On by
// default since #181: measured on a 27B at 22.9 tok/s prefill, a mid-context edit re-processed
// 8453 tokens (7.9 min) where an append was 25 tokens (3.5 s), and flag-off the prefix diverges
// from round 2 of every tool-using turn — a cost the engine cannot absorb (`--cache-reuse` was
// byte-identical). `REIKA_PREFIX_STABLE=0` restores the per-round aging as the A/B baseline;
// strict no-op when off.
export const PREFIX_STABLE = process.env.REIKA_PREFIX_STABLE !== '0';

// Steady-state (prefix-stable OFF) system for round `round` — the base prompt plus the
// deterministic non-loop ledgers (plan mode's exploration ledger; the PLAN_ALIGN progress
// checklist). The round loop layers its loop/recovery ledgers on the same base (the agent path
// composes the identical parts inline so it can route them to the trailing note under
// REIKA_PREFIX_STABLE). At round 0 of a fresh turn all loop state is empty, so flag-off this IS
// the round-0 system — which is what lets the speculative KV warm (agent/warm.ts) reproduce it
// outside runTurn; the drift tests in warm.test.ts hold the two compositions together.
export function buildSteadySystem(opts: {
  baseSystem: string;
  promptMode?: PromptMode;
  history: Message[];
  round: number;
  planSteps: PlanStep[] | null;
  // Plan mode's convergence tier. Omitted means the windowless round-count schedule.
  planPressure?: PlanPressure;
  planFillPercent?: number;
  // The plan this plan-mode turn is refining (#46). Absent → buildPlanLedger derives it from
  // `history`, which is what the warm prefix wants; runTurn passes the value it resolved from the
  // pre-turn history, since deriving mid-turn would see the turn's own messages.
  refine?: PlanMarker | null;
}): string {
  // First, and in both modes: settled context about the request itself, not a directive. Aging hits
  // plan exploration exactly as it hits an agent turn.
  const droppedLedger = droppedPayloadLedgerFor(opts.history, false);
  const dropped = droppedLedger ? '\n\n' + droppedLedger : '';
  if (opts.promptMode === 'plan') {
    const pressure =
      opts.planPressure ??
      planPressureFor({ round: opts.round, examined: planExamined(opts.history) });
    const ledger = buildPlanLedger(
      opts.history,
      pressure,
      {
        round: opts.round,
        fillPercent: opts.planFillPercent,
      },
      opts.refine,
    );
    return opts.baseSystem + dropped + '\n\n' + ledger;
  }
  const planLedger =
    PLAN_ALIGN && opts.planSteps && opts.planSteps.some(s => !s.done)
      ? '\n\n' + buildPlanProgressLedger(opts.planSteps)
      : '';
  return opts.baseSystem + dropped + planLedger;
}

// Whether the prefix-stable experiment governs requests for this window config — the same
// condition runTurn uses (REIKA_PREFIX_STABLE needs a known window for its sticky watermarks).
// Exported so the warm path (agent/warm.ts) serializes its request under the same regime.
export function prefixStableActive(contextWindow?: number): boolean {
  return PREFIX_STABLE && !!contextWindow;
}

/**
 * The tool-list-derived gates the agent prompt is built with. One function for both call sites
 * (`buildRoundZeroPrefix` and `runTurn`), because the warm prefix is worthless if it diverges from
 * round 0 by a line — see the canAsk note on buildSystemPrompt.
 */
export function promptGates(
  tools: Tool[],
  sandbox: boolean,
  unattended?: boolean,
  sandboxWritePaths?: SandboxWritePath[],
  autoApprove?: AutoApproveMode,
): Pick<
  Parameters<typeof buildSystemPrompt>[0],
  | 'canAsk'
  | 'decideAlone'
  | 'canSubagent'
  | 'sandbox'
  | 'sandboxWritePaths'
  | 'sandboxApproval'
  | 'canFetch'
  | 'canSearch'
  | 'canEditByPosition'
  | 'canReadImages'
  | 'canReadPdfFigures'
  | 'canReadFiles'
> {
  const has = (name: string): boolean => tools.some(t => t.name === name);
  const sandboxed = sandbox && has('bash') && sandboxExecAvailable();
  return {
    canAsk: has('ask_user'),
    decideAlone: unattended === true && !has('ask_user'),
    canSubagent: has('subagent'),
    sandbox: sandboxed,
    sandboxWritePaths: sandboxed ? sandboxWritePaths : undefined,
    // The launch state, like decideAlone: the prompt is the round-0 prefix, so a mid-session
    // /unattended toggle does not rewrite it.
    sandboxApproval: sandboxed && autoApprove !== 'bypass' && unattended !== true,
    canFetch: has('fetch_url'),
    canSearch: has('search'),
    canEditByPosition: tools.some(
      t => t.name === 'edit' && 'insert_after' in (t.parameters.properties ?? {}),
    ),
    canReadImages: tools.includes(imageReadTool) || tools.includes(pdfFigureReadTool),
    canReadPdfFigures: tools.includes(pdfFigureReadTool),
    canReadFiles: has('read'),
  };
}

// Reproduce runTurn's exact round-0 request prefix outside the loop, for the speculative KV
// warm (agent/warm.ts): the same pre-round-0 history transform (plan→agent handoff
// distillation, flag-gated) and the same round-0 system. Shares its flags
// with runTurn's own pre-pass (agent/loop.ts), which it must stay in lockstep with. Mutates
// `history` in place (splice-only — message objects are never touched), exactly like that
// pre-pass, so callers pass their own copy. The ledger builders never read a trailing user
// message, so the history-without-user this receives yields the same system runTurn computes
// after pushing one. Under REIKA_PREFIX_STABLE the ledgers ride the transient trailing note
// instead of the system block (which the warm never sends — the note lands after the warm's
// whole prefix), so the round-0 system is the bare base prompt.
export function buildRoundZeroPrefix(opts: {
  history: Message[];
  bundle: ContextBundle;
  promptMode: PromptMode;
  // `config.sandbox`, for the agent prompt's sandbox sentence — same gate as runTurn's.
  sandbox: boolean;
  // `config.unattended`, for the decide-alone line (#526) — same gate as runTurn's.
  unattended?: boolean;
  // `config.sandboxWritePaths` (#1135), named in the sandbox sentence. Required, even when
  // undefined, so a caller cannot leave it out and warm a prefix one line off round 0's.
  sandboxWritePaths: SandboxWritePath[] | undefined;
  // `config.autoApprove`, for the sandbox sentence's approval clause. Required for the same reason.
  autoApprove: AutoApproveMode;
  // Minimal mode (#391). Rides alongside promptMode rather than replacing it — a minimal turn IS
  // an agent turn everywhere below the prompt — so the warm has to carry it too or it warms the
  // full-context prefix for a turn that will send the bare one.
  minimalPrompt?: boolean;
  // Grind mode (#556): the same reason as minimal — a different prompt on an agent turn.
  grindPrompt?: boolean;
  // Basic mode (#1474): the same reason again — one line of prompt and an empty tool list on an
  // agent turn.
  basicPrompt?: boolean;
  // Same gate as runTurn's `allowRefine` (#46): false for vibe's plan phase. The warm prefix must
  // match round 0 to the line, and the refine line rides exactly this composition (flag-off regime)
  // — one side gating and the other deriving would be a guaranteed cache miss.
  allowRefine?: boolean;
  // Needed only for the ask_user/subagent gates in the agent prompt, but it has to be the SAME list runTurn
  // will send: the warm prefix is worthless if it diverges from round 0 by a line.
  tools: Tool[];
  contextWindow?: number;
  calibration: number;
  minGenTokens: number;
}): string {
  if (PLAN_HANDOFF_DISTILL && opts.promptMode === 'agent') {
    distillPlanHandoff(opts.history, opts.contextWindow, opts.calibration, opts.minGenTokens);
  }
  const baseSystem = buildSystemPrompt({
    bundle: opts.bundle,
    mode: opts.promptMode,
    minimal: opts.minimalPrompt,
    grind: opts.grindPrompt,
    basic: opts.basicPrompt,
    ...promptGates(
      opts.tools,
      opts.sandbox,
      opts.unattended,
      opts.sandboxWritePaths,
      opts.autoApprove,
    ),
  });
  if (prefixStableActive(opts.contextWindow)) return baseSystem;
  const planSteps = opts.promptMode === 'agent' ? seedPlanProgress(opts.history) : null;
  return buildSteadySystem({
    baseSystem,
    promptMode: opts.promptMode,
    history: opts.history,
    round: 0,
    planSteps,
    // Must match runTurn's round 0, which has sent no request yet to measure fill from.
    planPressure: planPressureFor({
      round: 0,
      examined: planExamined(opts.history),
      contextWindow: opts.contextWindow,
    }),
    // null = explicitly no refinement (vibe's plan phase); undefined = derive, like runTurn does.
    refine: opts.allowRefine === false ? null : undefined,
  });
}
