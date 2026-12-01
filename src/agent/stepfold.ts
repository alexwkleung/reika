import type { PlanStep } from './plantrack.js';

// EXPERIMENT (#1136, REIKA_STEP_FOLD=1, default off): when a plan step is checked off on a tight
// window, ask for a note on what that step established and fold everything after the plan into it.
// A pressure fold lands wherever the model happens to be, often mid-step; a step boundary is where
// the model knows what it found, and the next step needs its own files rather than the last one's.
// Read per call so a test can toggle it.
export function stepFoldEnabled(): boolean {
  return process.env.REIKA_STEP_FOLD === '1';
}

// Prompt estimate over the compaction threshold. Below it a fold buys room nobody needs yet and
// still costs a full re-prefill, since the recap joins the system block.
export const STEP_FOLD_MIN_FILL = 0.5;

// Too little after the plan to be worth a note round and a re-prefill.
export const STEP_FOLD_MIN_CHARS = 6000;

export function stepFoldDue(o: {
  done: number;
  doneAtLastFold: number;
  total: number;
  fill: number | undefined;
  spanChars: number;
}): boolean {
  if (o.done <= o.doneAtLastFold || o.done >= o.total) return false;
  if ((o.fill ?? 0) < STEP_FOLD_MIN_FILL) return false;
  return o.spanChars >= STEP_FOLD_MIN_CHARS;
}

// Done counts waived steps too: the gate gave up on them, and nothing after them will check them.
export function stepsSettled(steps: PlanStep[]): number {
  return steps.filter(s => s.done || s.waived).length;
}

export function nextOpenStep(steps: PlanStep[]): PlanStep | undefined {
  return steps.find(s => !s.done && !s.waived);
}

export function buildStepFoldDirective(next: PlanStep | undefined): string {
  return [
    '--- step note (reika, auto-generated — not user input) ---',
    'A plan step is done. The tool output since the plan is about to be folded away, and this note',
    'is what replaces it. Under 1500 characters, write what the remaining steps need from it: file',
    'paths, function names, exact signatures or strings you will use, and what you changed.',
    next ? `Name where step ${next.n} ("${next.text}") makes its change.` : '',
    'Do not call any tool in this reply, and do not start the next step yet.',
  ]
    .filter(Boolean)
    .join('\n');
}

export function stepFoldContinue(next: PlanStep | undefined): string {
  return next
    ? `(reika: the work before step ${next.n} is folded into your note above. Continue with step ${next.n}: ${next.text})`
    : '(reika: the finished steps are folded into your note above. Continue with the plan.)';
}
