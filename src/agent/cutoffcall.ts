import type { ToolCall } from '../types.js';

// Long enough to show which call it was, short enough that a runaway argument is not sent back.
const CUT_OFF_ARG_CHARS = 200;

// A reply that ends on the token limit ends inside its last call. Repaired, that call is half a
// command or half a file. Marked even when the JSON parses: an engine may close it at the cut.
export function markCutOffCall(calls: ToolCall[], rawArgsLength: number): ToolCall[] {
  const last = calls.at(-1);
  if (!last) return calls;
  const args = Object.fromEntries(
    Object.entries(last.args).map(([k, v]) => {
      const text = typeof v === 'string' ? v : JSON.stringify(v);
      return text.length > CUT_OFF_ARG_CHARS ? [k, text.slice(0, CUT_OFF_ARG_CHARS)] : [k, v];
    }),
  );
  return [...calls.slice(0, -1), { ...last, args, cutOffAtChars: rawArgsLength }];
}

export function isCutOff(call: ToolCall): boolean {
  return call.cutOffAtChars !== undefined;
}

export function cutOffCallSummary(call: ToolCall): string {
  return `${call.name} not run — cut off at the token limit after ${call.cutOffAtChars} characters`;
}

export const CUT_OFF_CALL_DIRECTIVE =
  '(reika: not run. Your reply reached the token limit before this call was finished, so nothing ' +
  'was changed. The arguments shown above are only its beginning. Send a much shorter call: a ' +
  'simpler command, or a large file written in several smaller steps.)';
