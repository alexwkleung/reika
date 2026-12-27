import { lastUserMessageIndex } from '../provider/toolcall.js';
import type { Message } from '../types.js';
import type { NativeImage } from './attachments.js';
import { gatherPlanFindings } from './compaction.js';
import { type PlanPressure, planPressureLine } from './planpressure.js';
import { type PlanMarker, refineTarget } from './plantrack.js';

// EXPERIMENT (plan mode): the force-write turn is a *transformation*, not another exploration
// round. Asking the exploring model to "stop and write prose" fights its action prior and lets
// the plan it already has decay across turns; but the plan is reliably in its reasoning. So at
// the cap we discard the exploration history (and its read-momentum) and feed the model only the
// task + its own accumulated reasoning, with no tools, asking it to convert that into a plan.
// "Summarize your analysis into a plan" is a task weak models do far better than "decide to stop".
// A plan written and then abandoned leaves the next plan-mode prompt framed as its revision, and a
// small model told to "keep the steps that still hold" carries the old task's steps into the new one.
// Worded as a narrow exception, not a third branch: misreading a real revision as a new task silently
// drops the settled decisions (the #46 failure), where the reverse shows up in the plan itself.
const REFINE_NEW_TASK_EXCEPTION =
  'Only if the latest message is a different task with nothing to do with that plan, plan it from scratch instead.';

export function buildPlanWritePrompt(steer = false, refine = false): string {
  // Deliberately positive and permissive. Heavy negative constraints ("output ONLY … no preamble,
  // no code") make ruminating thinking models burn their whole generation budget litigating the
  // rules instead of writing — they cut off mid-plan and retry. A short snippet or preamble is fine;
  // the only thing that matters is a grounded, file-specific plan.
  const lines = [
    'You are in PLAN MODE. Exploration is finished and you have no tools.',
    'The next message has the original request and your exploration notes (file contents + analysis).',
    'Write a numbered implementation plan from them. For each step, name the file and the change to',
    'make — a short code snippet is fine. Keep every step grounded in the notes: use their exact file',
    'paths and identifiers, and do not invent paths, filenames, or class names.',
  ];
  // Refinement (#46): the plan already exists and rides the next message verbatim, so this round is
  // a revision, not a derivation. Without the line a weak model rewrites the plan from the request
  // and silently drops the earlier decisions — the failure the refinement turn exists to avoid.
  // Stated before the steer so the steer stays last, closest to generation.
  if (refine) {
    lines.push(
      '',
      'A plan for this work was already written, and the next message includes it in full. Revise',
      'THAT plan: keep the steps that still hold, change only what the latest request from the user',
      'asks for, and write the whole updated numbered plan. Do not start over from a blank slate.',
      REFINE_NEW_TASK_EXCEPTION,
    );
  }
  // Steered retry (CONVERGE_RETRY): the prior force-write looped. Name the failure mode the way that
  // empirically broke the loop ("don't overcomplicate / don't keep questioning yourself") — a strong
  // last push before the honest stop. Kept short; this round also runs under a tighter reasoning ceil.
  if (steer) {
    lines.push(
      '',
      'Your previous attempt to write this plan looped and kept re-questioning itself. Do NOT',
      'overcomplicate this. Commit to ONE analysis: do not re-explore, do not weigh alternatives, and',
      'do not repeatedly second-guess yourself. State the cause in a sentence or two and write the plan',
      'directly. Shorter is better.',
    );
  }
  return lines.join('\n');
}

// Gather the model's accumulated thinking this turn (reasoning preferred, content as fallback) —
// the substance that carries the plan. Used both as the transform input and the empty-commit salvage.
export function gatherPlanAnalysis(history: Message[]): string {
  return history
    .filter((m): m is Message & { role: 'assistant' } => m.role === 'assistant')
    .map(m => m.reasoning?.trim() || m.content?.trim() || '')
    .filter(Boolean)
    .join('\n\n');
}

// The force-write replaces the whole history with one synthesized message, and serialization
// attaches native images only to a user message that names their marker — the rebuilt request quotes
// the task truncated, often without it. Naming the live markers keeps the screenshot in front of the
// round that writes the plan, which is the round vibe mode attached it for.
export function nativeImageReminder(images: NativeImage[] | undefined): string {
  if (!images?.length) return '';
  return `\n\nThe request came with ${images.map(im => im.marker).join(', ')}, shown again here.`;
}

