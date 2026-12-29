import type { ReactElement } from 'react';
import { useMemo, useRef } from 'react';
import { Box, Static, Text } from 'ink';
import chalk from 'chalk';
import stringWidth from 'string-width';
import { supportsHyperlink } from './hyperlinks.js';
import type { Message, PlanChecks } from '../types.js';
import { openFenceBefore, renderMarkdown, renderReasoningMarkdown } from './markdown.js';
import { glyphs } from './glyphs.js';
import { theme, themeChalk } from './theme.js';
import { scrubGeneration } from './identity.js';
import { holdPartialPath, scrubDisplay, scrubLines, scrubOutput } from './scrub.js';
import { DiffView, diffStatFg } from './DiffView.js';
import {
  changeLabel,
  diffStatRuns,
  noticeRuns,
  outcomeRuns,
  type OutcomeRun,
  displayProse,
  toolLabel,
  toolTimer,
  toolVerb,
  callGlyphSlot,
  turnEndLabel,
} from '../display/format.js';
import { contentWidth, hangingWrap, wrapLines } from './layout.js';
import { completeLiveMarkdown } from '../display/livemarkdown.js';
import { foldedAssistantFields, foldedLiveFields } from '../display/reasoningfold.js';
import { OUTPUT_TAIL_LINES } from '../display/commandtail.js';
import { visionHead } from '../display/visionhead.js';
import { fitResultLabel, resultLabel } from '../display/searchresults.js';
import {
  elidedReadSummary,
  formatArgs,
  groupedReads,
  hasBlockUnderSummary,
  noticeLead,
  resultToolName,
  type LogItem,
} from '../display/scrollbackrules.js';

export { elidedReadSummary, noticeLead };

export function Scrollback({
  messages,
  streaming,
  streamingReasoning,
  streamingTool,
  streamingNested = false,
  streamingNote = false,
  streamingCommand = false,
  streamingUnderRow = streamingCommand,
  pendingTool = '',
  pendingToolMs = 0,
  pendingCommand = '',
  chromeRows = 0,
  showHeldWorked = true,
}: {
  messages: Message[];
  streaming: string;
  streamingReasoning: string;
  streamingTool: string;
  // The live blocks belong to a subagent running under the parent's tool call (#342). They render
  // at NESTED_INDENT so the streaming tail sits where its committed row will land a moment later,
  // instead of jumping left while live and right on commit.
  streamingNested?: boolean;
  // The stream is the compaction report round (#280): reasoning and note stream as one info-barred
  // block, the shape the committed note takes, so it reads as a harness aside rather than the reply.
  streamingNote?: boolean;
  // The live tail is a model-run `bash` command's output. That one commits inside the `$ command`
  // block MessageView draws at COMMAND_MARGIN (under the `↳ Ran: …` row), so it has to stream there
  // too or it sits 4 columns left of where it lands a moment later (#461).
  streamingCommand?: boolean;
  // The live tail sits under its call's `↳` row (`outputUnderRow`, display/format.ts). Anything else
  // stays at the left edge: shell mode's `shell` message prints its output flush left, and
  // `search`'s bot-check line commits as an ordinary notice.
  streamingUnderRow?: boolean;
  // The model tool call running right now (#509), by name, or '' when none is. Drawn as a live
  // `↳ Running…` row in its result's place, so a call that stalls — a `bash` with output still to
  // come, an `edit`/`read`/`grep` that never streams at all — is visibly in flight instead of
  // leaving the committed call row above it looking like the app stopped.
  pendingTool?: string;
  // How long that call has been running, in ms (#585) — appended to the row as ` · 12s` for the
  // tools `toolTimer` times, once it passes its threshold. The App reads it off the render clock
  // the status bar's one-second tick already drives, so nothing here keeps a timer.
  pendingToolMs?: number;
  // The command a just-answered approval cleared, drawn under that row as the `$ command` block
  // its chip commits with, so the dialog's rows collapse into the command instead of blank space.
  pendingCommand?: string;
  // Extra fixed rows the App renders below the live region beyond the baseline CHROME (e.g. the
  // plan-progress checklist). Must be counted against the viewport budget or the live frame grows
  // past stdout.rows and Ink falls into its full-repaint path — visible as flicker at the bottom.
  chromeRows?: number;
  // Off while the spinner is up: the held "Worked for" line takes the spinner's rows, so the two
  // must swap in one frame for its height to stay put.
  showHeldWorked?: boolean;
}) {
  // The live (non-Static) region must never grow taller than the viewport: Ink can't
  // erase a frame taller than the screen, which is what produces the "duplicated
  // terminal" on long streamed output and breaks native scrollback. Each active stream
  // block shows only its tail, sized so the blocks together fit the viewport. Full text
  // lands in <Static> when the message commits, where the terminal scrolls it natively.
  const indent = streamingNested ? NESTED_INDENT : 0;
  const toolOffset = streamingUnderRow ? COMMAND_MARGIN : 0;
  const region = liveRegionRows(chromeRows);
  // Same display-only fold as the committed message (display/reasoningfold.ts), so a thought the
  // endpoint cut at a tag the model wrote in its own prose stays in its block while it streams
  // instead of landing in the content area and jumping up to the Thinking block on commit.
  // Skipped for the compaction note, whose content is a harness aside rather than model reasoning
  // and whose block is sized for that aside's shape.
  const unfolded = streamingNote
    ? { reasoning: streamingReasoning, content: streaming }
    : foldedLiveFields(streamingReasoning, streaming);
  // Committed rows are scrubbed whole; a live tail may stop halfway through a path.
  const folded = {
    reasoning: holdPartialPath(unfolded.reasoning),
    content: holdPartialPath(unfolded.content),
  };
  // Each block's fixed rows: its marginTop, plus the reasoning block's "Thinking" label. The block
  // builders are the memoized ones: a render where this block's text (or width, or the terminal's
  // columns) is unchanged reuses the rows it built last time instead of re-parsing the same text.
  const blocks: { kind: 'reasoning' | 'content' | 'tool'; live: LiveRows; fixed: number }[] = [];
  if (folded.reasoning) {
    blocks.push({
      kind: 'reasoning',
      live: liveReasoningRows(folded.reasoning, indent, region, process.stdout.columns || 80),
      fixed: 2,
    });
  }
  if (folded.content.trim()) {
    const live = streamingNote
      ? liveNoteRows(folded.content, liveContentWidth(indent), region)
      : liveContentRows(folded.content, liveContentWidth(indent), region);
    // The note pays its label row and the bar row under it on top of the gap above it.
    blocks.push({ kind: 'content', live, fixed: streamingNote ? 3 : 1 });
  }
  if (streamingTool) {
    const live = liveToolRows(
      holdPartialPath(streamingTool),
      liveContentWidth(indent + toolOffset),
      region,
    );
    blocks.push({ kind: 'tool', live, fixed: 1 });
  }
  const { log: scrollback, held } = useScrollbackLog(messages);
  const pendingGap = pendingTool ? pendingToolGap(pendingTool, scrollback.at(-1)) : 0;
  const commandWidth = contentWidth(COMMAND_MARGIN + indent);
  // Held on its own arguments, like the live blocks above: an answered approval's command is drawn
  // under its row for the whole hold, which eases out over ~32ms frames while the stream is also
  // flushing — the same command scrubbed and wrapped again on every one of them, for nothing. The
  // scrub is a pass of regexes over the command and the wrap is a pass of string-width per line.
  // `scrubGeneration()` for the same reason as the live blocks' paintKey above: `scrubOutput` bakes
  // the rule list in, and `/anon` can swap it under rows whose command text has not changed.
  const scrubAt = scrubGeneration();
  const commandLines = useMemo(
    () =>
      pendingTool && pendingCommand
        ? hangingWrap(scrubOutput(pendingCommand), commandWidth, SHELL_MARKER.length).split('\n')
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pendingTool, pendingCommand, commandWidth, scrubAt],
  );
  const poolBeforeCommand =
    region - (pendingTool ? 1 + pendingGap : 0) - blocks.reduce((sum, b) => sum + b.fixed, 0);
  // The output tail keeps its room (the rows the chip will show), and a long command gives up
  // its rows past that, ending in `…` — the chip draws all of it once it commits.
  const commandRows =
    commandLines.length === 0
      ? 0
      : Math.min(commandLines.length, Math.max(1, poolBeforeCommand - 1 - OUTPUT_TAIL_LINES));
  const commandCut = commandRows < commandLines.length;
  const pool = poolBeforeCommand - (commandRows ? 1 + commandRows : 0);
  // A running command's tail is held to the rows its committed chip shows: grown to the pool, it
  // pushed the input to the bottom and then dropped it by the difference when the chip replaced it.
  const shares = allocateLiveRows(
    blocks.map(b => {
      const need = b.live.cut ? Infinity : b.live.rows.length;
      return b.kind === 'tool' && streamingCommand ? Math.min(need, OUTPUT_TAIL_LINES) : need;
    }),
    pool,
  );
  const live = (
    <>
      {/* The call in flight (#509): the `↳` row its result will replace, drawn before the result
          exists. Same marker and colors as the committed row (MessageView), so the swap is a text-only
          change — nothing shifts when the tool returns. A `bash` tail streams under it at
          COMMAND_MARGIN, which is where that output commits too, so the block stays put as well. */}
      {pendingTool ? (
        <Box marginTop={pendingGap}>
          <Text color={theme.secondary}>
            <Text color={theme.tool}>{TOOL_MARKER}</Text>
            {`${toolVerb(pendingTool)}…`}
            {/* The call's age (#585), muted so it reads as metadata on the row rather than as part
                of the verb it follows. Same nested-Text shape as the marker above: sibling <Text>s
                on one row lose the boundary char between them when the row wraps. */}
            <Text color={theme.muted}>{toolTimer(pendingTool, pendingToolMs)}</Text>
          </Text>
        </Box>
      ) : null}
      {commandRows ? (
        // The committed chip's `$ command` block, same margin and wrap (MessageView).
        <Box flexDirection="column" marginTop={1} marginLeft={COMMAND_MARGIN}>
          <Text>
            <Text color={theme.success}>{SHELL_MARKER}</Text>
            <Text>
              {commandLines.slice(0, commandCut ? commandRows - 1 : commandRows).join('\n')}
            </Text>
          </Text>
          {commandCut ? <Text color={theme.muted}>…</Text> : null}
        </Box>
      ) : null}
      {blocks.map((b, i) =>
        b.kind === 'reasoning' ? (
          <Box key={b.kind} marginTop={1}>
            <ReasoningBlock
              lines={b.live.rows.slice(-shares[i])}
              barColor={streamingNote ? theme.info : undefined}
            />
          </Box>
        ) : b.kind === 'content' && streamingNote ? (
          <NoteBody
            key={b.kind}
            tail={fitTail(b.live, shares[i])}
            joined={blocks[i - 1]?.kind === 'reasoning'}
          />
        ) : (
          <StreamingTail
            key={b.kind}
            tail={fitTail(b.live, shares[i])}
            muted={b.kind === 'tool'}
            // Relative to the live wrapper (which already pays `indent`), so a command's output
            // lands where the committed one will: inside the chip's margin, or flush left.
            offset={b.kind === 'tool' ? toolOffset : 0}
          />
        ),
      )}
    </>
  );

  return (
    <>
      <Static items={scrollback}>
        {(item, i) => (
          <LogItemView key={i} item={item} prev={scrollback[i - 1]} log={scrollback} index={i} />
        )}
      </Static>
      {showHeldWorked && held !== null ? (
        <WorkedRow durationMs={held.ms} interrupted={held.interrupted} />
      ) : null}
      {indent ? (
        // Same box MessageView gives a nested committed row: the margin plus an explicit width
        // that pays for it, so a full line wraps under Ink rather than at the terminal edge. Only
        // when nested — the top-level live region is left exactly as it was.
        <Box flexDirection="column" width={contentWidth(indent)} marginLeft={indent}>
          {live}
        </Box>
      ) : (
        live
      )}
    </>
  );
}

