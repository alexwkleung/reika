import { resolveUserPath } from '../tools/_paths.js';
import { READ_DEFAULT_LIMIT } from '../tools/read.js';
import { MUTATING_TOOLS } from './mutations.js';

// Navigation/inspection tools whose repeats we watch for loops. Re-issuing one and getting
// the same result is a no-progress loop. `bash` is included because weak models run `grep`/
// `ls` through it; its summary carries the output byte count, so a repeat only fires on
// byte-identical output (a flaky/changed command differs and is left alone).
const TRACKED_TOOLS = new Set(['read', 'grep', 'list', 'glob', 'bash']);

// The repeat key for a call. `read` normalizes away `limit` and keys on (path, offset): a
// model that re-reads from the same position with a different window — read(path, limit=100)
// then limit=300 then limit=80, all starting at line 1 — is looping even though each summary
// differs. Other tracked tools key on their result summary, which encodes their semantic
// identity (list dir, bash command + byte count) — except grep and glob, whose summaries name the
// pattern but not where it was searched, so the scope is added: the same count in another folder is
// a different result (#1299). Resolved, so `src`, `./src` and the absolute path stay one search.
function repeatKey(
  name: string,
  args: Record<string, unknown>,
  summary: string,
  cwd: string,
): string {
  if (name === 'read') return `read\0${String(args.path ?? '')}\0${Number(args.offset ?? 1)}`;
  if (name === 'grep' || name === 'glob') {
    const scope = resolveUserPath(cwd, String(args.path ?? '.'));
    const include = name === 'grep' && args.include ? String(args.include) : '';
    return `${name}\0${scope}\0${include}\0${summary}`;
  }
  return `${name}\0${summary}`;
}

// Per-key repeat memory. `window` and `narrowings` only matter for reads (see the carve-out in
// flagRepeatedCall); other tools carry Infinity/0 and behave as a bare counter.
export type RepeatEntry = { count: number; window: number; narrowings: number };

// How many times a shrinking window may restart the repeat run for one read region — the same
// bound readtrace.ts uses (MAX_NARROWINGS there), kept in step so the metric and the nudge agree
// about which read is the loop.
const MAX_NUDGE_NARROWINGS = 3;

// On a repeat of the same tracked call within a turn, append an escalating redirect to the
// payload so a looping model gets a "this won't change" signal at the point of recency.
// Untracked tools (fetch/search/subagent/unknown) pass through; mutating tools reset memory.
export function flagRepeatedCall(
  seen: Map<string, RepeatEntry>,
  name: string,
  args: Record<string, unknown>,
  summary: string,
  payload: string | undefined,
  cwd: string,
): string | undefined {
  if (MUTATING_TOOLS.has(name)) {
    seen.clear();
    return payload;
  }
  if (!TRACKED_TOOLS.has(name)) return payload;
  const key = repeatKey(name, args, summary, cwd);
  const prior = seen.get(key);
  // Resolved exactly as the read tool resolves it, so a default-window read followed by an explicit
  // narrower one compares as narrowing rather than as a repeat.
  const window = name === 'read' ? Math.max(1, Number(args.limit ?? READ_DEFAULT_LIMIT)) : Infinity;
  let entry: RepeatEntry;
  if (!prior) {
    entry = { count: 1, window, narrowings: 0 };
  } else if (window < prior.window && prior.narrowings < MAX_NUDGE_NARROWINGS) {
    // A strictly smaller window from the same start line is the move the fit-to-window omission
    // marker (provider/toolcall.ts capPayload) asks for: the earlier copy arrived with its middle
    // cut out, and a narrower read is how the model gets those bytes. Observed on a 24k window:
    // read(1-300) capped -> read(1-150) capped again AND told "re-reading won't make progress" —
    // the nudge contradicted the marker and the model spun on which one to believe. Restart the
    // run instead of counting it; repeating the same narrow window afterwards falls through to
    // the counter, so genuine spinning is still caught a round later. Mirrors readtrace.ts, which
    // already classes this read as `narrowed` — this is the path whose text the model sees.
    entry = { count: 1, window, narrowings: prior.narrowings + 1 };
  } else {
    entry = { count: prior.count + 1, window, narrowings: prior.narrowings };
  }
  seen.set(key, entry);
  const count = entry.count;
  if (count <= 1) return payload;
  // For reads, point at the exact range (the summary names path + lines) so a weak model gets a
  // concrete redirect, not a generic "do something different". The claim is anchored on the always-
  // true fact — re-reading the same start line with the same window returns the same bytes —
  // rather than on where any prior copy lives: this read's own payload is live in the next request
  // by construction, so the nudge needs no liveness check. "Live" is not "whole", though: the cap
  // can have cut this copy too, so the remedy named is the one that works in that case as well.
  if (name === 'read') {
    return (
      (payload ?? '') +
      `\n\n(reika: you have re-read this same range ${count} times this turn (${summary}) — ` +
      `re-reading the same start line with the same window returns the same bytes and won't make ` +
      `progress. If this copy arrived with its middle omitted, read a range small enough to arrive ` +
      `whole (the omission marker says how many lines fit). Otherwise act on what you already ` +
      `have, page to a different part of the file, or open another file.)`
    );
  }
  return (
    (payload ?? '') +
    `\n\n(reika: you have run this ${name} ${count} times this turn with the same result — it ` +
    `will not change by repeating it. Make a different move: page to a different part of the ` +
    `file, search for the specific symbol you need, open a different file, or act on what you ` +
    `already have.)`
  );
}
