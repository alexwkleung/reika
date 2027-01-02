import { OWN_ANSWER_DIRECTIVE } from '../tools/ask.js';

export type AnsweredQuestion = { question: string; answer: string; own?: boolean };

// Persistent, non-aging record of what the user has already settled this turn (tools/ask.ts). Same
// mechanism as the loop ledgers, for the same reason: the answer arrives as a tool result, and tool
// results age out under compaction — on a 16-24k window, well inside the turn that asked. A model
// that loses the answer does not fall back to guessing, it falls back to re-deriving the question,
// which is precisely the state the question was asked from. Pinning it to the regenerated suffix
// costs a few dozen tokens a round and makes the answer the one thing in the turn that cannot be
// forgotten. Empty (and therefore inert, including at round 0) until a question is actually answered.
//
// The answer settles the one point that was asked, not the turn: ask_user fires mid-discussion as
// readily as mid-edit (its trigger is "two readings would produce different code"), and the earlier
// "Build exactly what that answer says" read as a go-ahead to implement whatever was being discussed
// — observed on an API model that reasoned "the system says build it" into an unrequested refactor.
// The prohibition half is the anti-relitigation force weak models need and is unchanged.
// Only a picked option gets it: a typed answer may leave the question open (OWN_ANSWER_DIRECTIVE).
export function buildQuestionLedger(answers: AnsweredQuestion[]): string {
  if (answers.length === 0) return '';
  const picked = answers.filter(a => !a.own);
  const own = answers.filter(a => a.own);
  const lines = ['', '--- reika status (auto-generated — not user input) ---'];
  if (own.length > 0) {
    lines.push('You asked the user:');
    for (const a of own) lines.push(`  Q: ${a.question}`, `  A: ${a.answer}`);
    lines.push(OWN_ANSWER_DIRECTIVE);
  }
  if (picked.length > 0) {
    lines.push('The user has already answered this, and it is settled:');
    for (const a of picked) lines.push(`  Q: ${a.question}`, `  A: ${a.answer}`);
    lines.push(
      'That settles this one point — continue what you were doing on that basis. Do not re-open it,',
      'do not weigh the alternatives again, and do not ask about it a second time.',
    );
  }
  return lines.join('\n');
}