// What <Static> actually gets: the session's terminal scrollback, which only ever grows.
//
// `messages` is the ACTIVE conversation, and it is not append-only: a mode switch across the chat
// boundary swaps in the other side's stash, /new replaces it with a two-line receipt. <Static>
// can't follow that — it renders `items.slice(n)` where n is the length it saw last render, and
// the terminal keeps everything it already printed. So a swap that leaves the array no longer
// than before prints nothing (the "Agent mode." banner after a round trip through /chat, the /new
// receipt after any real conversation — #385), and one that leaves it longer reprints a slice of
// the restored stash that is already on screen.
//
// Append-only by identity instead: every message object is printed exactly once, the first time
// it appears, in the order it appeared. Restored messages were printed back when they were live;
// only the trailing echo + banner are new. Nothing in `messages` is ever edited in place after it
// commits (the live stream is separate state), so identity is the right key.
//
// A top-level turn's "Worked for" line is held out of the log until the next user message (a
// prompt or a command echo) and drawn live at idle instead, in the spinner's rows: committed with
// its message it lands while the spinner is still up, and the spinner leaving afterwards shrinks
// the frame and moves the input up. End-of-turn notices therefore print above it.

type HeldTurnEnd = { ms: number; interrupted?: boolean };

function useScrollbackLog(messages: Message[]): { log: LogItem[]; held: HeldTurnEnd | null } {
  const seen = useRef(new WeakSet<Message>());
  const log = useRef<LogItem[]>([]);
  const held = useRef<HeldTurnEnd | null>(null);
  return useMemo(() => {
    const fresh = messages.filter(m => !seen.current.has(m));
    if (fresh.length === 0) return { log: log.current, held: held.current };
    const next = [...log.current];
    for (const m of fresh) {
      seen.current.add(m);
      const endsTurn = m.role === 'assistant' && m.durationMs !== undefined && !m.nested;
      if (held.current !== null && (m.role === 'user' || endsTurn)) {
        next.push({ workedMs: held.current.ms, interrupted: held.current.interrupted });
        held.current = null;
      }
      next.push(m);
      if (endsTurn) held.current = { ms: m.durationMs!, interrupted: m.interrupted };
    }
    log.current = next;
    return { log: next, held: held.current };
  }, [messages]);
}

// Rows the live region may use, in *display* rows. Ink repaints the whole terminal —
// including `\x1b[3J`, which clears native scrollback (iTerm2's "a control sequence
// attempted to clear scrollback") — whenever the dynamic frame is at least as tall as
// the viewport (build/ink.js: `outputHeight >= stdout.rows`). So the active stream
// blocks plus the fixed chrome must stay strictly under it: reserve the chrome
// (input/status/working + the Box margins) and a safety margin.
export function liveRegionRows(extraChromeRows = 0): number {
  const rows = process.stdout.rows || 24;
  const CHROME = 8;
  const SAFETY = 2;
  return rows - CHROME - extraChromeRows - SAFETY;
}

const MIN_BLOCK_ROWS = 3;

// Splits `pool` rows between the live blocks, given in display order, so the newest block (last)
// grows first and the older ones give up a row for each row it gains. An even split shrank a long
// reasoning tail to half the moment the answer began, so the frame dropped and the input jumped up
// mid-turn; this way the region's height only grows until it reaches the pool, then holds.
export function allocateLiveRows(needs: number[], pool: number): number[] {
  const out = needs.map(() => 0);
  let left = pool;
  for (let i = needs.length - 1; i >= 0; i--) {
    out[i] = Math.min(needs[i], Math.max(MIN_BLOCK_ROWS, left - MIN_BLOCK_ROWS * i));
    left -= out[i];
  }
  return out;
}

// Content width for a live block. Matches the width Ink lays the block's <Text> out at.
function liveContentWidth(indent = 0): number {
  return contentWidth(indent);
}

// Display rows of already-rendered text — the unit Ink measures when it decides the live frame
// exceeds the viewport. Wrapped with the exact wrap-ansi options Ink uses (build/wrap-text.js), so
// the count matches and Ink's own re-wrap of a row is a no-op (rows are already ≤ width).
export function displayRows(text: string, width: number): string[] {
  return wrapLines(text, width).split('\n');
}

// A live block's rows before they are fitted to its share of the region. `cut` means the cheap
// pre-trim already dropped earlier output, so the block needs more rows than it will ever get.
type LiveRows = { rows: string[]; cut: boolean };

// The block's last rows that fit `allowance`, the "…" marker counted inside it.
export function fitTail(block: LiveRows, allowance: number): { text: string; marker: boolean } {
  if (!block.cut && block.rows.length <= allowance) {
    return { text: block.rows.join('\n'), marker: false };
  }
  return { text: block.rows.slice(-Math.max(1, allowance - 1)).join('\n'), marker: true };
}

// Character allowance per line for `tailText`'s backstop. Named because `markdownTail` re-applies
// the same allowance to a backed-up tail and has to slide that cut at the same scale.
const TAIL_CHARS_PER_LINE = 240;

