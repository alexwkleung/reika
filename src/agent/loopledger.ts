import { positionalEditsEnabled } from '../tools/_lineref.js';
import type { ToolResult } from '../types.js';
import type { LoopingRead } from './readtrace.js';

// Read-only/inspection tools withdrawn when a loop persists past the ledger (the loop-break tier).
// edit/write/bash stay, so the model can still complete the task — it just can't keep hiding in the
// read it's circling. Enforced at dispatch too, because this model emits reads as in-band XML and
// would otherwise route around an omitted tool.
export const INSPECTION_TOOLS = new Set(['read', 'grep', 'glob', 'list']);

// Rounds a loop must stay active (ledger shown and ignored) before escalating from the directive to
// withdrawing the inspection tools. 2 gives the ledger one full round to work first. This is the
// agent-mode analogue of plan mode's forced tool-withdrawal: directives get ignored by these
// models (observed twice — soft nudge, then ledger); "a weak quant can't call a tool that isn't
// there" is what actually forces the explore→act transition (the stop-and-commit failure).
export const LOOP_WITHDRAW_AFTER = 2;

// How to name what was just paused, from this turn's actual tool list. The withdrawal ladder pauses
// two things — the INSPECTION_TOOLS set, refused at dispatch, and the read-only shell commands
// `isInspectionEscape` catches — and a mode that has only one of the two must not be told about the
// other. Falls back to the bare noun rather than an empty string: withdrawal can only fire on a turn
// that looped, which needs some inspection surface, so the fallback is unreachable in practice and
// exists so the sentence is never malformed.
export function withdrawnToolsPhrase(toolNames: ReadonlySet<string>): string {
  const named = [...INSPECTION_TOOLS].filter(n => toolNames.has(n));
  const shell = toolNames.has('bash');
  // The full-list branch is spelled out rather than assembled so agent mode's text stays
  // byte-identical to what it was before this became list-aware.
  if (named.length > 0 && shell) {
    return `inspection tools (${named.join('/')}, and read-only shell commands like grep/cat/tail)`;
  }
  if (named.length > 0) return `inspection tools (${named.join('/')})`;
  if (shell) return 'read-only shell commands (grep/cat/tail and similar inspection)';
  return 'inspection tools';
}

// What a withdrawn model still has to ACT with, named from the same list (#377: a tool result must
// never point the model at a tool it does not have — and a model told to reach for a tool it cannot
// see does not reach for anything). Agent mode has edit/write. Minimal mode (#391) has only bash,
// where the remedy is a writing command and still available: withdrawal pauses the INSPECTION half
// of bash, never the mutating half, precisely so real work survives the pause. Chat mode has
// neither, so the only remedies left are the two that need no tool at all — which is why this is a
// remedy CLAUSE rather than a tool name spliced into a fixed sentence.
export function withdrawalRemedy(toolNames: ReadonlySet<string>): string {
  if (toolNames.has('edit') || toolNames.has('write')) {
    return 'Make the edit the task requires with the edit/write tools';
  }
  if (toolNames.has('bash')) {
    return 'Make the change the task requires by running the command that applies it';
  }
  return 'Answer from what you already have';
}

// #1132: the pause is where a model must edit and cannot fetch the bytes an old_string needs, while
// the positional form needs only an anchor, or the N:hash a trimmed read's outline still carries.
// Only when the positional edit is registered (same flag), so the pause is unchanged otherwise.
export function positionalPauseHint(toolNames: ReadonlySet<string>): string {
  if (!toolNames.has('edit') || !positionalEditsEnabled()) return '';
  // The second sentence answers inkling's observed hesitation: it chose insert_after four rounds
  // running and each time ran a read to confirm the anchor first, which the pause then refused.
  return "If you no longer have the exact text, edit can insert after a line containing a short string (insert_after), or replace start_line..end_line using the N:hash from an earlier read's gutter. A wrong anchor or a stale hash writes nothing and the reply says what to fix, so make the edit directly rather than checking the file first.";
}

// When reading comes back, said so a cornered model knows the pause is not the end of the turn:
// inkling-2-mini stopped on its first paused round in 5 of 5 pauses with "the tools are paused, so I
// cannot re-read", and kept working when told the pause would lift. A FAILED edit also ends the hold
// (edit recovery needs reads); that is left unsaid, or a junk edit would buy the reads back. The
// second sentence is aimed at the round the pause lifts: the ledger is gone by then (a refused read
// is never recorded, so nothing reads as looping), but the refusal's own payload is still the newest
// tool result, so this is the one text that reaches the model at the moment it re-reads. It is
// phrased conditionally and names no round — no countdown and no "wait for the pause": a release
// the model can name is a round it can sit out instead of acting.
export function withdrawalReturn(toolNames: ReadonlySet<string>): string {
  if (toolNames.has('edit') || toolNames.has('write')) {
    return 'The pause is temporary: reading comes back once an edit to an existing file lands (a new file does not count), or after a few rounds. If you do still need to re-read then, fetch only the lines the edit needs and make the edit in that same round.';
  }
  if (toolNames.has('bash')) {
    return 'The pause is temporary: reading comes back once a command changes an existing file (a new file does not count), or after a few rounds. If you do still need to re-read then, fetch only the lines the change needs and make it in that same round.';
  }
  return 'The pause is temporary: reading comes back after a few rounds.';
}

