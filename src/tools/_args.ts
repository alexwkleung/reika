import type { ToolResult } from '../types.js';

// A required argument the call left out. Without this `String(undefined)` became the path: `read`
// answered with an ENOENT for a file called 'undefined', which names nothing the model can fix, and
// `write` created that file. An empty string is an argument (`new_string: ""` deletes), so only an
// absent one counts.
export function missingArgsResult(
  verb: string,
  args: Record<string, unknown>,
  required: readonly string[],
): ToolResult | undefined {
  const missing = required.filter(name => args[name] === undefined || args[name] === null);
  if (missing.length === 0) return undefined;
  const given = Object.keys(args).filter(name => args[name] !== undefined && args[name] !== null);
  const what =
    given.length === 0
      ? 'the call arrived with no arguments, or they were not valid JSON'
      : `missing ${missing.join(', ')} (the call only had ${given.join(', ')})`;
  return {
    summary: `${verb} failed: ${what}. Nothing ran. Send it again with ${required.join(', ')}.`,
  };
}