// Keep only the last `maxLines` newline-rows, with a character backstop for pathological
// long-unwrapped lines. `truncated` flags that earlier output was dropped from the view.
export function tailText(
  text: string,
  maxLines: number,
  maxChars = maxLines * TAIL_CHARS_PER_LINE,
): { text: string; truncated: boolean } {
  let out = text;
  let truncated = false;
  const lines = out.split('\n');
  if (lines.length > maxLines) {
    out = lines.slice(-maxLines).join('\n');
    truncated = true;
  }
  if (out.length > maxChars) {
    out = out.slice(-maxChars);
    truncated = true;
  }
  return { text: out, truncated };
}

// `tailText` for text that gets rendered as markdown: the tail has to be a SUFFIX of the text it was
// cut from, not merely its last lines.
//
// Markdown lays a block out from that block's own start, so a cut landing mid-block re-wraps
// everything it left behind. Every flush slid the cut forward one line, the paragraph's wrap phase
// moved with it, and the words already on screen shifted a few columns each time — the flicker a
// long thinking stream showed once it outgrew the pre-trim (#1164). Two shapes of cut do not:
//
// - Inside a fence, whose opener is put back. Code wraps line by line, so the restored block lays
//   out from a fixed start and stays as short as the window it was given. Without the opener the
//   tail's code parsed as prose, ran together into one wrapped paragraph, and its closer opened a
//   block of its own that swallowed the prose after it — the defect the reply's tail had fixed,
//   which the Thinking block never got (`markdownTail` was simply not called there).
// - Between blocks, where the cut backs up to the start of the block it landed in: the blocks it
//   keeps render exactly as they did inside the whole text, so the rows already drawn only scroll
//   off the top or append at the bottom. The retained text can be up to twice the window in lines,
//   but never more than `tailText`'s character backstop: the renderer costs about a millisecond per
//   kilobyte and every flush pays it, so the back-up must not grow the bytes handed to it.
//
// One block larger than the whole window (a paragraph that long, a table) has no boundary to back
// up to, so its window slides a whole `maxLines` chunk at a time rather than a line at a time: the
// rows hold still between slides instead of moving on every flush. The character backstop below
// slides in chunks on the same principle, so a block of long unwrapped lines is no exception.
export function markdownTail(text: string, maxLines: number): { text: string; truncated: boolean } {
  const pre = tailText(text, maxLines);
  if (!pre.truncated) return pre;
  const cut = text.length - pre.text.length;
  const fence = openFenceBefore(text, cut);
  if (fence) return { text: `${fence}\n${pre.text}`, truncated: true };
  const start = blockStartBefore(text, cut);
  const kept = text.slice(start);
  const lines = kept.split('\n');
  let out = kept;
  if (lines.length > maxLines * 2) {
    const skip = Math.floor((lines.length - maxLines) / maxLines) * maxLines;
    out = lines.slice(skip).join('\n');
  }
  // The back-up is bounded in lines only: a block of long unwrapped lines (a thought that streams
  // with no breaks, say) would hand back the whole thing and defeat the pre-trim. Re-apply
  // `tailText`'s character backstop on top, at the window's own allowance — the block's line count
  // may double, but the bytes handed to the renderer do not — and slide it a chunk at a time, for
  // the reason the line window does: a plain `slice(-maxChars)` moves the cut by one stream chunk
  // per flush, so a long-line paragraph re-wraps on every flush, the very flicker this function
  // exists to stop. The window stays `maxChars/2`..`maxChars`, and its head only ever moves forward.
  const maxChars = maxLines * TAIL_CHARS_PER_LINE;
  const chunk = Math.max(1, Math.floor(maxChars / 2));
  const over = out.length - maxChars;
  if (over > 0) out = out.slice(Math.ceil(over / chunk) * chunk);
  return { text: out, truncated: true };
}

// Offset where the markdown block containing `cut` begins: the last of the text's own start, a
// line following a blank line or a closed fence, a fence's opening line, a list item or a heading.
// Each renders from its own first line, so a tail cut at one lays out as it did in the whole text.
// Not a `>` line: consecutive `>` lines are one paragraph inside one blockquote, so backing up to
// one of them re-wraps the quote (a quote after a blank line is already a boundary by that rule).
// A blank line inside a fence is code rather than a boundary, so fences are tracked to the end; an
// indented code block is not, because its rows wrap per line as a fence's do.
function blockStartBefore(full: string, cut: number): number {
  let start = 0;
  let fence: { ch: string; len: number } | null = null;
  // The text's own first line starts a block; so does the line after one that ended one.
  let opensBlock = true;
  let at = 0;
  const lines = full.slice(0, cut).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (at >= cut) break;
    const line = lines[i]!;
    const here = at;
    // The split's last line is cut off mid-line, so where it ends is not known from it.
    const complete = i < lines.length - 1;
    at += line.length + 1;
    const fenceLine = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      // Inside a fence only its own closer ends the block.
      const closer =
        !!fenceLine &&
        fenceLine[1][0] === fence.ch &&
        fenceLine[1].length >= fence.len &&
        !line.slice(fenceLine[0].length).trim();
      if (closer) {
        fence = null;
        opensBlock = true;
        // The block after the fence starts on the next line, which may be blank and thus never
        // named as a start before `cut`: record it here instead of leaving `start` at the fence's
        // opening line — keeping a whole closed fence as "the block the cut landed in" lets the
        // chunk slide below slice back into it and drop its opener.
        if (complete) start = at;
      }
      continue;
    }
    if (!line.trim()) {
      opensBlock = true;
      continue;
    }
    if (
      opensBlock ||
      fenceLine ||
      /^ {0,3}#{1,6}([ \t]|$)/.test(line) ||
      /^ {0,3}([-*+]|\d{1,9}[.)])[ \t]/.test(line)
    ) {
      start = here;
    }
    opensBlock = false;
    if (fenceLine) fence = { ch: fenceLine[1][0], len: fenceLine[1].length };
  }
  return start;
}

// Live assistant text: rendered as a bounded tail (markdown preview); the committed
// message re-renders the full text in <Static>. The logical-line pre-trim caps markdown render cost
// on very long streams; the factor keeps enough lines to fill `bound` display rows even when each
// wraps. The rows are measured *rendered* (markdown can expand lines, e.g. code fences), which is
// what Ink counts against the viewport.
function streamingContentRows(text: string, width: number, bound: number): LiveRows {
  const pre = markdownTail(text, bound * 4);
  // A pre-trimmed tail starts mid-message, so its first row gets the indent, not the marker.
  const prose = markProse(
    renderMarkdown(scrubDisplay(completeLiveMarkdown(pre.text)), width - CALL_MARKER_MEASURED),
    !pre.truncated,
  );
  return { rows: displayRows(prose, width), cut: pre.truncated };
}

// The live tail of a compaction note: its rows sit behind the bar, so no prose marker and two
// columns narrower. Same pre-trim and measuring as streamingContentRows.
function streamingNoteRows(text: string, width: number, bound: number): LiveRows {
  const pre = markdownTail(text, bound * 4);
  return { rows: noteBodyRows(completeLiveMarkdown(pre.text), width), cut: pre.truncated };
}

function noteBodyRows(text: string, width: number): string[] {
  const inner = width - NOTE_BAR.length;
  return displayRows(renderMarkdown(scrubDisplay(text), inner), inner);
}

// The live tail of a running command. The App accumulates the run's whole output, and scrubbing
// plus wrapping all of it on every 50ms flush is the cost the pre-trim avoids. trimEnd matches the
// committed chip, which drops the trailing newline — left in, the live tail grows a blank row that
// vanishes on commit. Scrubbed first, as the committed chip is: `sanitizeTerminalText` resolves
// carriage returns and flattens control codes, so wrapping the raw stream would break its rows
// somewhere else. `hangingWrap(…, 0)` is the committed chip's own wrap of raw output — the same
// wrap-ansi options, so the row count is unchanged — and it drops the whitespace a break happened
// on, putting a continuation row at the block's left edge instead of staggered right of it (#461).
function streamingToolRows(text: string, width: number, bound: number): LiveRows {
  const pre = tailText(text.trimEnd(), bound * 4);
  return {
    rows: displayRows(hangingWrap(scrubOutput(pre.text), width, 0), width),
    cut: pre.truncated,
  };
}