// The single synthetic user turn sent on the force-write call: task + the findings (as reference)
// + the model's own analysis, all budgeted to fit the window. The explicit "use EXACT paths from
// the reference, do not invent" is load-bearing — small models otherwise fall back to generic
// React/CSS priors with made-up paths. `budgetChars` bounds the whole turn so a large task that
// read more than the window holds degrades to partial grounding rather than overflowing (400).
export function buildPlanTransformInput(
  history: Message[],
  budgetChars: number,
  dropAnalysis = false,
  // The plan this round is revising (#46), resolved by the caller from the history the turn STARTED
  // with — recomputing it here would see this turn's own assistant messages and lose the plan the
  // refinement exists to carry. Defaulted for direct callers/tests (a pre-turn history derives the
  // same answer).
  refine: PlanMarker | null | undefined = refineTarget(history),
): string {
  const first = history.find((m): m is Message & { role: 'user' } => m.role === 'user' && !m.meta);
  const task = (first?.content ?? '').slice(0, 2000);
  // Refinement (#46): a plan-mode turn that follows a written plan revises it rather than deriving
  // a new one — and this transform REPLACES the history with the single message below, so anything
  // it does not name is gone for this call. Two things would otherwise go missing on exactly that
  // turn: the previous plan (its content reaches the caller only as part of `gatherPlanAnalysis`'s
  // last-4000-char tail, mixed in with everything else, and dropped outright when the force-write
  // was loop-triggered) and the user's latest message — the delta the refinement exists to apply,
  // which is not the original request the `task` line quotes.
  const latestIdx = lastUserMessageIndex(history);
  const latest = latestIdx >= 0 ? ((history[latestIdx] as { content?: string }).content ?? '') : '';
  const ask = refine && latest && latest !== (first?.content ?? '') ? latest.slice(0, 2000) : '';
  // Kept whole, not truncated: the plan is the artifact this round exists to update, and a cut
  // mid-step plan is worse than a thinner findings dump below (whose budget absorbs the cost, down
  // to its own floor).
  const plan = refine?.content ?? '';
  // When the force-write was loop-triggered, the accumulated reasoning IS the spiral — feeding it back
  // as "your analysis" can re-prime the loop at the transform level. Drop it and rebuild the plan from
  // the findings (clean grounding) instead. For a normal (converged) force-write the analysis carries
  // the conclusion (Fix-5: the model often reaches the answer, then ruminates), so keep it then.
  // The plan message is filtered out of it when refining: it is carried verbatim above, and counting
  // it as "your analysis" would both pay for it twice and let a 4000-char tail cut it in half.
  // By identity, not index: a fold mid-turn splices the history under the index resolved at turn start.
  const analysisSource = refine ? history.filter(m => m !== refine.message) : history;
  const analysisRaw = dropAnalysis ? '' : gatherPlanAnalysis(analysisSource);
  // Keep the most recent analysis (where the converged plan lives) within a fixed cap.
  const analysis = analysisRaw.length > 4000 ? `…${analysisRaw.slice(-4000)}` : analysisRaw;
  const findingsBudget = Math.max(
    2000,
    budgetChars - task.length - plan.length - ask.length - analysis.length - 600,
  );
  return (
    `Original request:\n${task}\n\n` +
    (plan ? `The plan you already wrote:\n${plan}\n\n` : '') +
    (ask ? `The user's latest message (what to change):\n${ask}\n\n` : '') +
    `Reference material you gathered (file contents and search results):\n${gatherPlanFindings(history, findingsBudget)}\n\n` +
    (analysis ? `Your analysis:\n${analysis}\n\n` : '') +
    (plan
      ? 'Exploration is over. Write the whole updated plan now — the plan above, revised for the ' +
        "user's latest message — grounded in the reference material: keep the steps that still hold, " +
        'change only what was asked for, and use the exact file paths and identifiers above. Do not ' +
        'start over, and do not invent paths, filenames, or class names. ' +
        REFINE_NEW_TASK_EXCEPTION
      : 'Exploration is over. Write the numbered, file-specific plan for the request now, grounded in ' +
        'the reference material above — use its exact file paths and identifiers, and do not invent ' +
        'paths, filenames, or class names.')
  );
}

// A follow-up that only asks about the plan ("why step 3?") is answered in prose: re-emitting an
// unchanged plan costs a full plan of decode and then reads as a refinement that absorbed nothing.
const REFINE_LEDGER_RULE = [
  'If the latest message asks for a change: keep the steps that still hold, change only what it',
  'asks for, and end by writing the whole revised plan (the newest plan replaces the older one).',
  'If it only asks about the plan: answer it, and do not re-emit the plan — it stays live as written.',
  REFINE_NEW_TASK_EXCEPTION,
];