// The escape that is neither an edit nor another read, carried by every loop block. `ask_user` is
// named only when the turn actually has it (#377: a model told to reach for an absent tool reaches
// for nothing); otherwise the only honest way out is to state what is missing and stop, which needs
// no tool at all.
function blockerStep(toolNames: ReadonlySet<string>): string {
  return toolNames.has('ask_user')
    ? 'If something is genuinely missing, call ask_user and say what is missing in one line.'
    : 'If something is genuinely missing, say what is missing and stop.';
}

// The hard tier of the loop ledger as numbered steps, wrapped per mode. The remedy differs (see
// withdrawalRemedy) but the two escapes that need no tool at all — stop if the work is complete, or
// name the blocker — survive in every mode: they are what keeps a cornered model from being forced
// into a wrong change.
function withdrawnLedgerLines(toolNames: ReadonlySet<string>): string[] {
  const remedy = withdrawalRemedy(toolNames);
  // "using what you have already read" only adds anything when the remedy names a tool to act
  // with; chat mode's remedy already says it in full.
  const act =
    toolNames.has('edit') || toolNames.has('write') || toolNames.has('bash')
      ? `${remedy}, using what you have already read.`
      : `${remedy}.`;
  return [
    'Reading and searching are now PAUSED.',
    'Do this next — the first that applies:',
    `1. ${act}`,
    '2. If the work is already complete, say so and stop.',
    `3. ${blockerStep(toolNames)}`,
    ...(positionalPauseHint(toolNames) ? [positionalPauseHint(toolNames)] : []),
    withdrawalReturn(toolNames),
  ];
}

// Returned in place of a withdrawn inspection call. No content, so it can't re-fuel the loop or
// inflate context; it just states the rule and the way out. Built per turn rather than held as a
// const because both halves — what is paused, and what to do instead — depend on the tool list.
// "now" is load-bearing: the hold lifts on its own, so a bare "gets this same reply" would be false.
export function buildWithdrawalDirective(toolNames: ReadonlySet<string>): string {
  return (
    `(reika: this is deliberate, not a fault. ${withdrawnToolsPhrase(toolNames)} are paused ` +
    'because the work has repeated without making progress. Sending this call again now gets ' +
    `this same reply, so do not retry it. ${withdrawalRemedy(toolNames)}. If the work is already ` +
    `complete, say so and stop. ${blockerStep(toolNames)} ` +
    (positionalPauseHint(toolNames) ? `${positionalPauseHint(toolNames)} ` : '') +
    `${withdrawalReturn(toolNames)})`
  );
}

// Whether to escalate from the loop ledger to withdrawing the inspection tools. Fires once a loop has
// stayed active LOOP_WITHDRAW_AFTER rounds (the ledger got its shot first), with exactly one
// exemption: edit-recovery (editRecovery=true, an unresolved failed edit). A model failing the same
// edit needs to READ to rebuild old_string — pausing inspection only forces more failing edits
// (observed: it oscillated edit-fail ↔ re-read at crossSim=1.0). That dead-end gets a graceful stop
// (see runTurn in loop.ts), not withdrawal.
//
// There used to be a second exemption — read loops were suppressed once editing had begun, on the
// theory that a post-edit re-read is usually re-fetching bytes that aged out rather than looping. It
// was already wrong once (a reasoning loop post-edit never broke out, which is why reasoningLoop was
// threaded in to override it), and it was wrong again on a kimi-k3 turn that edited five times and
// then re-read App.tsx lines 600-659 NINE times while withdrawal stayed off, because editingStarted
// was true and no edit was currently failing.
//
// The suppression is redundant with the detector it guards. `loopingReads` already demands 3 identical
// passes over the same (path, offset) within LOOP_RECENT_ROUNDS — a genuine post-aging refetch is one
// pass, maybe two, and never recent-and-repeated three times over. Anything that clears that bar is a
// loop whether or not an edit has landed, and `editRecovery` covers the one case where reading is the
// legitimate response. So the loop type no longer changes the answer, and neither reasoningLoop nor
// editingStarted is consulted here any more.
export function shouldWithdrawInspection(opts: {
  loopActiveRounds: number;
  editRecovery: boolean;
}): boolean {
  if (opts.loopActiveRounds < LOOP_WITHDRAW_AFTER) return false;
  return !opts.editRecovery;
}