// A single-entry memo over a pure computation's arguments. One entry, so it can only ever hold the
// previous render's result — there is nothing here that grows with the session.
//
// Why the live blocks need it: this component re-renders the whole region on EVERY render, and only
// one of those is the stream. The status bar's one-second `elapsed` clock re-renders the App for the
// whole of a turn, and `Scrollback` is not memoized, so a long stream repaints the region untouched
// once a second; a `pendingTool` appearing, its timer ticking over, the queue or a plan checklist
// growing `chromeRows`, a dialog opening or closing — each re-renders every block. Only the block
// that is actually streaming differs between those renders, and the others pay a full markdown
// parse, syntax highlight and wrap-ansi pass to rebuild rows byte-identical to the ones already on
// screen: a 3.7KB Thinking block's builders measure ~4.5ms of markdown and ~3.9ms of wrap-ansi on
// their own. A turn that thinks before it answers streams its reply with the Thinking block still
// live, so that re-render happens on every 50ms flush of the answer — 15.3ms per flush through the
// component with the block rebuilt, 7.3ms with its rows reused (medians over 200 flushes).
//
// Keyed on every argument the computation reads — including the terminal columns `reasoningLines`
// measures for itself, so a resize is a miss rather than a stale width — plus `ambient`, the inputs
// a block reads that have no argument of their own (below), so a block cannot outlive the display
// settings it was painted under. A miss just recomputes. The rows are
// read-only downstream (`fitTail` slices, `ReasoningBlock` maps), so sharing the same array across
// renders is not observable. An unchanged argument is the same string object (React state holds
// it), so the comparison is identity, not a re-scan of the text.
const nothingAmbient = (): unknown => null;

// Exported for unit tests.
export function lastCall<A extends readonly unknown[], T>(
  compute: (...args: A) => T,
  ambient: () => unknown = nothingAmbient,
) {
  let cache: { args: A; ambient: unknown; value: T } | null = null;
  return (...args: A): T => {
    const around = ambient();
    if (
      cache &&
      cache.ambient === around &&
      cache.args.length === args.length &&
      cache.args.every((a, i) => a === args[i])
    ) {
      return cache.value;
    }
    cache = { args, ambient: around, value: compute(...args) };
    return cache.value;
  };
}

// The inputs a live block reads that are not arguments.
//
// `chalk.level`, not `theme`: theme.ts picks its palette at import, but `themeChalk` — the prose
// marker `markProse` draws and every inline-code run — and highlight.ts both re-read the level on
// each call, so a block's rows are painted for the level in force when it was built. Read for all
// four blocks rather than only the two that keep their escapes (reasoning rows are `stripAnsi`-ed,
// tool rows are sanitized): one number compared, against the alternative of a rule about which
// block paints.
//
// `FORCE_HYPERLINK`, because `renderLink` (markdown.ts) turns a `[text](url)` into an OSC 8 link or
// a `text (url)` pair depending on `supportsHyperlink`, and re-reads the environment per render on
// purpose. Of that check's inputs it is the only one a running process can change — the rest
// (`isTTY`, `TERM`, `CI`, argv flags) are fixed at launch, which is why the one env var stands in
// for the whole call rather than the call being made here for every block.
//
// The scrub rules (`scrubGeneration`, identity.ts), for the one block that bakes `scrubOutput`'s
// substitutions into its rows: `/anon on|off` swaps the rule list mid-session, and a tool tail
// built before the swap keeps showing the name the user just asked to anonymize until its text
// next changes. The generation stands in for the rules themselves — the rows only carry which
// rules they were scrubbed under. "Paint" only in the sense shared with the two above: display
// settings baked into the rows at build time, with no argument of their own.
const paintKey = (): string =>
  `${chalk.level}:${process.env.FORCE_HYPERLINK ?? ''}:${scrubGeneration()}`;

const liveReasoningRows = lastCall(streamingReasoningRows, paintKey);
const liveContentRows = lastCall(streamingContentRows, paintKey);
const liveNoteRows = lastCall(streamingNoteRows, paintKey);
const liveToolRows = lastCall(streamingToolRows, paintKey);

// A discarded stream, drawn as its live tail was: the same builders and row split, so the committed
// rows take the live rows' place one for one and the input stays where it was. At least as tall as
// what was on screen, since the live region it was split against also paid for any dialog chrome.
function FrozenStream({
  reasoning,
  content,
  note,
  indent,
}: {
  reasoning: string;
  content: string;
  note: boolean;
  indent: number;
}) {
  const region = liveRegionRows();
  const folded = note ? { reasoning, content } : foldedLiveFields(reasoning, content);
  const blocks: { kind: 'reasoning' | 'content'; live: LiveRows; fixed: number }[] = [];
  if (folded.reasoning) {
    const columns = process.stdout.columns || 80;
    const live = streamingReasoningRows(folded.reasoning, indent, region, columns);
    blocks.push({ kind: 'reasoning', live, fixed: 2 });
  }
  if (folded.content.trim()) {
    const width = liveContentWidth(indent);
    const live = note
      ? streamingNoteRows(folded.content, width, region)
      : streamingContentRows(folded.content, width, region);
    blocks.push({ kind: 'content', live, fixed: note ? 3 : 1 });
  }
  const pool = region - blocks.reduce((sum, b) => sum + b.fixed, 0);
  const shares = allocateLiveRows(
    blocks.map(b => (b.live.cut ? Infinity : b.live.rows.length)),
    pool,
  );
  return (
    <Box flexDirection="column">
      {blocks.map((b, i) =>
        b.kind === 'reasoning' ? (
          <Box key={b.kind} marginTop={1}>
            <ReasoningBlock
              lines={b.live.rows.slice(-shares[i])}
              barColor={note ? theme.info : undefined}
            />
          </Box>
        ) : note ? (
          <NoteBody key={b.kind} tail={fitTail(b.live, shares[i])} joined={i > 0} />
        ) : (
          <StreamingTail key={b.kind} tail={fitTail(b.live, shares[i])} />
        ),
      )}
    </Box>
  );
}

// `offset` is how far inside the live wrapper the committed row will sit (the command chip's
// margin), so the tail doesn't jump sideways when it commits (#461).
function StreamingTail({
  tail,
  muted = false,
  offset = 0,
}: {
  tail: { text: string; marker: boolean };
  muted?: boolean;
  offset?: number;
}) {
  return (
    <Box flexDirection="column" marginTop={1} marginLeft={offset}>
      {tail.marker ? <Text color={theme.muted}>{'…'}</Text> : null}
      <Text color={muted ? theme.muted : undefined}>{tail.text}</Text>
    </Box>
  );
}

// A compaction note is one block behind a single info bar: its Thinking, then the note under a
// label (#498). It sits at the left edge — a nested indent read as a subagent with no chip above
// it — and wears no prose marker, which would make it read as the model's reply to the user.
const NOTE_BAR = `${glyphs.bar} `;
const NOTE_LABEL = 'Compaction note';
const PLAN_CHECK_LABEL = 'Plan check';

function NoteBarRow({
  children,
  color = theme.info,
}: {
  children?: ReactElement | string;
  color?: string;
}) {
  return (
    <Box>
      <Text color={color}>{NOTE_BAR}</Text>
      {typeof children === 'string' ? <Text>{children}</Text> : (children ?? null)}
    </Box>
  );
}

// `joined`: a Thinking block sits directly above, so the gap between them is a bar row that keeps
// the bar unbroken; alone, the block takes an ordinary margin.
function NoteBody({ tail, joined }: { tail: { text: string; marker: boolean }; joined: boolean }) {
  return (
    <Box flexDirection="column" marginTop={joined ? 0 : 1}>
      {joined ? <NoteBarRow /> : null}
      <NoteBarRow>
        {/* Louder than Thinking on purpose: this is the part that survives the fold. */}
        <Text color={theme.info} bold>
          {NOTE_LABEL}
        </Text>
      </NoteBarRow>
      {/* Unlike Thinking's muted body, the note's is ordinary text that often opens on a bold
          heading; without a gap the label reads as the note's own first line. */}
      <NoteBarRow />
      {tail.marker ? (
        <NoteBarRow>
          <Text color={theme.muted}>{'…'}</Text>
        </NoteBarRow>
      ) : null}
      {tail.text.split('\n').map((row, i) => (
        <NoteBarRow key={i}>{row}</NoteBarRow>
      ))}
    </Box>
  );
}

