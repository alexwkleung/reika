import { parsePlanSteps, type PlanStep } from './plantrack.js';

// EXPERIMENT (#1136, REIKA_TRIGGERED_PLAN=1, default off): an agent turn that has read many files
// without changing any, or has started losing context to trims, is asked once for a written plan,
// which then becomes the turn's checklist through the ordinary plan machinery (ledger, done-gate,
// check-offs). The prompt-line version ("plan first if the task is big") was not built: it keys on
// a forecast of task size, the shape the #273 routing rule measured 0/2 on. This keys on what the
// harness has observed. Read per call so a test can toggle it.
export function triggeredPlanEnabled(): boolean {
  return process.env.REIKA_TRIGGERED_PLAN === '1';
}

// Distinct files read in the turn before its first change. In an inkling-2-mini /issue 642 run at
// 32k the first trim came after seven distinct files and no change; six fires just before it.
export const TRIGGER_MIN_FILES = 6;

// The file count fires only once the prompt is past this share of the compaction threshold. Reading
// six files on a roomy window is ordinary exploration, and the plan exists for a model that is
// losing what it read. A trim already means pressure, so it needs no gate.
export const TRIGGER_MIN_FILL = 0.5;

export type TriggerReason = 'files' | 'trim';

export function triggeredPlanReason(o: {
  round: number;
  lastRound: boolean;
  editingStarted: boolean;
  hasPlan: boolean;
  filesRead: number;
  shrinksThisTurn: number;
  // Prompt estimate over the compaction threshold; undefined with no known window.
  fill: number | undefined;
}): TriggerReason | null {
  if (o.round < 1 || o.lastRound || o.editingStarted || o.hasPlan) return null;
  if (o.filesRead >= TRIGGER_MIN_FILES && (o.fill ?? 0) >= TRIGGER_MIN_FILL) return 'files';
  if (o.shrinksThisTurn > 0) return 'trim';
  return null;
}

export function buildTriggeredPlanDirective(reason: TriggerReason, filesRead: number): string {
  const why =
    reason === 'files'
      ? `You have read ${filesRead} files in this task and changed none yet.`
      : 'The context is filling and older tool output is being dropped.';
  return [
    '--- plan request (reika, auto-generated — not user input) ---',
    why,
    'Before going further, write the plan for the rest of this task as a numbered list: one step per',
    'file or change, each naming the file it touches in backticks, and the command that checks it if',
    'there is one. Do not call any tool in this reply. Reika keeps the list as your checklist, and you',
    'continue from step 1 on the next round.',
    'If the task needs no change to any file (a question to answer), reply with only: no plan',
  ].join('\n');
}

// Sent after the plan so the request does not end on an assistant turn, which a hosted API may
// reject and a local engine continues as a prefill.
export const TRIGGERED_PLAN_CONTINUE =
  '(reika: the plan above is now tracked as your checklist. Continue with step 1.)';

// A reply counts as a plan only when it has at least two steps and one of them names a file, since
// a step that names neither a file nor a command can never be checked off or enforced.
export function triggeredPlanFrom(reply: {
  content?: string;
  reasoning?: string;
}): { text: string; steps: PlanStep[] } | null {
  const text = (reply.content?.trim() || reply.reasoning?.trim()) ?? '';
  const steps = parsePlanSteps(text);
  if (steps.length < 2 || !steps.some(s => s.paths.length > 0)) return null;
  return { text, steps };
}
