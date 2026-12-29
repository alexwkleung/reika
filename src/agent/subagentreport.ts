import type { ChangedFile, Config, Message } from '../types.js';
import { spillResult } from '../tools/_spill.js';

// Subagent bounded return (#340). A subagent's end product is a report, exactly as plan mode's is a
// plan, and it needs the same closure signal: without one, a subagent under aging re-reads what it
// lost until someone aborts it (observed: 90 minutes, 14 slices of one file, `(aborted)` handed
// back to the parent). At its last round the loop withdraws every tool and sends this; the reply is
// the digest. Partial and grounded beats nothing.
//
// "Not covered" is asked for by name because it is what the parent acts on: the coverage note below
// is the harness's deterministic version of the same list, and the two together are what let the
// parent hand the remainder to a second subagent instead of reading it into its own context.
export const SUBAGENT_REPORT_DIRECTIVE =
  '(reika: this is your last round and tools are withdrawn. Write your report now from what you ' +
  'have already read: the chain in order with file and function names, what each does, and any ' +
  'string the task asked for quoted verbatim. Then, under "Not covered:", list every file or ' +
  'question from the task you did not get to. Do not apologise and do not ask to continue.)';

// The directive above only reaches a subagent that runs to its cap; one that finishes early writes
// its report under the agent prompt's "Be concise" alone, and a thin report is what sent the #340
// parent back to re-read what its subagent had covered. So the report's shape rides the subagent's
// system prompt from round 0 — stable for the whole run, so no cache churn. File and function names,
// not line numbers: pinning lines is what drove a subagent to read one file in 14 slices (#341).
export const SUBAGENT_REPORT_FRAME = [
  'You are a subagent. Your final message is the report the parent agent acts on, and the only part',
  'of your work it sees. Keep messages between tool calls short, but make the report complete: the',
  'chain in order with file and function names, what each does, and any string the task asked for',
  'quoted verbatim. Name files and functions, not line numbers.',
].join('\n');

// Subagent DECISIONS per parent turn — rounds that dispatched at least one subagent. The coverage
// note invites a re-spawn for what a subagent left unread, so the loop needs a floor under it: a
// model that re-spawns on every return would burn N × the subagent cap in rounds and evict the
// parent's KV prefix each time. 4 covers a task, its remainder, and a retry with slack.
//
// Counted per round, not per call (#354): a parent that decomposes a task into several stage-wise
// subagents in ONE round has made one decision, and a later call being refused by a cap sized
// for serial re-spawns left a stage untraced. Width within a round is bounded separately below.
export const MAX_SUBAGENTS_PER_TURN = 4;
// Parallel subagent calls honoured within one round. On a single-slot server they run one after
// another at up to a full subagent budget each, so width is wall-clock: 8 stages is still a
// decomposition; with the turn cap above, the ceiling is 32 subagent calls per turn.
export const MAX_SUBAGENTS_PER_ROUND = 8;
export type SubagentBudget = { rounds: number; inRound: number };

// Both caps are env-overridable (#1403, REIKA_SUBAGENT_MAX_PER_ROUND / REIKA_SUBAGENT_MAX_ROUNDS);
// the constants above are the defaults and the fallback for a hand-built Config.
export function subagentCaps(config: Config): { perRound: number; rounds: number } {
  return {
    perRound: config.subagentMaxPerRound ?? MAX_SUBAGENTS_PER_ROUND,
    rounds: config.subagentMaxRounds ?? MAX_SUBAGENTS_PER_TURN,
  };
}

// A subagent call is exclusive in its round (#346). Returned in place of a sibling inspection call
// (read/grep/glob/list, or an inspection-shaped bash) issued alongside `subagent`. The first
// bounded-return run had the parent "call subagent (mandatory first call) and read a few core
// files in parallel": four fresh payloads shared the window on the next round and all four were
// truncated — INCLUDING the 6400-char report — after which the parent re-read files the report had
// already covered because its own capped copies looked incomplete. Holding the siblings is what
// guarantees the report arrives as the only fresh payload in its round, with the full cap. No
// content, so it can't re-fuel anything (cf. WITHDRAWAL_DIRECTIVE); it states the rule and the way
// out.
export const SUBAGENT_HOLD_NOTE =
  '(reika: held — the subagent you dispatched this round covers exploration, and its report ' +
  'arrives with this round. Use the report; hand it anything the report leaves open rather than ' +
  'reading it here.)';

// A report at or under the serializer's floor (SMALL_PAYLOAD_FLOOR_CHARS) is always delivered whole.
const REPORT_SPILL_MIN_CHARS = 2048;

// The whole report, saved so the parent can page what a later cut hides (#1149). Both cuts happen at
// serialization (the window cap hides the middle, aging keeps the head), so the tool cannot know
// which part will go and saves all of it. `toolNames` are the parent's: with no `read`, a path is a
// dead end (#377). Null keeps the ordinary result.
export async function saveReport(payload: string, toolNames: string[]): Promise<string | null> {
  if (payload.length <= REPORT_SPILL_MIN_CHARS || !toolNames.includes('read')) return null;
  return (await spillResult('subagent', payload))?.path ?? null;
}

// The path rides the summary because the summary survives both cuts and the compaction recap, and
// comes before the changed files so the recap's length limit cannot drop it. `reportHead`
// (provider/toolcall.ts) reads it back from this shape.
export function reportSummary(chars: number, model?: string, savedTo?: string | null): string {
  const who = model ? `Subagent (${model})` : 'Subagent';
  return `${who} completed (${chars} chars${savedTo ? `; full report saved to ${savedTo}` : ''})`;
}