function CompactionNoteBlock({
  note,
  reasoning,
  indent,
}: {
  note: string;
  reasoning?: string;
  indent: number;
}) {
  return (
    // Without Thinking the body is the first row and brings its own margin.
    <Box flexDirection="column" marginTop={reasoning ? 1 : 0}>
      {reasoning ? (
        <ReasoningBlock lines={reasoningLines(reasoning, indent)} barColor={theme.info} />
      ) : null}
      <NoteBody
        tail={{ text: noteBodyRows(note, contentWidth(indent)).join('\n'), marker: false }}
        joined={!!reasoning}
      />
    </Box>
  );
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// The plan-commit grounding checks, drawn under the plan as the compaction note's barred block in
// the caution color. The model reads the same findings as the note text cut off the prose above.
function PlanChecksBlock({ checks, width }: { checks: PlanChecks; width: number }) {
  const inner = width - NOTE_BAR.length;
  const sections: { head: string; items: string; hint: string }[] = [];
  if (checks.missing.length > 0) {
    sections.push({
      head: `${plural(checks.missing.length, 'reference')} not found in the codebase:`,
      items: checks.missing.map(s => `\`${s}\``).join(', '),
      hint: 'May be new code, or renamed or misremembered. The agent is told to confirm them against the real files before editing.',
    });
  }
  if (checks.deadUrls.length > 0) {
    sections.push({
      head: `${plural(checks.deadUrls.length, 'link')} did not resolve:`,
      items: checks.deadUrls.map(d => `\`${d.url}\` (${d.error})`).join(', '),
      hint: 'Likely wrong or invented. The agent is told not to rely on them.',
    });
  }
  const rows = (text: string) => displayRows(renderMarkdown(scrubDisplay(text), inner), inner);
  return (
    <Box flexDirection="column" marginTop={1} marginLeft={CALL_MARKER_WIDTH}>
      <NoteBarRow color={theme.warning}>
        <Text color={theme.warning} bold>
          {PLAN_CHECK_LABEL}
        </Text>
      </NoteBarRow>
      {sections.map((sec, si) => (
        <Box key={si} flexDirection="column">
          <NoteBarRow color={theme.warning} />
          {rows(sec.head).map((row, i) => (
            <NoteBarRow key={`h${i}`} color={theme.warning}>
              <Text color={theme.secondary}>{row}</Text>
            </NoteBarRow>
          ))}
          {rows(sec.items).map((row, i) => (
            <NoteBarRow key={`i${i}`} color={theme.warning}>
              {row}
            </NoteBarRow>
          ))}
          {rows(sec.hint).map((row, i) => (
            <NoteBarRow key={`t${i}`} color={theme.warning}>
              <Text color={theme.muted}>{row}</Text>
            </NoteBarRow>
          ))}
        </Box>
      ))}
    </Box>
  );
}

// Subagent messages render indented under the parent turn, at the column the parent's own rows
// hang from — the 2 columns a call's marker spends and a wrapped prose row hangs by. Blocks that
// size themselves off process.stdout.columns (the user bubble's padded background rows, the
// reasoning bar, the diff view) must subtract that indent too — otherwise each row is laid out
// 2 columns wider than its box and Ink wraps the overflow onto a stray continuation row, breaking
// the bubble's background into fragments with no bar.
const NESTED_INDENT = 2;

// Line markers, and the hanging indent each one buys: a wrapped row lands under the text the
// marker introduces, not under the marker and not at column 0. Kept as constants because the
// indent must be the marker's exact rendered width — `↳` measures 1 column, so '  ↳ ' is 4.
const TOOL_MARKER = `  ${glyphs.toolResult} `;
const SHELL_MARKER = '$ ';
// U+23FA (the record glyph) with U+FE0E, Variation Selector-15: the selector pins text
// presentation, so a terminal that would otherwise pull the emoji font and draw a colored,
// double-width disc draws the monochrome one-column glyph instead. Bigger than `•` (which
// reads as a list bullet) and, unlike `⏺︎`, centered on the lowercase rather than the cap height.
//
// The terminal draws it in ONE column, but string-width (what Ink measures with) scores it as
// two — so this marker has two widths, and they are used for different things:
//   CALL_MARKER_WIDTH  — the columns the terminal draws: the hanging indent of continuation rows.
//   CALL_MARKER_MEASURED — the columns Ink thinks the first row spends: its wrap budget. Budgeting
//   with the larger number keeps Ink from re-wrapping a row that fills the width; the first row
//   comes out one column short of what the terminal could fit, which is invisible.
const CALL_MARKER = `${glyphs.call} `;
const CALL_MARKER_WIDTH = 2;
const CALL_MARKER_MEASURED = stringWidth(CALL_MARKER);
const NOTICE_MARKER_WIDTH = 2; // '❯ ' / '⟳ '
const ERROR_LABEL = 'Error: ';

// Assistant prose wears the tool-call glyph so a turn reads as one sequence of steps (#497), in
// theme.reply against a call's theme.tool: one shape told apart by a faint tint, the way `▎` is
// by hue. Rendered markdown is budgeted CALL_MARKER_MEASURED narrower and every row hangs under
// the marker's drawn width. A string, not nested <Text>: the live tail slices it by rows.
export function markProse(rendered: string, withMarker = true): string {
  const pad = ' '.repeat(CALL_MARKER_WIDTH);
  return rendered
    .split('\n')
    .map((line, i) => {
      if (i === 0 && withMarker) return themeChalk(theme.reply)(CALL_MARKER) + line;
      return line ? pad + line : line;
    })
    .join('\n');
}
// marginLeft on a tool result's command/output block; it pays for that out of the row's width.
const COMMAND_MARGIN = 4;

// A turn's fetched pages, one row each: a bullet two columns in, the address hanging under its own
// start so a URL that wraps keeps its continuation rows out of the bullet's column. One address per
// row rather than a comma-run of them, because a long URL wraps mid-address and two of those on one
// line read as one string.
//
// Painted strings through `themeChalk`, not Ink's color props: the rows are wrapped here
// (`hangingWrap`), and a run handed to wrap-ansi loses the opening code of its color on the row it
// breaks onto (the underline survives, the hue does not) — so the address is wrapped as plain text
// and each row is painted whole, escapes and all. The hue and the underline are `renderLink`'s
// (markdown.ts): the underline says "this clicks" and appears only where the terminal takes OSC 8
// hyperlinks, around the address alone so it never runs under the bullet, which stays in the
// label's grey.
const SOURCE_BULLET = '  • ';
const SOURCE_HANG = stringWidth(SOURCE_BULLET);

// Scrubbed per URL before anything is built from it: the href rides in an escape the screen does
// not draw, so it has to be the address on screen and never the raw one behind it.
export function sourceRows(sources: string[], links: boolean, width: number): string {
  const paint = themeChalk(theme.link);
  const bullet = themeChalk(theme.tool)(SOURCE_BULLET);
  return sources
    .flatMap(source => {
      const url = scrubDisplay(source);
      // The bullet's width is the hang, so the first row and every continuation row are budgeted
      // the same. `hangingWrap` returns the continuation rows padded; the pad is split back off so
      // it stays plain spaces instead of joining the underlined run.
      return hangingWrap(url, width, SOURCE_HANG)
        .split('\n')
        .map((row, i) => {
          const head = i === 0 ? bullet : ' '.repeat(SOURCE_HANG);
          const chunk = i === 0 ? row : row.slice(SOURCE_HANG);
          const shown = links
            ? `\x1b]8;;${url}\x07${paint.underline(chunk)}\x1b]8;;\x07`
            : paint(chunk);
          return head + shown;
        });
    })
    .join('\n');
}

const OUTCOME_SLOT = { info: 'info', warn: 'warning', error: 'callFailed' } as const;

function toneRuns(runs: OutcomeRun[]) {
  return runs.map((r, i) =>
    r.tone ? (
      <Text key={i} color={theme[OUTCOME_SLOT[r.tone]]}>
        {r.text}
      </Text>
    ) : (
      r.text
    ),
  );
}

// Nested in the row's own Text, so the counts or a failed status override its color and the rest inherits it.
function StatText({ text, stat }: { text: string; stat: boolean }) {
  if (!stat) return toneRuns(outcomeRuns(text));
  return diffStatRuns(text).map((r, i) =>
    r.side ? (
      <Text key={i} color={diffStatFg(r.side)}>
        {r.text}
      </Text>
    ) : (
      r.text
    ),
  );
}

function WorkedRow({ durationMs, interrupted }: { durationMs: number; interrupted?: boolean }) {
  return (
    <Box marginTop={1}>
      {/* Filled square doubles as a "turn complete" marker (the universal
          stop/done glyph) and an anchor of color on an otherwise inert line. */}
      <Text>
        <Text color={interrupted ? theme.warning : theme.accent}>{`${glyphs.done} `}</Text>
        <Text color={theme.muted}>{turnEndLabel(durationMs, interrupted)}</Text>
      </Text>
    </Box>
  );
}

function LogItemView({
  item,
  prev,
  log,
  index,
}: {
  item: LogItem;
  prev?: LogItem;
  log: LogItem[];
  index: number;
}) {
  if ('workedMs' in item) {
    return <WorkedRow durationMs={item.workedMs} interrupted={item.interrupted} />;
  }
  return (
    <MessageView
      msg={item}
      prev={prev && 'workedMs' in prev ? undefined : prev}
      log={log}
      index={index}
    />
  );
}

function MessageView({
  msg,
  prev,
  log,
  index,
}: {
  msg: Message;
  prev?: Message;
  log: LogItem[];
  index: number;
}) {
  const nested = 'nested' in msg && !!msg.nested;
  const indent = nested ? NESTED_INDENT : 0;
  // A top-level row that follows a nested one closes out a subagent block. Tool rows
  // are the only role with no marginTop of their own (they sit tight under the tool
  // call that produced them), so without this the subagent's closing "Worked for …"
  // and the parent's "↳ Subagent completed (…)" collide on adjacent lines.
  const afterNested = !nested && !!prev && 'nested' in prev && !!prev.nested;
  // The notice that immediately precedes a tool row (e.g. the once-per-cwd sandbox line the first
  // bash call of a session commits mid-turn, #485) has spacing above but none below: the tool row
  // normally sits tight under the call that produced it, so a notice following one runs straight
  // into the next tool row. The gap belongs before the tool row, where the margin field is.
  const afterNotice = !!prev && prev.role === 'system';
  // Back-to-back tool rows sit tight, but once either one carries a block (a diff, a command
  // chip, a bash change list) the next `↳` reads as another line of that block's output rather
  // than a result of its own (#492). Summary-only rows (reads, greps) stay tight among themselves.
  const afterToolBlock =
    msg.role === 'tool' &&
    prev?.role === 'tool' &&
    (hasBlockUnderSummary(prev) || hasBlockUnderSummary(msg));
  const inner = renderMessage(msg, indent, {
    nested,
    afterNested,
    afterNotice,
    afterToolBlock,
    // Only a read result row has the verb to put back; skip the neighbours of everything else.
    groupedReads: msg.role === 'tool' && groupedReads(msg, prev, log, index),
  });
  if (inner === null) return null;
  // Explicit width, on every scrollback row: <Static> is laid out in its own pass that does NOT
  // inherit the App's paddingX={1}, so a plain <Text> here wraps at the FULL terminal width and is
  // then painted one column in — every row that fills the line overflows by exactly one column and
  // the terminal wraps that one character down to column 0 on its own (the stray `=`/`n`/`|` in
  // issue #167). Blocks that size themselves off process.stdout.columns (the bubble, the reasoning
  // bar, the diff view) already pay for the padding; this covers the ones that let Ink wrap.
  const row = (
    <Box flexDirection="column" width={contentWidth(indent)} marginLeft={indent}>
      {inner}
    </Box>
  );
  if (!nested || msg.role !== 'user') return row;
  // A subagent's task opens its block, so the parent's row commits with it: the live region is
  // always below <Static>, and drawn there the row landed under the task it announces.
  return (
    <>
      <Box marginTop={pendingToolGap('subagent', prev)}>
        <Text color={theme.secondary}>
          <Text color={theme.tool}>{TOOL_MARKER}</Text>
          {`${toolVerb('subagent')}…`}
        </Text>
      </Box>
      {row}
    </>
  );
}

// The in-flight row takes the committed row's spacing, or the gap MessageView gives the result
// appears only when it lands. The result doesn't exist yet, so whether it will carry a block is
// read off the tool: a `bash` always commits a command chip, an `edit`/`write` a diff (unless it
// fails, a one-row shift at the swap).
const TOOLS_WITH_BLOCK = new Set(['bash', 'edit', 'write']);

export function pendingToolGap(tool: string, prev: LogItem | undefined): number {
  if (!prev || 'workedMs' in prev) return 0;
  if (prev.role === 'system' || ('nested' in prev && prev.nested)) return 1;
  return prev.role === 'tool' && (hasBlockUnderSummary(prev) || TOOLS_WITH_BLOCK.has(tool)) ? 1 : 0;
}

function renderMessage(
  msg: Message,
  indent = 0,
  ctx: {
    nested?: boolean;
    afterNested?: boolean;
    afterNotice?: boolean;
    afterToolBlock?: boolean;
    // This read result is stacked under a sibling (#627), so its row keeps the `Read` verb the
    // lone-call case drops. Computed in MessageView, which is the only place with the log and the
    // neighbours.
    groupedReads?: boolean;
  } = {},
): ReactElement | null {
  if (msg.role === 'user') {
    return <UserBubble text={msg.display ?? msg.content} indent={indent} nested={ctx.nested} />;
  }
  if (msg.role === 'shell') {
    // Scrubbed exactly like the bash tool's command/outputTail above. Shell mode runs the same
    // commands through the same terminal — the only difference is that no model sees them — so
    // `security find-identity` in /shell must not render an identity the bash tool would redact.
    // The transcript already redacts shell messages on save; this brings the UI in line with it.
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text>
          <Text color={theme.success}>{SHELL_MARKER}</Text>
          <Text>
            {hangingWrap(scrubOutput(msg.command), contentWidth(indent), SHELL_MARKER.length)}
          </Text>
        </Text>
        {/* Trimmed like the bash chip's tail: a trailing newline drew a stray blank row above
            the next block's margin. */}
        {msg.output.trimEnd() ? (
          <Text color={theme.muted}>
            {hangingWrap(scrubOutput(msg.output.trimEnd()), contentWidth(indent), 0)}
          </Text>
        ) : null}
      </Box>
    );
  }
  if (msg.role === 'assistant' && msg.discarded) {
    return (
      <FrozenStream
        reasoning={msg.reasoning ?? ''}
        content={msg.content}
        note={msg.discarded === 'note'}
        indent={indent}
      />
    );
  }
  if (msg.role === 'assistant' && msg.compactionNote) {
    return (
      <CompactionNoteBlock note={msg.content ?? ''} reasoning={msg.reasoning} indent={indent} />
    );
  }
  if (msg.role === 'assistant') {
    // Display-only fold for a reasoning block the endpoint cut at a tag the model wrote in its own
    // prose (display/reasoningfold.ts). Skipped for a plan-checks message: that offset indexes into
    // `content`, and the fold would move the bytes it counts.
    const folded = msg.planChecks
      ? { reasoning: msg.reasoning, content: msg.content }
      : foldedAssistantFields(msg);
    // Models sometimes emit whitespace-only content alongside reasoning + a tool
    // call; rendering that as a real line would add a blank row (with margins on
    // both sides) between the Thinking block and the tool calls, so treat it as
    // empty.
    const prose = msg.planChecks
      ? folded.content.slice(0, msg.planChecks.at)
      : displayProse(folded.content, msg.interrupted);
    const hasContent = !!prose?.trim();
    // The OSC 8 gate for the sources line: the same function-form check `prChip`
    // (ui/Status.tsx) and `renderLink` (ui/markdown.ts) make, so FORCE_HYPERLINK reaches it.
    const links = supportsHyperlink(process.stdout);
    // An abort before any output leaves nothing above the closing line, which says it.
    if (msg.interrupted && !folded.reasoning && !hasContent && !ctx.nested) return null;
    return (
      <Box flexDirection="column" marginTop={1}>
        {folded.reasoning ? (
          <ReasoningBlock lines={reasoningLines(folded.reasoning, indent)} />
        ) : null}
        {hasContent ? (
          <Box marginTop={folded.reasoning ? 1 : 0}>
            <Text>
              {markProse(
                renderMarkdown(scrubDisplay(prose), contentWidth(indent) - CALL_MARKER_MEASURED),
              )}
            </Text>
          </Box>
        ) : null}
        {msg.planChecks ? (
          <PlanChecksBlock
            checks={msg.planChecks}
            width={contentWidth(indent) - CALL_MARKER_MEASURED}
          />
        ) : null}
        {msg.toolCalls && msg.toolCalls.length > 0 ? (
          // Gap above the tool calls only when reasoning/content sits above them
          // in this message; otherwise the message's own marginTop is the gap and
          // a second one would double up between back-to-back tool calls.
          <Box flexDirection="column" marginTop={folded.reasoning || hasContent ? 1 : 0}>
            {msg.toolCalls.map(tc => (
              // One Text with nested colored runs, not two sibling <Text> in a row:
              // when the line wraps (long edit args), Ink drops the boundary char
              // between adjacent siblings, rendering "⏺︎ Edit(…)" as "⏺︎ Edi(…)".
              <Text key={tc.id}>
                <Text color={theme.tool}>
                  <Text color={theme[callGlyphSlot(tc.name)]}>{CALL_MARKER}</Text>
                  {toolLabel(tc.name)}
                </Text>
                <Text color={theme.secondary}>
                  {hangingWrap(
                    `(${formatArgs(tc.name, tc.args, scrubDisplay)})`,
                    contentWidth(indent),
                    CALL_MARKER_WIDTH,
                    // The name sits between the marker and the args, so the first row has less
                    // room than the rest — but the indent stays the marker's drawn width.
                    CALL_MARKER_MEASURED + toolLabel(tc.name).length,
                  )}
                </Text>
              </Text>
            ))}
          </Box>
        ) : null}
        {msg.sources && msg.sources.length > 0 ? (
          <Box flexDirection="column" marginTop={1}>
            {/* Fetched URLs are usually public, but this was the one render site running
                neither scrubber — and a `file://` source or a self-hosted URL carrying the
                account slug leaks the same way any other line would. */}
            <Text bold color={theme.tool}>
              {'Sources:'}
            </Text>
            <Text>{sourceRows(msg.sources, links, contentWidth(indent))}</Text>
          </Box>
        ) : null}
        {/* A top-level turn's line is its own log entry (useScrollbackLog); only a subagent's
            stays inline, since it closes a nested block mid-turn. */}
        {msg.durationMs !== undefined && ctx.nested ? (
          <WorkedRow durationMs={msg.durationMs} interrupted={msg.interrupted} />
        ) : null}
      </Box>
    );
  }
  if (msg.role === 'tool') {
    // The committed half of the in-flight chip (#585): the same ` · 2m 05s`, from the duration the
    // loop stamped around the call. `resultToolName` names the tool the row came from — bash from
    // its `command` chip, read from its summary's `Read ` verb — so the timer sits on exactly the
    // rows `toolTimer` times. Its width comes off the summary's wrap rather than being appended past
    // it: the chip lands at the end of the last wrapped row, and a wrap that didn't know about it
    // would spill onto a row of its own, while the live row it replaces is one row tall.
    const duration = toolTimer(resultToolName(msg), msg.durationMs);
    // The call row above carries the verb, so under a lone call the path reads cleanly on its own
    // — the shape a Read has had since #567. Stacked under two or more of them the marker stops
    // being a label: every row is `  ↳ path …`, so nothing says which rows are reads and the paths
    // are the only thing left to scan. The verb comes back for the stack that caused the ambiguity,
    // and only there — a lone read's row stays byte-identical to what it was.
    const summary = scrubOutput(elidedReadSummary(msg.summary ?? '', !!ctx.groupedReads));
    // Before the timer when it all fits on the row, else on rows of its own under it.
    const note = msg.rowNote ? scrubOutput(msg.rowNote) : '';
    const noteWidth = contentWidth(indent) - TOOL_MARKER.length;
    const noteFits = stringWidth(`${summary}${duration} · ${note}`) <= noteWidth;
    const noteText = !note
      ? ''
      : noteFits
        ? ` · ${note}`
        : `\n${' '.repeat(TOOL_MARKER.length)}${hangingWrap(note, contentWidth(indent), TOOL_MARKER.length)}`;
    return (
      <Box
        flexDirection="column"
        marginTop={ctx.afterNested || ctx.afterNotice || ctx.afterToolBlock ? 1 : 0}
      >
        <Text>
          <Text color={theme.tool}>{TOOL_MARKER}</Text>
          {/* scrubOutput, not scrubDisplay: a summary quotes what the tool was given — a bash
              command, an edit's non-matching line — so it can carry the same tabs and control
              characters raw output does, on a row that must stay one row. */}
          <Text color={theme.secondary}>
            <StatText
              text={hangingWrap(
                summary,
                contentWidth(indent) - duration.length,
                TOOL_MARKER.length,
              )}
              stat={!!msg.diff}
            />
          </Text>
          <Text color={theme.muted}>{noteFits ? noteText + duration : duration + noteText}</Text>
        </Text>
        {msg.visionNotes?.length ? (
          // What the vision model said (#1363), drawn like a command's output tail: the main model
          // takes the description as fact, so a misreading has to be visible here. The terminal
          // gets the short form only — a row already printed cannot be opened — and the same
          // preview the page starts with.
          <Box flexDirection="column" marginTop={1} marginLeft={COMMAND_MARGIN}>
            <Text color={theme.muted}>
              {hangingWrap(
                visionHead(
                  msg.visionNotes.map(n => ({
                    ...(n.label ? { label: scrubDisplay(n.label) } : {}),
                    text: scrubOutput(n.text),
                  })),
                ).text,
                contentWidth(COMMAND_MARGIN + indent),
                0,
              )}
            </Text>
          </Box>
        ) : null}
        {msg.diff ? (
          <Box flexDirection="column" marginTop={1} marginLeft={4}>
            <DiffView
              diff={scrubLines(msg.diff.text)}
              path={scrubDisplay(msg.diff.path)}
              maxWidth={diffViewWidth(indent)}
              startLine={msg.diff.startLine}
            />
          </Box>
        ) : null}
        {msg.command ? (
          <Box flexDirection="column" marginTop={1} marginLeft={COMMAND_MARGIN}>
            <Text>
              <Text color={theme.success}>{SHELL_MARKER}</Text>
              <Text>
                {hangingWrap(
                  scrubOutput(msg.command.text),
                  contentWidth(COMMAND_MARGIN + indent),
                  SHELL_MARKER.length,
                )}
              </Text>
            </Text>
            {msg.command.outputTail ? (
              <Box flexDirection="column" marginTop={1}>
                {/* Above the lines, not below: these are the LAST lines of the run, so whatever
                    was dropped came before them. The marker used to sit underneath, which read
                    correctly when the chip showed the head and would now be backwards. */}
                {msg.command.outputTruncated ? (
                  <Text color={theme.muted}>…(earlier output omitted)</Text>
                ) : null}
                {/* hang 0: raw output has no marker to hang under, but it still goes through
                    the same wrap so a break inside expanded tabs can't stagger the rows right of
                    the chip's indent. */}
                <Text color={theme.muted}>
                  {hangingWrap(
                    scrubOutput(msg.command.outputTail),
                    contentWidth(COMMAND_MARGIN + indent),
                    0,
                  )}
                </Text>
              </Box>
            ) : null}
          </Box>
        ) : null}
        {msg.changes ? (
          // Files a bash command changed, drawn like an edit's diff and indented the same, so a
          // `sed -i` and an edit-tool change read identically under their chips (#278).
          <Box flexDirection="column" marginTop={1} marginLeft={4}>
            {msg.changes.files.map((f, fi) => (
              <Box key={f.path} flexDirection="column" marginTop={fi > 0 ? 1 : 0}>
                <Text>
                  <Text color={theme.tool}>{scrubDisplay(f.path)}</Text>
                  <Text color={theme.muted}>
                    <StatText text={` ${changeLabel(f)}`} stat />
                  </Text>
                </Text>
                {f.hunks.map((h, hi) => (
                  <Box key={hi} flexDirection="column" marginTop={hi > 0 ? 1 : 0}>
                    <DiffView
                      diff={scrubLines(h.text)}
                      path={scrubDisplay(f.path)}
                      maxWidth={diffViewWidth(indent)}
                      startLine={h.startLine}
                      oldStartLine={h.oldStartLine}
                    />
                  </Box>
                ))}
                {f.omitted ? <Text color={theme.muted}>{`…(${f.omitted} more lines)`}</Text> : null}
              </Box>
            ))}
            {msg.changes.more > 0 ? (
              <Text color={theme.muted}>{`…${msg.changes.more} more files changed`}</Text>
            ) : null}
          </Box>
        ) : null}
        {msg.results?.length ? (
          // A search's result list, one row each: fitted rather than wrapped, since the row is a
          // glance at what came back and the path is the part worth losing.
          <Box flexDirection="column" marginLeft={4}>
            {msg.results.map((r, ri) => (
              <Text key={ri} color={theme.muted}>
                {fitResultLabel(
                  scrubOutput(resultLabel(r.url)),
                  contentWidth(4 + indent),
                  stringWidth,
                )}
              </Text>
            ))}
          </Box>
        ) : null}
      </Box>
    );
  }
  if (msg.role === 'error') {
    // Prose's row shape with the glyph in red. The `Error:` label is what tells it from a reply
    // without color — the glyph alone reads as the model speaking, which is exactly what didn't
    // happen. Plain text, not markdown: an endpoint's 400 body is JSON full of `*`/`_`/backticks.
    return (
      <Box marginTop={1}>
        <Text>
          <Text color={theme.error}>{`${CALL_MARKER}${ERROR_LABEL}`}</Text>
          {/* Scrubbed like the notices below: errors quote paths from whatever threw
              (fs errno strings, save/paste failures), and an error row is the text
              most likely to be screenshotted or pasted into a bug report. `~/…`
              costs nothing diagnostically — only the prefix is rewritten. */}
          {hangingWrap(
            scrubDisplay(msg.content),
            contentWidth(indent),
            CALL_MARKER_WIDTH,
            CALL_MARKER_MEASURED + ERROR_LABEL.length,
          )}
        </Text>
      </Box>
    );
  }
  if (msg.role === 'system') {
    // Tone distinguishes harness notices: 'warn' (truncation retry) gets a recycle glyph in
    // warning yellow, 'info' (compaction) a caret in info cyan, default a caret in accent.
    // Keeping the marker off the user's accent makes auto-events read as not-the-user.
    const markerColor =
      msg.tone === 'warn' ? theme.warning : msg.tone === 'info' ? theme.info : theme.accent;
    const marker = `${msg.tone === 'warn' ? glyphs.noticeWarn : glyphs.notice} `;
    // Harness notices quote absolute paths (/save's history files, /cd's target). Scrub them the
    // same way tool lines are scrubbed so the home prefix doesn't leak into scrollback (and
    // screenshots) — display only; the files are still written to, and the model still sees, the
    // absolute path.
    const body = hangingWrap(scrubDisplay(msg.content), contentWidth(indent), NOTICE_MARKER_WIDTH);
    // A lead phrase ("Not sandboxed:", "Still looping") takes the marker's color and the
    // rest stays muted — a whole yellow line read as a blob. Sliced off the wrapped text, which is
    // safe because noticeLead only returns a lead short enough to sit on the first row.
    const emphasis = msg.emphasis ?? (msg.tone === 'warn' ? 'lead' : undefined);
    const lead = emphasis === 'lead' ? noticeLead(body) : '';
    // Color must be on the OUTER Text so wrapped continuation lines inherit it;
    // a colored inner Text loses its color on wrap because Ink falls back to the
    // outer's color. The marker overrides for its own segment.
    return (
      <Box marginTop={1}>
        <Text color={emphasis === 'line' ? markerColor : theme.muted}>
          <Text color={markerColor}>{marker}</Text>
          {lead && <Text color={markerColor}>{lead}</Text>}
          {toneRuns(noticeRuns(body, lead.length))}
        </Text>
      </Box>
    );
  }
  return null;
}

