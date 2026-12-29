import { mkdir, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { Message, Mode, ToolCall, Usage } from '../types.js';
import { compactThreshold } from '../agent/compaction.js';
import { scrubDisplay } from '../ui/scrub.js';
import {
  changeLabel,
  contextFill,
  formatDurationMs,
  formatShrink,
  kFormat,
} from '../display/format.js';
import { foldedAssistantFields } from '../display/reasoningfold.js';
import { visionHead } from '../display/visionhead.js';

// Bump when the on-disk shape changes incompatibly. The meta record carries this so a future
// persistent-sessions loader (which will append message records the same way) can migrate old
// files instead of choking on them. Start at 1; never reuse a number.
export const TRANSCRIPT_VERSION = 1;

// The status line's numbers at the moment of the save (issue #199): what the session sent and
// received, how full the context window was, how much of the last prompt the provider served from
// cache, and how many model turns it took. Recorded so a saved transcript answers "how big did
// this get?" on its own, instead of needing the status line pasted alongside it.
//
// Optional as a whole, and optional field-by-field within: a transcript saved before the first
// call has counts of zero and no context size, and a provider that never reports cache hits leaves
// the cache fields undefined rather than reporting a false 0%.
// A shrink event as the loop reported it (agent/loop.ts ShrinkEvent), plus the turn. Declared
// here rather than imported so the transcript format doesn't depend on the loop's types.
export type TranscriptShrinkEvent =
  | {
      kind: 'age';
      turn: number;
      round: number;
      marked: number;
      bulk: number;
      crumbs: number;
      kept: number;
      short: number;
    }
  | { kind: 'fold'; turn: number; round: number; removed: number; recapChars: number };

export type TranscriptUsage = {
  // Model turns — the status line's `turn N`, counted the same way (assistant messages).
  turns: number;
  // Session totals across every call, the status line's `↑`/`↓` pair.
  promptTokens: number;
  completionTokens: number;
  // Session total of prompt tokens served from the provider's cache.
  cachedTokens?: number;
  // The totals above include rounds cut short, counted from our own estimate (#906).
  tokensEstimated?: boolean;
  // Current context size: the last call's prompt tokens, or the pre-send estimate when no call has
  // landed yet. `contextEstimated` says which, because the difference matters when the file is
  // being read as debugging evidence.
  contextTokens?: number | null;
  contextEstimated?: boolean;
  contextWindow?: number;
  // The shed ceiling the status line measured its percent against (absent in older files, where
  // the percent was of the raw window).
  contextUsable?: number;
  // Session-cumulative shrink counts (the status line's `shed N · fold N` chips) and the events
  // behind them, stamped with the turn they landed in. The events are the timeline that the
  // `aged` flags on the saved messages cannot give — those say WHAT was shed by the end, not when
  // or in how many steps — and were otherwise only in the debug log. Absent when nothing shrank.
  sheds?: number;
  folds?: number;
  shrinkEvents?: TranscriptShrinkEvent[];
  // The last call's cached prompt tokens — the numerator behind the status line's `N% cached`.
  lastCachedTokens?: number;
};

export type TranscriptMeta = {
  version: number;
  // ISO-8601. Stamped by the caller (Date.now() is unavailable here in some contexts and keeps
  // this module pure/testable), not derived internally.
  savedAt: string;
  model: string;
  baseURL: string;
  cwd: string;
  // The repo the session ran in (#1426): the shared git dir every worktree of it has, and the
  // folder's path inside its checkout ('' at the root, `packages/a` below). Absent outside a git
  // repo, and from transcripts written before #1426; a listing falls back to `cwd` when the folder
  // still exists, and leaves the session out when it does not.
  repo?: string;
  rel?: string;
  messageCount: number;
  // Mode the session was in when it was saved. The per-turn history is derived, not passed:
  // `modes` below is computed from the messages themselves so the two can never disagree.
  mode: Mode;
  // Token/context/cache/turn accounting at save time. Absent from transcripts written before #199
  // and from callers that don't track usage.
  usage?: TranscriptUsage;
  // Set when the save happened while a turn was in flight (#226). Such a transcript ends at the
  // last completed round rather than at a reply, and whoever reads it — typically another agent
  // asked to diagnose the run — should know that is the snapshot, not a truncation.
  midTurn?: true;
  // Real turns in the chat side, absent when there are none: the field a listing reads to tell a
  // chat apart (#875). Auto-save counts the chat segment; a chat-mode /save counts its scrollback
  // (#882).
  chatTurns?: number;
  // Real turns in the basic side, on the same terms (#1474).
  basicTurns?: number;
};

// What a front end tracks between saves to fill the usage block: the status line's own operands.
// The TUI and headless both keep these and both build the header here (#871), so a headless run
// saved for debugging carries the same record a TUI session would.
export type TranscriptStatus = {
  totals: Usage;
  // The last call's usage — null once a shed or fold has made it stale, as the gauge treats it.
  lastUsage: Usage | null;
  estimatedContext: number | null;
  shrink: { sheds: number; folds: number };
  shrinkEvents: TranscriptShrinkEvent[];
  contextWindow?: number;
  // The learned generation reserve (#551), the number the next round compacts at.
  minGenTokens?: number;
};

export function buildTranscriptMeta(opts: {
  msgs: Message[];
  model: string;
  baseURL: string;
  cwd: string;
  // Where the folder sits in its repo (#1426), when it is in one.
  repo?: string;
  rel?: string;
  mode: Mode;
  status: TranscriptStatus;
  midTurn: boolean;
}): TranscriptMeta {
  const { msgs, status } = opts;
  const { totals, lastUsage: last, shrink, contextWindow: window } = status;
  const usable = window ? Math.round(compactThreshold(window, status.minGenTokens)) : undefined;
  // Computed exactly as the status bar computes it — same turn count, same last-call-else-estimate
  // context — so the header and a screenshot of the footer can never disagree (#199).
  const usage: TranscriptUsage = {
    turns: msgs.filter(m => m.role === 'assistant').length,
    promptTokens: totals.promptTokens,
    completionTokens: totals.completionTokens,
    ...(totals.cachedTokens != null ? { cachedTokens: totals.cachedTokens } : {}),
    ...(totals.estimated ? { tokensEstimated: true } : {}),
    contextTokens: last?.promptTokens ?? status.estimatedContext,
    // No call has landed yet, so the context size above is the pre-send estimate.
    ...(last?.promptTokens == null ? { contextEstimated: true } : {}),
    ...(window ? { contextWindow: window } : {}),
    ...(usable ? { contextUsable: usable } : {}),
    ...(last?.cachedTokens != null ? { lastCachedTokens: last.cachedTokens } : {}),
    ...(shrink.sheds > 0 || shrink.folds > 0
      ? { ...shrink, shrinkEvents: status.shrinkEvents }
      : {}),
  };
  return {
    version: TRANSCRIPT_VERSION,
    // Stamped here: the serializers below are pure and take no clock.
    savedAt: new Date().toISOString(),
    model: opts.model,
    baseURL: opts.baseURL,
    cwd: opts.cwd,
    ...(opts.repo !== undefined ? { repo: opts.repo, rel: opts.rel ?? '' } : {}),
    messageCount: msgs.length,
    mode: opts.mode,
    usage,
    ...(opts.midTurn ? { midTurn: true as const } : {}),
  };
}

// One unbroken run of turns in the same mode. `from`/`to` are inclusive 1-based turn numbers over
// the transcript's model turns and shell commands (the things that count as a turn), so a reader
// can say "turns 4–6 were plan turns" without walking the messages.
export type ModeRun = { mode: Mode; from: number; to: number };

// One unbroken run of turns on the same model, in that same turn numbering — so a reader can say
// "turns 1–6 were qwen3.8-27b, turns 7–9 were kimi-k3" from the header, and pair it with the mode
// runs above. A turn nothing is known about (a shell command, a turn saved before prompts carried a
// model) is left out rather than attributed to a neighbour.
export type ModelRun = { model: string; from: number; to: number };

// What the serializers write alongside the caller's meta: the title and the mode and model
// timelines, all derived here so the .jsonl header and the .txt header are the same record.
// `title` is absent (not empty) when no turn was ever typed, so a loader can tell "untitled" from
// "" without a rule.
type FullMeta = TranscriptMeta & { title?: string; modes: ModeRun[]; modelRuns: ModelRun[] };

export const TITLE_MAX_CHARS = 80;

// The first thing the human typed, as one short line: what a session list or a resume prompt
// would show for this file (issue #309). Derived at save time rather than stamped by the UI so a
// future loader parses one field instead of re-walking the messages, and so the title can never
// disagree with the transcript it heads. `display` wins over `content` for the same reason the
// scrollback shows it — a skill turn's content is the whole skill body and an image turn's is the
// OCR text, where `display` is the `/issue 309` or `[Image 1]` the user actually typed. Command
// echoes and harness nudges are not turns and never qualify.
export function deriveTitle(messages: Message[]): string | undefined {
  for (const msg of messages) {
    if (msg.role !== 'user' || msg.meta || msg.harness) continue;
    const line = (msg.display ?? msg.content)
      .split('\n')
      .map(l => l.trim())
      .find(l => l.length > 0);
    if (line === undefined) continue;
    const collapsed = line.replace(/\s+/g, ' ');
    return collapsed.length > TITLE_MAX_CHARS
      ? collapsed.slice(0, TITLE_MAX_CHARS - 1).trimEnd() + '…'
      : collapsed;
  }
  return undefined;
}

// Collapse the per-turn modes into consecutive runs, in order. A user message carries the mode its
// turn ran in (stamped by the UI; command echoes are skipped — they sit between turns and would
// otherwise attribute a mode switch to the turn before it), and every shell command is a shell
// turn by definition. Untagged turns — from a transcript saved before turns were stamped, or a
// nested subagent's — are skipped rather than guessed at.
export function summarizeModes(messages: Message[]): ModeRun[] {
  const runs: ModeRun[] = [];
  let turn = 0;
  for (const msg of messages) {
    let mode: Mode | undefined;
    if (msg.role === 'user' && !msg.meta) {
      turn += 1;
      mode = msg.mode;
    } else if (msg.role === 'shell') {
      turn += 1;
      mode = 'shell';
    } else continue;
    if (mode === undefined) continue;
    const last = runs[runs.length - 1];
    if (last && last.mode === mode && last.to === turn - 1) last.to = turn;
    else runs.push({ mode, from: turn, to: turn });
  }
  return runs;
}

// Collapse the per-turn models into consecutive runs, in order — the same walk summarizeModes
// runs, over the `model` stamp the session puts on each prompt beside its `mode`, and counting
// turns the same way so the two timelines' numbers agree. Shell commands count as turns (they
// number the modes' `shell` runs) and have no model; an untagged turn — one saved before prompts
// were stamped — is skipped rather than guessed at, so its model reads as unknown instead of as
// whatever ran last. A subagent's task takes a number too, but belongs to its parent's turn: it
// extends that run, or every subagent call would split one model's run in two.
export function summarizeModels(messages: Message[]): ModelRun[] {
  const runs: ModelRun[] = [];
  let turn = 0;
  for (const msg of messages) {
    let model: string | undefined;
    if (msg.role === 'user' && !msg.meta) {
      turn += 1;
      if (msg.nested) {
        const parent = runs[runs.length - 1];
        if (parent && parent.to === turn - 1) parent.to = turn;
        continue;
      }
      model = msg.model;
    } else if (msg.role === 'shell') {
      turn += 1;
    } else continue;
    if (model === undefined) continue;
    const last = runs[runs.length - 1];
    if (last && last.model === model && last.to === turn - 1) last.to = turn;
    else runs.push({ model, from: turn, to: turn });
  }
  return runs;
}

// The usage block as .txt header lines, in the status line's own order: turns, sent/received,
// context, cache. Only what's actually known is emitted — a session with no call yet gets the
// counts and nothing else, and a provider that reports no cache hits gets no cache line, so an
// absent number reads as "not reported" rather than as zero.
export function formatUsageHeader(usage: TranscriptUsage): string[] {
  const lines = [`# turns:    ${usage.turns}`];
  const cachedTotal =
    usage.cachedTokens != null ? `, ${kFormat(usage.cachedTokens)} from cache` : '';
  const approx = usage.tokensEstimated ? '~' : '';
  lines.push(
    `# tokens:   ${approx}${kFormat(usage.promptTokens)}↑ ${approx}${kFormat(usage.completionTokens)}↓ (session total${cachedTotal})`,
  );
  const ctx = usage.contextTokens;
  if (ctx != null && ctx > 0) {
    const fill = contextFill(ctx, usage.contextUsable ?? usage.contextWindow);
    const pct = fill != null ? `${Math.round(fill * 100)}%` : null;
    const notes = [
      ...(pct != null
        ? [usage.contextUsable ? `${pct} of ${kFormat(usage.contextUsable)}` : pct]
        : []),
      ...(usage.contextEstimated ? ['estimated'] : []),
    ];
    const size = fill != null ? `${kFormat(ctx)}/${kFormat(usage.contextWindow!)}` : kFormat(ctx);
    lines.push(`# ctx:      ${size}${notes.length > 0 ? ` (${notes.join(', ')})` : ''}`);
    if (usage.lastCachedTokens != null) {
      const pct = Math.round((usage.lastCachedTokens / ctx) * 100);
      lines.push(`# cache:    ${pct}% of the last prompt (${kFormat(usage.lastCachedTokens)})`);
    }
  }
  if (usage.sheds || usage.folds) {
    lines.push(`# shrink:   ${formatShrink(usage.sheds ?? 0, usage.folds ?? 0)}`);
    // One line per event, so a reader can put a re-read or a lost spec next to the shrink that
    // preceded it without the debug log.
    for (const e of usage.shrinkEvents ?? []) {
      lines.push(
        e.kind === 'age'
          ? `#   turn ${e.turn} round ${e.round}: shed ${e.marked} (bulk ${e.bulk}, crumbs ${e.crumbs}, kept ${e.kept}${e.short > 0 ? `, short ${e.short}` : ''})`
          : `#   turn ${e.turn} round ${e.round}: fold ${e.removed} → ${(e.recapChars / 1000).toFixed(1)}k recap`,
      );
    }
  }
  return lines;
}

// `agent (turns 1-3) → plan (turn 4)`. One line, for the .txt header.
export function formatModeRuns(runs: ModeRun[]): string {
  return formatRuns(runs.map(r => ({ name: r.mode, from: r.from, to: r.to })));
}

// `qwen3.8-27b (turns 1-6) → kimi-k3 (turns 7-9)`: which model produced which turns. Says
// `(none recorded)` when no turn carried a stamp, never the save-time `model`, which is only the
// last one to run.
export function formatModelRuns(runs: ModelRun[]): string {
  return formatRuns(runs.map(r => ({ name: r.model, from: r.from, to: r.to })));
}

function formatRuns(runs: { name: string; from: number; to: number }[]): string {
  if (runs.length === 0) return '(none recorded)';
  return runs
    .map(r => `${r.name} (${r.from === r.to ? `turn ${r.from}` : `turns ${r.from}-${r.to}`})`)
    .join(' → ');
}

// `messages` must already be the redacted set when redaction is on: the title is lifted straight
// out of the first prompt, so a path or secret typed there would otherwise survive in the header
// of a file whose body scrubbed it.
function withDerived(messages: Message[], meta: TranscriptMeta): FullMeta {
  const title = deriveTitle(messages);
  return {
    ...meta,
    ...(title !== undefined ? { title } : {}),
    modes: summarizeModes(messages),
    modelRuns: summarizeModels(messages),
  };
}

type SerializeOptions = {
  // Run string fields through the secret redactor AND the path scrubber before writing. Default
  // true; the /save --raw escape hatch passes false for a verbatim copy. Applies to both formats
  // identically so the JSONL and the .txt never disagree about what was scrubbed.
  //
  // Paths are scrubbed here for the same reason the TUI scrubs them, only more so: a saved
  // transcript is the artifact that actually gets shared, where scrollback is the one that
  // doesn't. Leaving `/Users/<name>/…` in the file while scrubbing it on screen had it backwards.
  redact?: boolean;
};

// Canonical format: a meta header line, then one JSON object per message. One-record-per-line is
// what persistent sessions will append to incrementally (crash-safe, no rewrite), and it
// round-trips back to Message[] via JSON.parse on each line. Full tool payloads are kept here
// (unlike the .txt and the TUI, which only show summaries) so the record is structurally complete.
//
// "Lossless" only under `redact: false` — the default scrubs secrets and rewrites absolute paths,
// so a reloaded session would see `~/…` where it once saw `/Users/<name>/…`. That was already true
// of secret redaction; --raw remains the verbatim path for anything that must round-trip exactly.
export function serializeJsonl(
  messages: Message[],
  meta: TranscriptMeta,
  opts: SerializeOptions = {},
): string {
  const redact = opts.redact !== false;
  const shown = redact ? messages.map(m => redactMessage(m, meta.cwd)) : messages;
  const lines = [JSON.stringify(withDerived(shown, redact ? scrubMeta(meta) : meta))];
  for (const msg of shown) lines.push(JSON.stringify(msg));
  return lines.join('\n') + '\n';
}

// Human-readable transcript for copy/paste into a doc. Mirrors what the TUI scrollback renders —
// labelled turns, reasoning, tool-call headers, diffs and command output — rather than the full
// payloads (those live in the JSONL). Plain text only: no ANSI, no Ink.
export function renderTxt(
  messages: Message[],
  meta: TranscriptMeta,
  opts: SerializeOptions = {},
): string {
  const redact = opts.redact !== false;
  const shown = redact ? messages.map(m => redactMessage(m, meta.cwd)) : messages;
  const full = withDerived(shown, redact ? scrubMeta(meta) : meta);
  const out: string[] = [
    '# reika transcript',
    // First, so the one line a reader skims is the one that says what the session was about.
    ...(full.title !== undefined ? [`# title:    ${full.title}`] : []),
    `# saved:    ${meta.savedAt}`,
    // `(at save)` like the mode line below: after a /model switch this is the model that ran last,
    // not the one the whole session ran on — `models` says which turns each model produced.
    `# model:    ${full.model} (at save)`,
    `# base:     ${meta.baseURL}`,
    `# cwd:      ${full.cwd}`,
    `# messages: ${meta.messageCount}`,
    // The status line's numbers, when the caller tracked them.
    ...(meta.usage ? formatUsageHeader(meta.usage) : []),
    `# mode:     ${meta.mode} (at save)`,
    ...(meta.midTurn
      ? [
          '# state:    mid-turn (saved while a turn was in flight; ends at the last completed round)',
        ]
      : []),
    // The whole arc up front, so a reader knows what kind of session this was before reading it;
    // each turn below repeats its own mode in the `You [mode]:` label.
    `# modes:    ${formatModeRuns(full.modes)}`,
    // Which model produced which turns — the header's `model` alone would call a switched session
    // by the model that happened to run last.
    `# models:   ${formatModelRuns(full.modelRuns)}`,
    `# version:  ${meta.version}`,
    '='.repeat(72),
  ];
  for (const msg of shown) {
    const block = renderMessageTxt(msg);
    if (block !== null) out.push('', block);
  }
  return out.join('\n') + '\n';
}

export type SavedTranscript = { jsonlPath: string; txtPath: string };

// Write both the canonical .jsonl and the human .txt into `dir`, creating it if absent. Returns
// the two paths so the caller can surface them in scrollback. The base name is the (filesystem-
// safe) save timestamp plus a short random suffix, so two saves in the same second don't collide.
export async function saveTranscript(
  dir: string,
  messages: Message[],
  meta: TranscriptMeta,
  opts: SerializeOptions = {},
): Promise<SavedTranscript> {
  await mkdir(dir, { recursive: true });
  const stamp = meta.savedAt.replace(/[:.]/g, '-');
  const base = `${stamp}-${randomBytes(3).toString('hex')}`;
  const jsonlPath = join(dir, `${base}.jsonl`);
  const txtPath = join(dir, `${base}.txt`);
  await writeFile(jsonlPath, serializeJsonl(messages, meta, opts), 'utf8');
  await writeFile(txtPath, renderTxt(messages, meta, opts), 'utf8');
  return { jsonlPath, txtPath };
}

function renderMessageTxt(msg: Message): string | null {
  switch (msg.role) {
    case 'user':
      return labelled(msg.mode ? `You [${msg.mode}]` : 'You', msg.display ?? msg.content);
    case 'assistant': {
      // Display-only fold for a reasoning block the endpoint cut at a tag the model wrote in prose
      // (display/reasoningfold.ts): the tail belongs under "Thinking", not under "Reika".
      const folded = foldedAssistantFields(msg);
      const parts: string[] = [];
      if (folded.reasoning?.trim()) parts.push(labelled('Thinking', folded.reasoning.trim()));
      if (folded.content?.trim()) parts.push(labelled('Reika', folded.content.trim()));
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        parts.push(msg.toolCalls.map(formatToolCall).join('\n'));
      }
      if (msg.sources && msg.sources.length > 0) {
        parts.push(`Sources: ${msg.sources.join(', ')}`);
      }
      if (msg.durationMs !== undefined)
        parts.push(`■ Worked for ${formatDurationMs(msg.durationMs)}`);
      // An assistant turn can be reasoning + a tool call with no prose; never collapse to empty.
      return parts.length > 0 ? parts.join('\n\n') : null;
    }
    case 'tool': {
      const lines = [`  ↳ ${msg.summary}${msg.rowNote ? ` · ${msg.rowNote}` : ''}`];
      if (msg.diff) lines.push(indent(msg.diff.text, 4));
      if (msg.command) {
        lines.push(`    $ ${msg.command.text}`);
        // Marker first: the tail is the end of the run, so the omission is before it, not after.
        if (msg.command.outputTruncated) lines.push('    …(earlier output omitted)');
        if (msg.command.outputTail) lines.push(indent(msg.command.outputTail, 4));
      }
      if (msg.changes) {
        for (const f of msg.changes.files) {
          lines.push(`    ${f.path} ${changeLabel(f)}`);
          for (const h of f.hunks) lines.push(indent(h.text, 4));
          if (f.omitted) lines.push(`    …(${f.omitted} more lines)`);
        }
        if (msg.changes.more > 0) lines.push(`    …${msg.changes.more} more files changed`);
      }
      for (const r of msg.results ?? []) lines.push(`    ${r.url}`);
      // What the vision model said (#1363), as the terminal draws it: the .txt is the shareable
      // copy of the screen, and the JSONL underneath keeps the whole description.
      if (msg.visionNotes?.length) lines.push(indent(visionHead(msg.visionNotes).text, 4));
      return lines.join('\n');
    }
    case 'shell': {
      const lines = [`$ ${msg.command}`];
      if (msg.output.trimEnd()) lines.push(msg.output.trimEnd());
      return lines.join('\n');
    }
    case 'system':
      return labelled('System', msg.content);
    case 'error':
      return labelled('Error', msg.content);
    case 'compaction':
      return labelled('Compaction', msg.content);
    default:
      return null;
  }
}