// Rounds a withdrawal is held after the loop goes quiet (#808). Refused reads are not recorded, so a
// complying model's loop leaves the recency window and the pause used to lift on the next round —
// and since coverage depth never resets on an unchanged file, its next read re-flagged it. That
// toggle of the tool list cost a full re-prefill each way (~22 in one 163-round run), which is what
// the hold was for; #927 cut 5 → 4 once `REIKA_WITHDRAW_KEEP_TOOLS` (on by default) kept the list
// through a pause, and edits during a pause land in its early rounds, so the tail collected nothing
// but the identical refusal line in the scrollback (`buildWithdrawalDirective` says the same thing
// each round it is hit). 2 is the minimum that still states the reason and then confirms it: a model
// that spams `read` sees the directive twice, which is all a text refusal can say. Held until the
// tree changes as well, capped so a model that has declared itself stuck still gets reads back.
export const WITHDRAW_HOLD_ROUNDS = 2;

// What ends a hold early: a change to a file that already existed. A new file does not count: told
// that reading returns once an edit lands, a model wrote `.read-unblock` ("I'll write a small file to
// unblock reading") and got its reads back for a one-line junk file. `write` only ever creates.
export function liftsWithdrawal(name: string, changes: ToolResult['changes']): boolean {
  if (name === 'edit') return true;
  return name === 'bash' && !!changes && changes.files.some(f => f.kind !== 'created');
}

// Whether a withdrawal already in force stays on this round although the loop no longer reads as
// active. `since` is the round it began; `mutated` is whether `liftsWithdrawal` has seen a change since then.
export function holdWithdrawal(opts: {
  round: number;
  since: number | undefined;
  mutated: boolean;
  editRecovery: boolean;
}): boolean {
  if (opts.since === undefined || opts.mutated || opts.editRecovery) return false;
  return opts.round - opts.since < WITHDRAW_HOLD_ROUNDS;
}

// Agent-mode counterpart to the plan ledger: a persistent, non-aging stop signal for a confirmed
// loop — either a tight read repeat (ReadTrace.loopingReads, which names the files via `looping`) or
// cross-round reasoning rumination (caller passes an empty `looping`, so the message names the symptom
// generically). The per-payload nudge (flagRepeatedCall) can't break a period >= 2 loop on a one-round
// liveness window — it ages out before the loop returns to that call — so the signal must live in
// the system suffix, which is regenerated each round and never ages. Emitted ONLY while a loop is
// active, so a healthy turn never sees it. The blocker escape (`blockerStep`) is load-bearing:
// it gives a cornered model an out that isn't a premature wrong edit (e.g. naming a symbol its
// searches can't find — exactly the observed 0-match grep loop). `withdrawn` adds the harder line
// once we've escalated to pulling the inspection tools.
export function buildAgentLoopLedger(
  looping: LoopingRead[],
  withdrawn: boolean,
  toolNames: ReadonlySet<string>,
): string {
  const files = looping
    .slice(0, 8)
    .map(l => (l.offset > 1 ? `${l.path}:L${l.offset}` : l.path))
    .join(', ');
  const lines = ['', '--- reika status (auto-generated — not user input) ---'];
  // `looping` is empty for a pure reasoning loop (cross-round rumination, where each read pages a
  // fresh region or re-runs the same fruitless search so ReadTrace sees no repeat) — name the symptom
  // generically there; name the specific files when there's a tight read repeat to point at.
  lines.push(
    files
      ? `You have re-read the same file(s) several times this turn and the content has not changed: ${files}.`
      : 'You have repeated the same reasoning and searches several times this turn without converging on the task.',
  );
  if (withdrawn) {
    lines.push(...withdrawnLedgerLines(toolNames));
  } else if (files) {
    lines.push(
      'Re-reading them returns identical bytes — it will not surface anything new.',
      `${withdrawalRemedy(toolNames)}, using the text you already have. If you need lines you do`,
      `not have, read those first. ${blockerStep(toolNames)}`,
    );
  } else {
    // Chat mode's remedy already says "from what you already have", so the "decide" lead-in would
    // only repeat it.
    lines.push(
      toolNames.has('edit') || toolNames.has('write') || toolNames.has('bash')
        ? 'Repeating them will not surface anything new. Decide from what you already have.'
        : 'Repeating them will not surface anything new.',
      `${withdrawalRemedy(toolNames)}. ${blockerStep(toolNames)}`,
      // The observed 0-match grep loop: the escape needs a concrete case, or a cornered model keeps
      // searching for a symbol that was never there.
      'For example, if a symbol your searches cannot find is what is missing, say so instead of',
      'searching again.',
    );
  }
  return lines.join('\n');
}

// Steered directive appended to the agent-mode system suffix on the one converge-retry round before
// commitAgentLoopStop. Agent analogue of buildPlanWritePrompt's steer: names the self-questioning
// spiral and pushes the model to commit to an action, echoing the phrasing that broke the loop in
// practice. Exported + pure for tests.
export function buildConvergeSteer(): string {
  return [
    '--- reika status (auto-generated — not user input) ---',
    'You have repeated the same step without converging — re-questioning your approach instead of',
    'acting. Do NOT overcomplicate this. Commit to ONE concrete action now: make the edit the task',
    'needs, or give the final answer. Do not deliberate further, do not re-read or re-check, and do',
    'not keep second-guessing yourself — act on what you already have.',
  ].join('\n');
}