// Reasoning/"Thinking" preview: a cornflower-blue bar down the left with a small
// label on top. Shares the user bubble's left-bar visual language but stays
// understated — colored bar, muted text, no background, and dimmer than the
// user bar's accent — so it reads as a subordinate aside, not a user message.
function reasoningLines(
  text: string,
  indent: number,
  columns = process.stdout.columns || 80,
): string[] {
  const avail = Math.max(20, columns - 2 - indent); // App applies paddingX={1} on each side.
  const contentW = Math.max(1, avail - 2); // '▎ ' gutter (2).
  // Models often emit leading/trailing newlines and blank-line runs; those would
  // become empty bar rows, so collapse blank lines and trim the ends first.
  const cleaned = renderReasoningMarkdown(scrubDisplay(text), contentW)
    .replace(/\n\s*\n/g, '\n')
    .replace(/^\s*\n|\s+$/g, '');
  return displayRows(cleaned, contentW);
}

// The live Thinking tail. Pre-trimmed like the reply's stream, since every flush re-parses it; the
// committed block renders the whole text. `markdownTail`, not `tailText`: the block is markdown, so
// a cut mid-block re-wraps the paragraph it left behind and the rows on screen shift every flush
// (#1164). `columns` is a parameter rather than a read inside `reasoningLines` so the live-block
// memo can key on the width it actually measured with — a resize has to be a miss, or the block
// keeps the old width until the text changes. Required here for the same reason: there is one
// caller, and it has the width in hand.
// Exported for unit tests.
export function streamingReasoningRows(
  text: string,
  indent: number,
  bound: number,
  columns: number,
): LiveRows {
  const pre = markdownTail(text, bound * 4);
  return {
    rows: reasoningLines(completeLiveMarkdown(pre.text), indent, columns),
    cut: pre.truncated,
  };
}

