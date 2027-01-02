import type { EditFailure } from '../types.js';

// Persistent, non-aging recovery directive for a `diverged` edit failure (anchor present, one line
// off) that has started looping. The edit tool already reports the divergence in its result summary,
// but that string ages out under compaction before a period >= 2 loop returns to it — the same reason
// the loop ledger lives in the regenerated system suffix rather than a per-call nudge. This lifts the
// exact divergence AND the verbatim current bytes into the suffix and frames the single fix the model
// must make: copy old_string character-for-character from the text shown. Emitted for one round only.
export function buildEditRecoveryLedger(failure: EditFailure): string {
  if (failure.kind !== 'diverged') return '';
  return [
    '',
    '--- reika status (auto-generated — not user input) ---',
    `Your edit to ${failure.path} failed because line ${failure.divergentLine} does not match your ` +
      `old_string: you expected "${failure.expected}", but the file actually has "${failure.actual}".`,
    'Re-reading will not change this — here is the current text of that region, verbatim:',
    '',
    failure.excerpt,
    '',
    'Make ONE edit whose old_string is copied character-for-character from the text above (the part ' +
      'after the line-number gutter), so it matches the file exactly. If the change does not belong ' +
      'here after all, say so and stop instead of retrying.',
  ].join('\n');
}

// The edit-recovery dead-end's report. A `diverged` failure names the line that differs: the
// target is there, so "the plan may reference code that doesn't exist" would send the user hunting
// for a problem the file does not have.
export function buildEditRecoveryStopMessage(failure: EditFailure | undefined): string {
  const file = failure ? `\`${failure.path}\`` : 'the file';
  if (failure?.kind === 'diverged') {
    return (
      `My edit to ${file} didn't apply: line ${failure.divergentLine} differs from the text I ` +
      `expected (expected \`${failure.expected}\`, the file has \`${failure.actual}\`). I've ` +
      `stopped instead of looping. Ask me to continue and I'll re-read that part of the file and ` +
      `retry the edit from its current text.`
    );
  }
  return (
    `I kept trying to edit ${file} but the text I expected isn't in the file, so the change can't ` +
    `be applied as planned — the plan may reference code that doesn't exist there. I've stopped ` +
    `instead of looping. Please confirm the change belongs in that file, or point me at the right ` +
    `location.`
  );
}

// Payload attached to an `absent` edit failure when the file's bytes are not in the model's context
// (see the call site in loop.ts). Rides the tool result rather than the system suffix: unlike the diverged
// recovery ledger — which must survive several rounds to reach a period-2 loop — this is consumed by
// the very next round, and the failure result is always live for that round.
//
// Says the quiet part explicitly. A model in this state reliably invents an explanation (the observed
// one: "a formatter must have rewritten the file"), and a rationalization it believes is what turns a
// one-round correction into a spiral — so the directive names the real cause and forecloses the retry
// from memory.
export function buildAbsentGrounding(failure: Extract<EditFailure, { kind: 'absent' }>): string {
  const head =
    `(reika: this edit was NOT applied. Your old_string matches nothing in ${failure.path} — not even ` +
    "ignoring whitespace — and that file's current contents are not in your context, so it was " +
    'written from memory rather than from the file. Nothing has rewritten the file: do not retry the ' +
    'same old_string, and do not assume a formatter or linter changed it.';
  if (failure.excerpt === undefined) {
    return (
      `${head} Nothing in the file closely resembles what you sent, so there is no region to show ` +
      `you — read ${failure.path} before retrying. The change may belong in another file, or to code ` +
      'that does not exist yet.)'
    );
  }
  return (
    `${head} The closest region is around line ${failure.at}; here it is verbatim:\n\n` +
    `${failure.excerpt}\n\n` +
    'Build your next old_string character-for-character from the text above — only what follows the ' +
    `\`NNNNN│\` gutter, indentation included. If the change belongs elsewhere, read ${failure.path} ` +
    'instead of guessing again.)'
  );
}
