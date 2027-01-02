// Imported by the browser client too (src/web/client), so its runtime imports must stay Node-free.
import type { McpServerConfig } from '../mcp/config.js';
import { MCP_TOOL_PREFIX } from '../mcp/toolprefix.js';
import type { PromptProgress, ToolCallProgress } from '../types.js';

// Args whose values are already shown in full elsewhere (the diff view) and only bloat the header,
// so an edit reads "Edit(path=…)". Path stays; it's the one bit the diff header doesn't make
// obvious at a glance. The web bridge drops them before they reach a tab.
export const HIDDEN_TOOL_ARGS: Record<string, ReadonlySet<string>> = {
  edit: new Set(['old_string', 'new_string']),
  write: new Set(['content']),
};

// Single source of truth for duration formatting so the status bar, "Worked for" scrollback
// lines, transcript exports, and /summary all render times identically (issue #74). Fields are
// zero-padded because the status bar ticks every second and must not jitter in width.
export function formatElapsed(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (h > 0) return `${h}h ${pad(m)}m ${pad(s)}s`;
  if (m > 0) return `${m}m ${pad(s)}s`;
  return `${s}s`;
}

// Convenience for call sites holding milliseconds.
export function formatDurationMs(ms: number): string {
  return formatElapsed(Math.round(ms / 1000));
}

// The turn's closing line: an interrupted turn says so there, in place of the `(aborted)` marker
// the model reads at the end of its content.
export function turnEndLabel(durationMs: number, interrupted: boolean | undefined): string {
  return interrupted
    ? `Interrupted after ${formatDurationMs(durationMs)}`
    : `Worked for ${formatDurationMs(durationMs)}`;
}

const ABORTED_MARKER_RE = /(?:\n\n)?\(aborted\)$/;

// An interrupted message's prose without the model-facing marker (agent/loop.ts commitAborted).
export function displayProse(content: string, interrupted: boolean | undefined): string {
  return interrupted ? content.replace(ABORTED_MARKER_RE, '') : content;
}

// Below both, the label would flash past on an ordinary append round.
const PREFILL_LABEL_MIN_TOKENS = 2048;
const PREFILL_LABEL_MIN_MS = 2000;

// `Processing context 41% · ~30s left` while a local engine prefills (#912), or undefined when the wait
// is too short to name. Over the uncached work, because `processed/total` opens at 98% on a round
// that reuses the cache. The estimate is this request's own rate, and appears once a batch is done.
export function prefillLabel(progress: PromptProgress | undefined): string | undefined {
  if (!progress) return undefined;
  const work = progress.total - progress.cached;
  const done = Math.min(Math.max(progress.processed - progress.cached, 0), work);
  if (work <= 0) return undefined;
  const remainingMs =
    done > 0 && progress.elapsedMs > 0 ? (work - done) * (progress.elapsedMs / done) : undefined;
  const projectedMs = remainingMs === undefined ? 0 : progress.elapsedMs + remainingMs;
  if (work < PREFILL_LABEL_MIN_TOKENS && projectedMs < PREFILL_LABEL_MIN_MS) return undefined;
  const percent = Math.floor((done / work) * 100);
  const estimate =
    remainingMs !== undefined && remainingMs >= PREFILL_LABEL_MIN_MS
      ? ` · ~${formatDurationMs(remainingMs)} left`
      : '';
  return `Processing context ${percent}%${estimate}`;
}

// `Writing tool call (bash) · 4.2k chars`, for the busy line while a long call is generated.
export function callProgressLabel(progress: ToolCallProgress | null): string | undefined {
  if (!progress) return undefined;
  const unit = progress.chars === 1 ? 'char' : 'chars';
  return `Writing tool call (${progress.name}) · ${kFormat(progress.chars)} ${unit}`;
}

// Compact token counts: `999`, `1.2k`, `126k`, `1.3M`, `2.5B`. Lives here rather than in the
// status bar because the saved transcript's header quotes the same numbers (issue #199), and the
// two must not drift.
export function kFormat(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return (n / 1000).toFixed(1) + 'k';
  if (n < 1_000_000) return Math.round(n / 1000) + 'k';
  if (n < 10_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n < 1_000_000_000) return Math.round(n / 1_000_000) + 'M';
  if (n < 10_000_000_000) return (n / 1_000_000_000).toFixed(1) + 'B';
  return Math.round(n / 1_000_000_000) + 'B';
}

