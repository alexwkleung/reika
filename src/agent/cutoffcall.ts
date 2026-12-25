import type { ToolCall } from '../types.js';

// Long enough to show which call it was, short enough that a runaway argument is not sent back.
const CUT_OFF_ARG_CHARS = 200;

// A reply cut short, by the token limit or by the repeat check (`callspin.ts`), ends inside its last
// call. Repaired, that call is half a command or half a file. Marked even when the JSON parses: an
// engine may close it at the cut.
export function markCutOffCall(
  calls: ToolCall[],
  rawArgsLength: number,
  repeating = false,
): ToolCall[] {
  const last = calls.at(-1);
  if (!last) return calls;
  const args = Object.fromEntries(
    Object.entries(last.args).map(([k, v]) => {
      const text = typeof v === 'string' ? v : JSON.stringify(v);
      return text.length > CUT_OFF_ARG_CHARS ? [k, text.slice(0, CUT_OFF_ARG_CHARS)] : [k, v];
    }),
  );
  return [
    ...calls.slice(0, -1),
    { ...last, args, cutOffAtChars: rawArgsLength, ...(repeating && { cutOffRepeating: true }) },
  ];
}

export function isCutOff(call: ToolCall): boolean {
  return call.cutOffAtChars !== undefined;
}

export function cutOffCallSummary(call: ToolCall): string {
  if (call.cutOffRepeating) {
    return `${call.name} not run — stopped after ${call.cutOffAtChars} characters, it was repeating itself`;
  }
  return `${call.name} not run — cut off at the token limit after ${call.cutOffAtChars} characters`;
}

export function cutOffCallDirective(call: ToolCall): string {
  return call.cutOffRepeating ? REPEATING_CALL_DIRECTIVE : CUT_OFF_CALL_DIRECTIVE;
}

const REPEATING_CALL_DIRECTIVE =
  '(reika: not run. The arguments of this call kept repeating the same text, so it was stopped ' +
  'before it was finished, and nothing was changed. The arguments shown above are only its ' +
  'beginning. Send a much shorter call that lists each thing once. For text that really does ' +
  'repeat, write a short script or loop that produces it.)';

const CUT_OFF_CALL_DIRECTIVE =
  '(reika: not run. Your reply reached the token limit before this call was finished, so nothing ' +
  'was changed. The arguments shown above are only its beginning. Send a much shorter call: a ' +
  'simpler command, or a large file written in several smaller steps.)';