// `lines` arrives already bounded: the live region passes its tail, a committed message all of it.
function ReasoningBlock({
  lines,
  barColor = theme.reasoning,
}: {
  lines: string[];
  barColor?: string;
}) {
  return (
    <Box flexDirection="column">
      <Box>
        <Text color={barColor}>{`${glyphs.bar} `}</Text>
        {/* The bar's color, not the body's muted gray: in the same color the label read as the
            thought's first line and the block's top edge blurred into the reply beneath it. */}
        <Text color={barColor} bold>
          Thinking
        </Text>
      </Box>
      {lines.map((line, i) => (
        <Box key={i}>
          <Text color={barColor}>{`${glyphs.bar} `}</Text>
          <Text color={theme.muted}>{line}</Text>
        </Box>
      ))}
    </Box>
  );
}

// Grey "bubble" for the user's message: an accent bar flush against the left
// edge (aligned with the Thinking block's bar), one space of padding after it
// and a trailing space. No blank rows inside the background: the bubble sits
// as tight as the Thinking block so the two read as one visual language.
function UserBubble({
  text,
  indent = 0,
  nested = false,
}: {
  text: string;
  indent?: number;
  nested?: boolean;
}) {
  const term = process.stdout.columns || 80;
  const avail = Math.max(20, term - 2 - indent); // App applies paddingX={1} on each side.
  const contentW = Math.max(1, avail - 3); // '▎ ' gutter (2) + trailing space (1).
  // scrubOutput, not scrubDisplay: this was the one render site running neither scrubber, so a
  // subagent's task ("Read /Users/…/web/src/x.ts …") printed the absolute path in full while the
  // Subagent(task=…) call above it — which goes through formatArgs — showed it collapsed (#172).
  // The sanitize layer matters here too: rows are padEnd-ed to a fixed width against the grey
  // background, so a tab or escape sequence in a paste would mis-measure and fracture the bubble.
  const rows = wrapText(scrubOutput(text), contentW);
  // The accent bar means "the user said this". A nested bubble is the parent agent's task text,
  // not the user's, so it takes its own color — see theme.subagent for why it is not `queued`.
  const barColor = nested ? theme.subagent : theme.accent;

  return (
    <Box flexDirection="column" marginTop={1}>
      {rows.map((line, i) => (
        <Text key={i} backgroundColor={theme.userBg}>
          <Text color={barColor}>{glyphs.bar}</Text>
          <Text color="whiteBright">{` ${line}${' '.repeat(Math.max(0, contentW - stringWidth(line)))} `}</Text>
        </Text>
      ))}
    </Box>
  );
}