// EXPERIMENT (plan mode): a deterministic exploration ledger appended to the system prompt
// each round. It surfaces what the model has already examined (so it stops re-treading) and
// applies escalating pressure (agent/planpressure.ts — by window fill, or round count without a
// window) to stop exploring and write the plan — the closure signal a read-only mode otherwise lacks. The model maintains none of this; it is
// derived in code from this turn's tool calls, so it cannot drift or be hallucinated.
export function buildPlanLedger(
  history: Message[],
  pressure: PlanPressure,
  basis: { fillPercent?: number; round: number },
  // The plan this turn is refining (#46), resolved once by the caller rather than recomputed here:
  // from round 1 on, this turn's OWN assistant messages sit after the plan, and a per-round
  // derivation would stop recognizing the refinement half-way through the turn. Defaulted for the
  // callers that build a round-0 system out of a pre-turn history (the warm prefix, tests), where
  // deriving it is correct — and where the no-user-message-yet history gives the same answer
  // runTurn's round 0 does.
  refine: PlanMarker | null | undefined = refineTarget(history),
): string {
  const files = new Set<string>();
  const searches = new Set<string>();
  // Plan mode's read-only `bash` (#109) explores through a call that carries `command` and neither
  // `path` nor `pattern`. Without this the ledger goes blind exactly when that tool is used: it would
  // report "Nothing examined yet" every round to a model that had just read half the repo, and the
  // round-1/2 "you can probably stop" nudge (which keys on having examined something) would never
  // fire. The convergence pressure is the whole point of the ledger, so it has to see them.
  const commands = new Set<string>();
  // Web lookups (#290) explore through `query` (search) and `url` (fetch_url), which are the same
  // blind spot as bash's `command`: without them the ledger tells a model that has just grounded a
  // claim in the docs that it has examined nothing, and the early stop-exploring nudge never fires.
  const lookups = new Set<string>();
  for (const m of history) {
    if (m.role !== 'assistant') continue;
    for (const tc of m.toolCalls ?? []) {
      if (typeof tc.args.path === 'string') files.add(tc.args.path);
      if (typeof tc.args.pattern === 'string') searches.add(tc.args.pattern);
      if (typeof tc.args.command === 'string') commands.add(tc.args.command);
      if (typeof tc.args.query === 'string') lookups.add(tc.args.query);
      if (typeof tc.args.url === 'string') lookups.add(tc.args.url);
    }
  }
  const cap = (s: Set<string>): string => {
    const shown = [...s].slice(0, 8).join(', ');
    return s.size > 8 ? `${shown}, +${s.size - 8} more` : shown;
  };
  const lines = ['', '--- plan-mode status (reika, auto-generated — not user input) ---'];
  // Refinement (#46): this turn follows a plan the model already wrote, so the plan is the thing to
  // revise — not the request derived from scratch again. Stated in the regenerated ledger rather
  // than the static prompt for the usual reason (it must hold every round of the turn, and it is a
  // fact about THIS turn's history, which the prompt builder never sees), and because a small model
  // reading its own plan above with no instruction treats a follow-up as a new task: it re-derives,
  // silently dropping the decisions the earlier turns settled. The pressure lines below apply as
  // they always do — a refinement usually needs one or two checks against the delta, not an
  // exploration, and the same novelty/ceiling rule is what bounds it.
  // A fold mid-turn can take the plan message with it, leaving at most a clipped recap line — then
  // "above" is false and the plan the turn exists to revise is gone, so the ledger carries it.
  if (refine && history.includes(refine.message)) {
    lines.push(
      'A plan you wrote earlier is above — the LIVE plan. This turn follows up on it.',
      ...REFINE_LEDGER_RULE,
    );
  } else if (refine) {
    lines.push(
      'The plan you wrote earlier is the LIVE plan; it was folded out of the history, so here it is:',
      refine.content,
      'This turn follows up on it.',
      ...REFINE_LEDGER_RULE,
    );
  }
  if (files.size > 0) lines.push(`Files examined: ${cap(files)}`);
  if (searches.size > 0) lines.push(`Searches run: ${cap(searches)}`);
  if (commands.size > 0) lines.push(`Commands run: ${cap(commands)}`);
  if (lookups.size > 0) lines.push(`Web lookups: ${cap(lookups)}`);
  if (files.size === 0 && searches.size === 0 && commands.size === 0 && lookups.size === 0) {
    lines.push(
      'Nothing examined yet — start by grepping the relevant symbol or reading the entry file.',
    );
  }
  const pressureLine = planPressureLine(pressure, basis);
  if (pressureLine) lines.push(pressureLine);
  return lines.join('\n');
}

// Whether this turn's history holds any exploration call — the same fields the ledger lists.
export function planExamined(history: Message[]): boolean {
  return history.some(
    m =>
      m.role === 'assistant' &&
      (m.toolCalls ?? []).some(
        tc =>
          typeof tc.args.path === 'string' ||
          typeof tc.args.pattern === 'string' ||
          typeof tc.args.command === 'string' ||
          typeof tc.args.query === 'string' ||
          typeof tc.args.url === 'string',
      ),
  );
}