// `21 tok/s`, `8.4 tok/s`, `1.2k tok/s` — the decode throughput of the last measurable round, as
// the status bar shows it (#204). One decimal below 10, where the difference between 3.1 and 3.4 is
// what the reader is looking at, and whole numbers above it, where it isn't; four digits and up are
// compacted like token counts. Empty when no round has been measurable yet.
export function formatTokensPerSecond(rate?: number): string {
  if (rate == null || !Number.isFinite(rate) || rate <= 0) return '';
  // Rounded before the branch: 999.6 would otherwise print `1000 tok/s`, a width the chip never
  // shows for any other rate, one tick before `1.0k tok/s`.
  const whole = Math.round(rate);
  if (whole >= 1000) return `${kFormat(whole)} tok/s`;
  return `${rate < 10 ? Number(rate.toFixed(1)) : whole} tok/s`;
}

// Fraction of a context ceiling currently used, or null when either operand is unknown. The
// ceiling callers pass is the USABLE window (compactThreshold: window minus the generation reserve,
// under the safety factor) when they know it, not the raw window: history is shed at the usable
// ceiling, so a raw-window fraction tops out well short of 100% and reads as headroom that history
// will never get. At a 24k window with a 6144 reserve the shed trigger sits at 67% of the raw
// window, which is also why an `>= 0.8` warning color keyed to the raw fraction never fired.
export function contextFill(contextTokens?: number | null, ceiling?: number): number | null {
  if (!contextTokens || !ceiling) return null;
  return contextTokens / ceiling;
}

