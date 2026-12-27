import { unsupersededDroppedMessages } from '../provider/toolcall.js';
import type { Message } from '../types.js';

// EXPERIMENT (dropped-payload notice, #227): tell the model, once per request, that some tool
// results above show only a summary because their output was dropped. Flagged rather than shipped
// on, because it is a *prompt-level* bet and this repo's history says those often bench null (the
// preventive-alignment layer; REIKA_DEDUP_PAYLOADS, since defaulted on as a riskless no-op). It also
// has a real downside to measure, not
// just an absent upside: "re-run that call" can induce re-fetching of aged results, which costs
// rounds and re-inflates the fresh block — the dup-aged read loop the ledger→withdrawal ladder
// exists for. ON by default since 2026-09-18: a single-variable A/B on `/review 225` (n=3 off, 2 on)
// split exactly as predicted — the baseline reconstructed a dropped diff from memory and only then
// doubted itself, the ledger arm said "the output got dropped, let me re-run it" and re-fetched —
// and the feared re-fetch loop never showed, with the withdrawal ladder bounding it if it does.
// `=0` is the baseline arm. `read-trace-summary` is blind to it on a bash-fetching task (it records
// `read` only); transcripts are the instrument. Strict no-op when off.
const DROPPED_LEDGER = process.env.REIKA_DROPPED_LEDGER !== '0';

// An aged tool message serializes to its summary alone — `Ran: gh issue view 213 (505 bytes
// output)` — which reads to a model as a result it already saw and handled, not as content that is
// GONE (#227). Observed on a `/issue` turn: after both `gh` payloads aged, the model wrote "let me
// re-read the issue once more", made no tool call, and quoted issue text that does not exist. Same
// affordance rule as capPayload's truncation marker (#102): an unservable state must be loud rather
// than silently look like success.
//
// Stated ONCE per request rather than per message. The per-message form was measured at ~2,700
// chars on a 30-round turn (~19% of the serialized request) — the note runs ~2.7x the aged summary
// it annotates — and being mid-history it moves the compaction trigger, the keep boundary and the
// cap arithmetic at once. As a ledger it costs one line, rides the same transport as every other
// ledger (system suffix, or the trailing note under REIKA_PREFIX_STABLE where the tail is rewritten
// each round anyway), and touches no budget walk. Emitted only when something actually was dropped,
// so it can never make a false claim. A dropped result with a live newer copy under the same summary
// is left out, or the notice reads as saying the live copy is gone.
// Single gate for all four compositions (see buildDroppedPayloadLedger). Routing every call site
// through one predicate is deliberate: the first version of this change reached only two of the
// four, and a bare `FLAG && hasDroppedPayloads(...)` at each site is the same mistake waiting to
// happen. Returns '' when the flag is off or nothing was actually dropped. `paused` is whether
// inspection is withdrawn this round (agent mode only) — the notice must not tell the model to
// re-run a call the loop ledger in the same request says is paused.
export function droppedPayloadLedgerFor(
  history: Message[],
  prefixStable: boolean,
  paused = false,
): string {
  if (!DROPPED_LEDGER) return '';
  const dropped = unsupersededDroppedMessages(history, prefixStable);
  return dropped.length
    ? buildDroppedPayloadLedger(
        dropped.map(m => m.summary),
        paused,
      )
    : '';
}

// How many dropped calls the notice names, newest first; the rest are counted. Bounded because the
// notice rides every request once anything was dropped, and a small window pays for every line.
export const DROPPED_LEDGER_MAX_LISTED = 8;

const DROPPED_LEDGER_SUMMARY_CHARS = 100;

// The sentence that identifies this ledger in a composed request. Exported so the debug line can
// look for it in the ACTUAL system/tail bytes rather than re-running the gate — the composition has
// four sites and re-deriving "did it fire?" is how a check drifts from what shipped.
export const DROPPED_LEDGER_MARKER = 'Their output was dropped to make room';

// Names the dropped calls and says the note repeats: sent generically every round, inkling read each
// copy as a new message from the user ("The user sent a context limit warning again") and concluded
// its fresh reads were dropped too, then re-read slices it still had in context. `paused` defers the
// re-run advice to when reading comes back, so it cannot contradict the withdrawn loop ledger in the
// same request (which says reading and searching are paused).
export function buildDroppedPayloadLedger(summaries: string[], paused = false): string {
  const newest = summaries.slice(-DROPPED_LEDGER_MAX_LISTED).reverse();
  const earlier = summaries.length - newest.length;
  const clip = (s: string) =>
    s.length > DROPPED_LEDGER_SUMMARY_CHARS
      ? `${s.slice(0, DROPPED_LEDGER_SUMMARY_CHARS - 1)}…`
      : s;
  return [
    '--- reika status (auto-generated — not user input; repeated every round, not a new message) ---',
    'These tool results above now show only their summary line or a short outline.',
    `${DROPPED_LEDGER_MARKER}; it is not in your context any more:`,
    ...newest.map(s => `- ${clip(s)}`),
    ...(earlier > 0 ? [`- and ${earlier} earlier`] : []),
    'Every other tool result above, including the newest, is still in your context as shown. This is',
    'a context limit, not a failed command, and it does not mean you already handled those results.',
    paused
      ? 'If you still need what one of them returned, re-run that call once reading comes back — do'
      : 'If you still need what one of them returned, re-run that call — do not answer from memory of',
    paused
      ? 'not answer from memory of it, and do not re-run calls whose output you still have.'
      : 'it, and do not re-run calls whose output you still have.',
  ].join('\n');
}