// Word-wrap to a column width in terminal cells, not code units: a CJK glyph is two cells, and
// counted as one a row of them overflowed the bubble, so Ink re-wrapped its tail onto a row with
// no bar. Ink's own wrap options, so its re-wrap of each row is a no-op.
function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const rows = wrapLines(raw, width).split('\n');
    // The space a break landed on heads the next row; a leading space on a real line is content.
    rows.forEach((row, i) => out.push(i === 0 ? row : row.replace(/^ +/, '')));
  }
  return out;
}

// Available width for diff content inside a tool-result. Subtracts App's
// paddingX={1} on each side (2) plus the tool-diff marginLeft={4} = 6, and the
// nesting indent when the tool ran inside a subagent.
function diffViewWidth(indent = 0): number {
  // DIFF_MARGIN is the diff block's own marginLeft={4}; contentWidth pays for the App's paddingX.
  // Clamped to the box the diff actually sits in — MessageView's `contentWidth(indent)` minus that
  // margin. contentWidth floors at 20 columns, and past the floor `contentWidth(DIFF_MARGIN +
  // indent)` and the container stop agreeing, so the block was laid out WIDER than the box it is
  // in: Ink re-wrapped every full row, the space between the gutter and the code came off the
  // boundary (`11+ const`), the rows went ragged, and Ink counted a row count the live region
  // budget does not know about. Above the floor the two numbers are equal, so this only bites on a
  // terminal narrow enough to reach it (26 columns; 28 for a block nested under a subagent).
  return Math.max(
    1,
    Math.min(contentWidth(DIFF_MARGIN + indent), contentWidth(indent) - DIFF_MARGIN),
  );
}

const DIFF_MARGIN = 4;