// `3 sheds · 1 fold` — the transcript header's `# shrink:` line. Empty when nothing has shrunk:
// on a large window they never fire, and a zero would be a standing question.
export function formatShrink(sheds: number, folds: number): string {
  const parts: string[] = [];
  if (sheds > 0) parts.push(`${sheds} shed${sheds === 1 ? '' : 's'}`);
  if (folds > 0) parts.push(`${folds} fold${folds === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

// Names printed before the `+N more` tail; the line answers "what is it waiting for", not "what is
// configured" — `/mcp` is the inventory.
const STARTING_MCP_NAMES = 3;

// The one thing the pre-session frame says (#265). Bootstrap is otherwise silent and fast — its
// other legs are local and land in ~100ms — but an MCP server is a spawned subprocess whose
// handshake can take CONNECT_TIMEOUT_MS, and it is the only leg whose names are known before it
// finishes: `loadConfig` parses the server list synchronously, so the frame can say what it is
// waiting on rather than spinning. Undefined when no server is configured, which is the common
// launch — there the frame stays blank until the session lands, rather than printing a placeholder.
// `Starting MCP: mini, files…` / `Starting MCP: a, b, c +2 more…`.
export function mcpStartupLine(servers: readonly McpServerConfig[]): string | undefined {
  if (servers.length === 0) return undefined;
  const names = servers.slice(0, STARTING_MCP_NAMES).map(s => s.name);
  const rest = servers.length - names.length;
  return `Starting MCP: ${names.join(', ')}${rest > 0 ? ` +${rest} more` : ''}…`;
}

// Display name for a tool in the scrollback chip. Tool names are model-facing and picked for the
// model's benefit — `ask_user` names who is being asked, which a bare `ask` doesn't — but the chip
// is user-facing, where the one-word shape every other tool has reads better than a raw
// snake_case identifier. Only names needing an override are listed; everything else capitalizes.
// Both the rendered label and the hanging-wrap width math go through this, so they cannot drift.
const TOOL_LABELS: Record<string, string> = {
  ask_user: 'Ask',
  fetch_url: 'Fetch',
  background_task: 'Background',
  // The family's second call (#1520): its args are only the id, so the label has to say what the
  // id belongs to — `Stop (id: 1)` on its own names nothing.
  stop_background_task: 'Stop Background',
};

export function toolLabel(name: string): string {
  const override = TOOL_LABELS[name];
  if (override) return override;
  if (name.startsWith(MCP_TOOL_PREFIX)) return `Mcp ${mcpNameTail(name)}`;
  return name.length > 0 ? name[0].toUpperCase() + name.slice(1) : name;
}

// The palette slot a call's glyph is drawn in. Every call is `tool` grey but `background_task`,
// whose result does not land under its row: it arrives later as an `info` receipt, so the glyph
// takes that receipt's color and the two read as a pair. Its stop takes it as the same family. The label stays grey, as on every call.
export function callGlyphSlot(name: string): 'tool' | 'info' {
  return name === 'background_task' || name === 'stop_background_task' ? 'info' : 'tool';
}

// `fs__read_file` → `fs:read_file`. The first `__` after the prefix is the one the namespace
// inserted; a later one belongs to the server's own tool name and is left alone.
function mcpNameTail(name: string): string {
  const rest = name.slice(MCP_TOOL_PREFIX.length);
  const sep = rest.indexOf('__');
  return sep === -1 ? rest : `${rest.slice(0, sep)}:${rest.slice(sep + 2)}`;
}

// The in-flight verb for a call the loop has just dispatched (#509), for the live `↳ Running…` row
// `Scrollback` draws in the result's place. Each one parallel the past-tense verb its committed
// summary actually uses — `Ran:`, `Edited`, `Wrote`, `Read`, `Listed`, `Fetched`, `Asked`, and the
// `Found N matches` / `Found N file(s) matching` pair — so the pending row is the result row's own
// slot with the result not in it yet: one word swaps for the other and nothing on the line moves.
// The file-search pair reads `Matching…` rather than sharing web `search`'s `Searching…`: each verb
// names its own committed noun (matches / files matching, against results), and one word for both
// would read a local regex scan as an outbound query — the more expensive of the two to mistake.
const TOOL_VERBS: Record<string, string> = {
  read: 'Reading',
  list: 'Listing',
  grep: 'Matching',
  glob: 'Matching',
  edit: 'Editing',
  write: 'Writing',
  bash: 'Running',
  fetch_url: 'Fetching',
  search: 'Searching',
  ask_user: 'Asking',
  subagent: 'Delegating',
  background_task: 'Starting',
  stop_background_task: 'Stopping',
};

// Anything unlisted still gets an honest row rather than none: the label is ephemeral and carries
// no claim beyond "this call is in flight". MCP tools are unlisted by name on purpose — the set is
// whatever the user configured — but the prefix is enough to name the verb (#265).
export function toolVerb(name: string): string {
  if (name.startsWith(MCP_TOOL_PREFIX)) return 'Calling';
  return TOOL_VERBS[name] ?? 'Working';
}

// The elapsed chip for a call (#585), on both rows it appears on: the in-flight `↳ Running…` row
// #509 draws while it runs, and the `↳ Ran: …` row it commits as. One rule for the two, because the
// chip has to be the same in both for the swap at commit to be a text-only change of verb.
//
// Held back until the call has been running `TIMER_AFTER_S`: under that the question the chip
// answers ("is this stuck?") has not been asked yet, and a number counting up over every `ls` is a
// flicker rather than a signal. An empty return is what keeps every short call's row — live and
// committed — byte-identical to what it was before it existed.
//
// `bash` and `read`. Bash is the call that can legitimately run for minutes — #408 sized its bounds
// for a real build or test suite — and the one whose silence says nothing. `read` is here for the
// one shape of it that stalls the same way: an image handed to the vision model (#1235) is a local
// model describing a full-screen capture, which can take a minute, and the row's own `Reading…` is
// then the only thing on screen saying anything at all — it read as a hang. An ordinary read
// finishes under `TIMER_AFTER_S`, so its row is byte-identical to what it was before the chip.
// Everything else earns nothing: a `subagent` streams its rounds into the same region (#342),
// `fetch_url`/`search` narrate what they are doing, and the rest finish inside a second. A set
// rather than a name check so widening the scope stays a one-line change.
const TIMED_TOOLS = new Set(['bash', 'read']);
export const TIMER_AFTER_S = 5;

// ` · 12s`, or '' for a call that is not one of the above, has no duration yet, or is still under
// the threshold. The separator leads so the text reads as `${verb}…${timer}`.
export function toolTimer(name: string, ms: number | undefined): string {
  if (ms === undefined || ms < TIMER_AFTER_S * 1000 || !TIMED_TOOLS.has(name)) return '';
  return ` · ${formatDurationMs(ms)}`;
}

// `(+3 -1)`, `(new, +12)`, `(deleted, -40)`, `(binary)` — the stat tag after a file a bash command
// changed, in the scrollback and the saved transcript. Reads like the edit tool's `(+a -r)` so a
// shell edit and a tool edit scan the same, with the kind named only when the counts don't say it.
export function changeLabel(f: {
  kind: 'modified' | 'created' | 'deleted' | 'binary' | 'rewritten';
  added: number;
  removed: number;
}): string {
  switch (f.kind) {
    case 'binary':
      return '(binary)';
    case 'created':
      return `(new, +${f.added})`;
    case 'deleted':
      return f.removed > 0 ? `(deleted, -${f.removed})` : '(deleted)';
    case 'rewritten':
      return `(rewritten, ${f.removed} → ${f.added} lines)`;
    default:
      return `(+${f.added} -${f.removed})`;
  }
}

export type StatRun = { text: string; side?: 'added' | 'removed' };

// The stat at the end of a text — an edit's `(+3 -1)`, a write's `(+12)`, `changeLabel`'s
// `(new, +12)` / `(deleted, -40)` — so a front end can draw its counts in the diff's own colors.
// Whitespace inside the parentheses may be a wrap break: the TUI splits after wrapping.
const TRAILING_STAT = /\((?:(?:new|deleted),\s+)?(?:\+\d+)?(?:\s*-\d+)?\)$/;

export function diffStatRuns(text: string): StatRun[] {
  const m = TRAILING_STAT.exec(text);
  if (!m || !/[+-]\d/.test(m[0])) return [{ text }];
  const runs: StatRun[] = [{ text: text.slice(0, m.index) }];
  for (const piece of m[0].split(/([+-]\d+)/)) {
    if (!piece) continue;
    // A zero count names no change, so it stays in the surrounding color.
    const counted = /^[+-]\d+$/.test(piece) && Number(piece.slice(1)) > 0;
    runs.push(
      counted ? { text: piece, side: piece[0] === '+' ? 'added' : 'removed' } : { text: piece },
    );
  }
  return runs.filter(r => r.text);
}

export type OutcomeRun = { text: string; tone?: 'info' | 'warn' | 'error' };

// The tool labels a call that never completed opens with (`Edit failed:`, `Bash timeout:`). A
// decline or an abort is the user's own choice, so those stay in the row's color.
const FAILED_LABEL =
  /^(?:[A-Z][a-z]+(?: task)? (?:failed|timeout)(?=:)|Tool error(?=:)|mcp \S+ failed(?=:| —|$))/;
// Anchored to the end, so an `(exit 1, …)` quoted inside the command is not read as the status.
// Whitespace may be a wrap break, as in TRAILING_STAT.
const TRAILING_STATUS = /\((exit\s+\d+|killed\s+by\s+\w+),\s+[\d,.]+\S*\s+bytes\s+output\)$/;

// A call reika's own rules turned away (`Write refused:`, `Bash refused (read-only mode):`). Yellow,
// not red: nothing broke, but the call did not happen.
const REFUSED_LABEL = /^[A-Z][a-z]+ refused(?=:| \()/;
// A `bash` call the harness moved to the background (agent/backgroundtasks.ts): its result comes
// later as an `info` receipt, and nothing on its grey call row says so (callGlyphSlot).
const MOVED_LABEL = /^Moved to background(?=:)/;
// A `background_task` launch (tools/background.ts): same family as MOVED_LABEL, and the receipt it
// pairs with is `info` too. The id rides in the label so the tint never breaks mid-phrase.
const STARTED_LABEL = /^Started background task \d+(?=:)/;
const STOPPED_LABEL = /^Stopped background task \d+(?=:)/;
const OUTCOME_LABELS = [
  [FAILED_LABEL, 'error'],
  [REFUSED_LABEL, 'warn'],
  [MOVED_LABEL, 'info'],
  [STARTED_LABEL, 'info'],
  [STOPPED_LABEL, 'info'],
] as const;

// The words of a result summary that say the call went wrong, or has not finished. A non-zero exit is a warning, not an
// error: grep with no match and diff with differences exit 1 as ordinary answers (#200).
export function outcomeRuns(text: string): OutcomeRun[] {
  for (const [re, tone] of OUTCOME_LABELS) {
    const label = re.exec(text)?.[0];
    if (!label) continue;
    const rest = text.slice(label.length);
    return [{ text: label, tone }, ...(rest ? [{ text: rest }] : [])];
  }
  const status = TRAILING_STATUS.exec(text);
  if (!status) return [{ text }];
  const from = status.index + 1;
  const to = from + status[1]!.length;
  return [
    { text: text.slice(0, from) },
    { text: text.slice(from, to), tone: status[1]!.startsWith('exit') ? 'warn' : 'error' },
    { text: text.slice(to) },
  ];
}

// The end of a finished background task's receipt (backgroundReceipt, agent/backgroundtasks.ts).
// Keyed on its opening too, so no other notice picks up a color. `exit 0` stays plain, as a bash
// row never prints one.
const BACKGROUND_STATUS =
  /^(Background\s+task\s+\d+\s+finished:[\s\S]*\()(exit\s+[1-9]\d*|killed),\s+\d[\d.hms\s]*(?:;\s+changed\s[\s\S]*)?\)$/;

// A notice's text past its lead, with a background task's failed status in the color a bash row
// gives it.
export function noticeRuns(text: string, leadLength = 0): OutcomeRun[] {
  const m = BACKGROUND_STATUS.exec(text);
  if (!m) return [{ text: text.slice(leadLength) }];
  const from = m[1]!.length;
  const to = from + m[2]!.length;
  return [
    { text: text.slice(leadLength, from) },
    { text: text.slice(from, to), tone: m[2] === 'killed' ? 'error' : 'warn' },
    { text: text.slice(to) },
  ];
}

// `100% context (16k/16k)` against the usable ceiling when it is known — the number that says how
// close the next shed is. `35% context (45k/128k)` when only the window is known, `45k context` when
// only the size is, empty string when there's nothing to show yet.
export function formatContext(
  contextTokens?: number | null,
  contextWindow?: number,
  contextUsable?: number,
): string {
  if (contextTokens == null || contextTokens <= 0) return '';
  if (!contextWindow) return `${kFormat(contextTokens)} context`;
  const ceiling = contextUsable ?? contextWindow;
  const pct = Math.round(contextFill(contextTokens, ceiling)! * 100);
  return `${pct}% context (${kFormat(contextTokens)}/${kFormat(ceiling)})`;
}

// `89% cached` — the share of the last prompt the provider served from cache (#360). Empty when
// unavailable. No token count: the context chip beside it already gives the prompt's size. A hit
// too small to round to 1% reads `<1% cached`, so it is not mistaken for a cold call.
export function formatCache(cachedTokens?: number, contextTokens?: number | null): string {
  if (cachedTokens == null || !contextTokens) return '';
  const pct = Math.round((cachedTokens / contextTokens) * 100);
  return pct === 0 && cachedTokens > 0 ? '<1% cached' : `${pct}% cached`;
}

// The busy label while a request waits out a rate limit (#1312), in both front ends. `msLeft` is
// what is left of the wait, reported once a second by the transport, so the label counts down: the
// wait can run a minute or more, and a fixed "retrying in 60s" would be wrong for most of it.
export function rateLimitLabel(msLeft: number): string {
  return `Rate limited, retrying in ${Math.ceil(msLeft / 1000)}s`;
}

// Past every pause a real API makes mid-reply. The saved sessions measured for #1355 run to a 248ms
// p99 gap and a longest of about 2.1s across 66 sessions, so the wording changes well clear of any
// of them. Past it Reika still cannot tell a slow API from a dead socket, so the label changes and
// nothing else: no abort, no retry.
export const STREAM_STALL_LOST_MS = 15_000;

// The busy label while a hosted reply is quiet part-way (#1355, #1410), in both front ends. The
// wording turns on `noDataMs`, not `quietMs`: a router sending keep-alives while the model works is
// a wait, and calling it a lost connection would have the user cancel a good reply. `offline` is the
// machine's own route state (`tools/_net.ts` `isOffline`).
export function streamStallLabel(
  quietMs: number,
  noDataMs: number,
  offline = false,
): string | undefined {
  if (quietMs <= 0) return undefined;
  if (noDataMs < STREAM_STALL_LOST_MS) return `Waiting ${formatDurationMs(quietMs)} for the API`;
  // The reason first: a narrow pane cuts the label at its end.
  return `${offline ? 'Offline' : 'Connection may be lost'} — no data for ${formatDurationMs(noDataMs)}`;
}

// The busy label while a turn is held for its background tasks (#1174), in both front ends.
// It names the way out (#1520): the hold waits out bash's own ceiling, so a chatty hang — a watcher
// or a dev server with a heartbeat, which never goes idle — can keep the user here for half an hour
// with ctrl-c, and with it the whole turn, as the only thing to press. `/bg` stops the task and
// leaves the turn running, and this label is where a user learns that while it matters.
export function backgroundWaitLabel(tasks: number): string {
  const what = tasks === 1 ? 'a background task' : `${tasks} background tasks`;
  return `Waiting for ${what} — /bg stops ${tasks === 1 ? 'it' : 'them'}`;
}

// The standing chip while the turn still has background tasks running (#1174), in both front ends.
export function backgroundRunningLabel(running: number): string {
  return running === 1 ? '1 background task' : `${running} background tasks`;
}

// Whether that chip draws: it stands down while the turn is held for those very tasks, since the
// busy label is already naming the wait — one fact, said once. Zero, so callers draw it on `> 0`
// like every other count chip.
export function backgroundChipCount(running: number, wait: number): number {
  return wait > 0 ? 0 : running;
}

// Tools whose live output is drawn under their own ↳ row. Not `search`: its bot-check line commits
// as an ordinary notice at the left edge, and would jump there.
const OUTPUT_UNDER_ROW = new Set(['bash', 'read', 'fetch_url']);

export function outputUnderRow(toolName: string): boolean {
  return OUTPUT_UNDER_ROW.has(toolName);
}