// Path-like tokens in free text: at least one directory separator and an extension, bare or in
// backticks, allowed to end a sentence. The parent writes the task as prose ("In src/tools/bash.ts
// (and any helpers…)"), so the plan grounder's backtick-only extraction would see none of it. The
// directory component is required on purpose: a bare `types.ts` is plausible in a task, but
// without it "e.g." and "config.autoApprove"-style tokens need an extension allowlist to exclude.
const PATH_TOKEN =
  /(?:^|[\s(`'",:;])((?:\.\.?\/)?(?:[\w.-]+\/)+[\w.-]+\.\w{1,6})(?=[\s)`'",:;.]|$)/g;

function normalize(p: string): string {
  return p.replace(/^\.\//, '').replace(/^\/+/, '');
}

// Files the task names, in order of first mention, deduped.
export function extractTaskPaths(task: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of task.matchAll(PATH_TOKEN)) {
    const p = normalize(m[1]);
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

// Files the subagent actually opened with `read` — any range counts. grep/glob hits don't: a match
// list is not the file, and the spiral this exists to report on was a model grepping a symbol into
// 37 matches and never following them.
export function readPathsIn(history: Message[]): Set<string> {
  const out = new Set<string>();
  for (const m of history) {
    if (m.role !== 'assistant' || !m.toolCalls) continue;
    for (const c of m.toolCalls) {
      if (c.name !== 'read') continue;
      const p = c.args.path;
      if (typeof p === 'string' && p.trim()) out.add(normalize(p.trim()));
    }
  }
  return out;
}

// A task path counts as read if a read path equals it or ends with it (the task says
// `tools/bash.ts`, the model reads `src/tools/bash.ts`), or the reverse.
function wasRead(taskPath: string, reads: Set<string>): boolean {
  for (const r of reads) {
    if (r === taskPath || r.endsWith('/' + taskPath) || taskPath.endsWith('/' + r)) return true;
  }
  return false;
}

// Appended to the subagent's digest when the task named files the subagent never opened. Empty
// when the task named nothing path-like (nothing to check against) or everything was read. It is
// an observation, not a directive: the parent's routing rule already says what to do with a
// multi-file remainder, and the observed failure (#273 arm 2) was the parent planning to "verify
// myself" — reading the remainder into the context the subagent was meant to protect.
export function buildCoverageNote(task: string, history: Message[]): string {
  const named = extractTaskPaths(task);
  if (named.length === 0) return '';
  const reads = readPathsIn(history);
  const unread = named.filter(p => !wasRead(p, reads));
  if (unread.length === 0) return '';
  const read = named.filter(p => wasRead(p, reads));
  return (
    `(reika: the task named ${named.length} file${named.length === 1 ? '' : 's'}; the subagent ` +
    (read.length > 0 ? `read ${read.join(', ')} and ` : '') +
    `did not read ${unread.join(', ')}. If the report leaves those open, hand them to subagent ` +
    'again rather than reading them here.)'
  );
}

// Changed-file hand-back (#1137). A subagent that edits leaves the parent with its report and not
// the bytes, so the parent's next edit to one of those files is made from memory of a summary: the
// read-first gate bounces it or its `old_string` misses. The list comes from the harness's own tree
// diff (tools/_treediff.ts, a snapshot taken around the run), never from the report, so a file the
// report leaves out still shows. Outside a repo, or when the snapshot is refused, it falls back to
// what the subagent's own edit/write/bash results recorded, without counts.
export type SubagentChange = ChangedFile & { label?: string };
export type SubagentChanges = { files: SubagentChange[]; more: number };

// Paths in first-touched order, deduped. Summing per-call counts would misstate the net change
// (an edit and its revert read as +4 -4), so the fallback gives no label; the sums only tell a
// deletion-only change apart when it checks a plan step off.
export function changesFromHistory(history: Message[]): SubagentChanges | null {
  const byPath = new Map<string, SubagentChange>();
  let more = 0;
  const add = ({ path, added, removed }: ChangedFile) => {
    const before = byPath.get(path);
    byPath.set(path, {
      path,
      added: (before?.added ?? 0) + added,
      removed: (before?.removed ?? 0) + removed,
    });
  };
  for (const m of history) {
    if (m.role !== 'tool') continue;
    if (m.diff?.path) add(m.diff);
    for (const f of m.changes?.files ?? []) add(f);
    more += m.changes?.more ?? 0;
  }
  return byPath.size > 0 ? { files: [...byPath.values()], more } : null;
}

function changedCount(c: SubagentChanges): string {
  const n = c.files.length + c.more;
  return `${n} file${n === 1 ? '' : 's'}`;
}

// Rides the tool summary, which is what survives payload aging: the parent may come back to these
// files after the report has aged out, the same reason fetch_url keeps its locator there.
export function changedFilesSummary(c: SubagentChanges): string {
  const more = c.more > 0 ? ` and ${c.more} more` : '';
  return `; changed ${changedCount(c)}: ${c.files.map(f => f.path).join(', ')}${more}`;
}

// The payload's footer: the same list with counts, and the fact the parent acts on.
export function buildChangedFilesNote(c: SubagentChanges): string {
  const list = c.files.map(f => (f.label ? `${f.path} ${f.label}` : f.path)).join(', ');
  const more = c.more > 0 ? `, and ${c.more} more` : '';
  return (
    `(reika: the subagent changed ${changedCount(c)}: ${list}${more}. You have its report, not ` +
    'their current contents: read a file before you edit it.)'
  );
}