function labelled(label: string, body: string): string {
  return `${label}:\n${indent(body, 2)}`;
}

function indent(text: string, spaces: number): string {
  const pad = ' '.repeat(spaces);
  return text
    .split('\n')
    .map(line => (line ? pad + line : line))
    .join('\n');
}

function formatToolCall(tc: ToolCall): string {
  const args = Object.entries(tc.args)
    .map(([k, v]) => `${k}=${truncate(JSON.stringify(v), 120)}`)
    .join(', ');
  return `  ⏺︎ ${capitalize(tc.name)}(${args})`;
}

// Deep-copy a message with every human-facing string field run through the scrubbers. Keeps the
// redaction policy in one place so JSONL and .txt scrub identically. `cwd` is the session's
// working directory, threaded in from the caller's meta rather than read off `process.cwd()` —
// this module stays pure, and a transcript saved after a `/cd` scrubs against the cwd it was
// actually recorded under.
function redactMessage(msg: Message, cwd: string): Message {
  const red = (s: string) => scrub(s, cwd);
  switch (msg.role) {
    case 'user':
      return {
        ...msg,
        content: red(msg.content),
        ...(msg.display ? { display: red(msg.display) } : {}),
        // A local model's id can be a path under the home directory.
        ...(msg.model ? { model: red(msg.model) } : {}),
      };
    case 'assistant': {
      // Folded before redacting so the JSONL and the .txt agree with each other and with
      // scrollback (display/reasoningfold.ts). Folding only on this path keeps /save --raw the
      // verbatim copy its contract promises.
      const folded = foldedAssistantFields(msg);
      return {
        ...msg,
        content: red(folded.content),
        ...(folded.reasoning ? { reasoning: red(folded.reasoning) } : {}),
        ...(msg.toolCalls ? { toolCalls: msg.toolCalls.map(tc => redactToolCall(tc, cwd)) } : {}),
        ...(msg.sources ? { sources: msg.sources.map(red) } : {}),
      };
    }
    case 'tool':
      return {
        ...msg,
        summary: red(msg.summary),
        ...(msg.payload !== undefined ? { payload: red(msg.payload) } : {}),
        ...(msg.diff ? { diff: { ...msg.diff, text: red(msg.diff.text) } } : {}),
        ...(msg.results
          ? { results: msg.results.map(r => ({ title: red(r.title), url: red(r.url) })) }
          : {}),
        ...(msg.subagentFiles
          ? { subagentFiles: msg.subagentFiles.map(f => ({ ...f, path: red(f.path) })) }
          : {}),
        ...(msg.changes
          ? {
              changes: {
                ...msg.changes,
                files: msg.changes.files.map(f => ({
                  ...f,
                  path: red(f.path),
                  hunks: f.hunks.map(h => ({ ...h, text: red(h.text) })),
                })),
              },
            }
          : {}),
        ...(msg.command
          ? {
              command: {
                ...msg.command,
                text: red(msg.command.text),
                outputTail: red(msg.command.outputTail),
              },
            }
          : {}),
        // The vision model's words about a picture of the user's screen, so the same scrub as a
        // command's output: the JSONL and the .txt must not disagree about what leaked.
        ...(msg.visionNotes
          ? {
              visionNotes: msg.visionNotes.map(n => ({
                ...n,
                ...(n.label !== undefined ? { label: red(n.label) } : {}),
                text: red(n.text),
              })),
            }
          : {}),
      };
    case 'shell':
      return { ...msg, command: red(msg.command), output: red(msg.output) };
    case 'system':
    case 'error':
    case 'compaction':
      return { ...msg, content: red(msg.content) };
    default:
      return msg;
  }
}

function redactToolCall(tc: ToolCall, cwd: string): ToolCall {
  const args: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(tc.args)) {
    args[k] = typeof v === 'string' ? scrub(v, cwd) : v;
  }
  return { ...tc, args };
}

// One shared entry point with the TUI, so the saved file and the screen can never disagree about
// what got scrubbed. See ui/scrub.ts for why the layer order is load-bearing.
function scrub(s: string, cwd: string): string {
  return scrubDisplay(s, cwd);
}

// The meta header carries the absolute cwd on its own. Scrubbing it against itself would empty
// the field (the cwd-prefix rule needs a trailing separator), so it collapses to `~/…` via the
// home rule and stays readable. The repo place is dropped: only an auto-saved session's listing
// reads it, and those are never redacted.
function scrubMeta(meta: TranscriptMeta): TranscriptMeta {
  const { repo: _repo, rel: _rel, ...rest } = meta;
  return { ...rest, cwd: scrub(meta.cwd, meta.cwd), model: scrub(meta.model, meta.cwd) };
}

function capitalize(s: string): string {
  return s.length > 0 ? s[0].toUpperCase() + s.slice(1) : s;
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
