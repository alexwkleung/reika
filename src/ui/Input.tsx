import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useInput, useStdin, useStdout } from 'ink';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import { glyphs } from './glyphs.js';
import { theme } from './theme.js';
import { isLargePaste } from '../display/pastes.js';
import { unwrapBoxPaste } from './boxpaste.js';
import { isFocusKeypress, stripFocusReports, useTerminalFocus } from './focus.js';
import { nextBoundary, previousBoundary, snapToBoundary } from './graphemes.js';
import type { Mode } from '../types.js';

const INVERSE_ON = '\x1b[7m';
const INVERSE_OFF = '\x1b[27m';
const DIM_ON = '\x1b[2m';
const DIM_OFF = '\x1b[22m';

// Ink has no bracketed-paste support, so a paste is just raw stdin — and the terminal splits a
// large one at arbitrary byte offsets, delivering it as several chunks. Each would otherwise
// land as its own edit (one render per chunk over a growing buffer), and a fragment that starts
// at a line break parses as Return and submits mid-paste. So once a chunk looks like a paste,
// everything arriving within this window joins it and the whole thing is applied on the first
// quiet tick. Short enough that a paste still feels instant.
const PASTE_COALESCE_MS = 20;
// Below this a chunk is typing, or a paste too small to have been split — applied immediately,
// since deferring every keystroke would make typing feel laggy.
const PASTE_CHUNK_MIN = 8;

// Home/End escape sequences. Terminals (e.g. iTerm2 with Cmd+Left/Right remapped
// to send \e[H / \e[F) emit these for line-start/end. Ink's keypress parser
// recognizes them but `useInput` doesn't surface Home/End, so we read the raw
// chunk off Ink's input emitter instead (see the useEffect below).
const HOME_SEQS = new Set(['\x1b[H', '\x1bOH', '\x1b[1~', '\x1b[7~']);
const END_SEQS = new Set(['\x1b[F', '\x1bOF', '\x1b[4~', '\x1b[8~']);
// The forward Delete key, alone or with a modifier. Ink reports it and Backspace's \x7f as the same
// `key.delete`, so only the raw bytes tell them apart.
const FORWARD_DELETE = /^\x1b\[3(?:;\d+)?~$/;

export function Input({
  value,
  onChange,
  onSubmit,
  disabled,
  mode,
  placeholder,
  argumentHint,
  suggesting,
  history,
  attachedAbove,
  attachedBelow,
  reservedRows = 0,
  onPasteImage,
  onPasteText,
}: {
  value: string;
  // `recalled` marks a line brought back by Up/Down rather than typed.
  onChange: (value: string, recalled?: boolean) => void;
  onSubmit: (value: string) => void;
  disabled: boolean;
  mode: Mode;
  placeholder?: string;
  // Drawn muted after the buffer, never part of it: what the typed slash command takes.
  argumentHint?: string | null;
  // True while an approval popup is shown directly above: the popup omits its
  // bottom border and we omit our top border + top margin, so the two boxes
  // merge into one continuous frame (the prompt reads as part of the input
  // region rather than a card floating above it).
  attachedAbove?: boolean;
  // Same idea for the completion list, which hangs off the bottom instead: it
  // omits its top border and we omit our bottom border.
  attachedBelow?: boolean;
  // Rows a live dialog above takes (the question dialog while the user types an answer): the box
  // scrolls its window that much sooner so the two can't outgrow the viewport together (#456).
  reservedRows?: number;
  // True while the completion/approval overlay owns Up/Down and Return (App
  // navigates/accepts); we leave those keys alone then instead of moving the
  // cursor between lines or submitting.
  suggesting: boolean;
  // Past submissions, oldest→newest, recalled by Up on the first line / Down on
  // the last line (shell-style history).
  history: string[];
  // Ctrl+V: pull an image off the system clipboard. Bound to Ctrl rather than Cmd
  // because macOS terminals never forward ⌘, and Cmd+V is the terminal's own paste
  // (which delivers text only — an image on the clipboard arrives as nothing at all). Alt+V does
  // the same, because Windows Terminal's default settings keep Ctrl+V for its own paste (#1384).
  onPasteImage?: () => void;
  // Hands a large pasted block to App and returns the marker to put in the buffer instead
  // (see pastes.ts). Without it a paste lands verbatim, which is what breaks the frame.
  onPasteText?: (text: string) => string;
}) {
  const [cursor, setCursor] = useState(value.length);
  const [blinkOn, setBlinkOn] = useState(true);
  const lastValueRef = useRef(value);
  const { focused: windowFocused, opensWithReportRef } = useTerminalFocus();
  const { stdout } = useStdout();

  // Blink the drawn cursor (~530ms, the classic terminal rate). We draw our own
  // block via inverse video rather than the real terminal cursor, so the
  // terminal's blink setting can't reach it — we toggle visibility ourselves.
  // Re-running on value/cursor change snaps it solid and restarts the timer, so
  // the block is always visible the instant you type or move. An unfocused
  // window holds it solid instead (#352): the terminal's own cursor stops
  // blinking too, and a window nobody is looking at shouldn't be repainting
  // twice a second.
  useEffect(() => {
    if (disabled) return;
    setBlinkOn(true);
    if (!windowFocused) return;
    const id = setInterval(() => setBlinkOn(on => !on), 530);
    return () => clearInterval(id);
  }, [value, cursor, disabled, windowFocused]);

  // Kept current each render so the raw-stdin listener (which closes over them
  // once) always sees the latest value/cursor without re-subscribing.
  const valueRef = useRef(value);
  valueRef.current = value;
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;

  // `? ` is the conversation modes' (chat and basic, #1474): both talk to the model rather than
  // work on the folder, so neither gets the work prompt.
  const idlePrompt = mode === 'shell' ? '$ ' : mode === 'chat' || mode === 'basic' ? '? ' : '> ';
  const promptText = disabled ? '…  ' : idlePrompt;

  // Remembered column for vertical (Up/Down) motion, so walking through a short
  // line and back doesn't snap the cursor to that line's length. Null means
  // "recompute from the current column"; any non-vertical action clears it.
  const goalColRef = useRef<number | null>(null);

  // History recall position: null means "showing the live draft", a number
  // indexes into `history`. While walking history we keep the draft so coming
  // back down past the newest entry restores what was being typed.
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const draftRef = useRef('');

  // Home/End (incl. Cmd+Arrow remapped to \e[H / \e[F) bypass `useInput`, which
  // discards them. Subscribe to Ink's raw input emitter and map them to line
  // start/end ourselves. Ink still also dispatches them through useInput as an
  // empty keypress, which our handler ignores — no double-handling.
  const { internal_eventEmitter } = useStdin();
  // Set here for the key handler below: this listener subscribes first, so it reads each chunk first.
  const forwardDeleteRef = useRef(false);
  useEffect(() => {
    if (disabled || !internal_eventEmitter) return;
    const onInput = (chunk: string | Buffer): void => {
      const s = typeof chunk === 'string' ? chunk : chunk.toString();
      forwardDeleteRef.current = FORWARD_DELETE.test(s);
      if (HOME_SEQS.has(s)) {
        goalColRef.current = null;
        setCursor(lineStart(valueRef.current, cursorRef.current));
      } else if (END_SEQS.has(s)) {
        goalColRef.current = null;
        setCursor(lineEnd(valueRef.current, cursorRef.current));
      }
    };
    internal_eventEmitter.on('input', onInput);
    return () => {
      internal_eventEmitter.removeListener('input', onInput);
    };
  }, [disabled, internal_eventEmitter]);

  // External value change (e.g., suggestion accept, submit clear) — snap cursor to
  // end. Our own recall calls update() (which syncs lastValueRef) first, so this
  // only fires for App-driven changes, where leaving history navigation is right. A layout
  // effect: a passive one could run after the next key had moved lastValueRef on, and read our own
  // earlier edit as an App change, undoing a recall.
  useLayoutEffect(() => {
    if (value !== lastValueRef.current) {
      lastValueRef.current = value;
      setCursor(value.length);
      setHistoryIndex(null);
    }
  }, [value]);

  const update = (next: string, nextCursor: number, recalled = false): void => {
    lastValueRef.current = next;
    setCursor(nextCursor);
    onChange(next, recalled);
  };

  // A paste being assembled across stdin chunks; `timer` non-null means one is in flight.
  const pasteRef = useRef<{ text: string; timer: ReturnType<typeof setTimeout> | null }>({
    text: '',
    timer: null,
  });

  // Insert the assembled paste at the cursor, as a marker when it's big enough to break the
  // frame. Reads the refs rather than the render's `value`/`cursor`: this runs off a timer, a
  // render or two after the closure that armed it.
  const flushPaste = (): void => {
    const { text } = pasteRef.current;
    pasteRef.current = { text: '', timer: null };
    if (!text) return;
    const unframed = unwrapBoxPaste(text);
    const piece = onPasteText && isLargePaste(unframed) ? onPasteText(unframed) : unframed;
    const v = valueRef.current;
    const c = cursorRef.current;
    update(v.slice(0, c) + piece + v.slice(c), c + piece.length);
  };

  const collectPaste = (text: string): void => {
    pasteRef.current.text += text;
    if (pasteRef.current.timer) clearTimeout(pasteRef.current.timer);
    pasteRef.current.timer = setTimeout(flushPaste, PASTE_COALESCE_MS);
  };

  // A paste mid-flight when the component goes away would otherwise fire into a dead tree.
  useEffect(() => {
    return () => {
      if (pasteRef.current.timer) clearTimeout(pasteRef.current.timer);
    };
  }, []);

  // Replace the buffer with a recalled entry and park the cursor at its end.
  const recall = (index: number | null, text: string): void => {
    goalColRef.current = null;
    setHistoryIndex(index);
    update(text, text.length, true);
  };

  // Up on the first line: step toward older entries. The first step stashes the
  // current draft so Down can bring it back. No-op once at the oldest entry.
  const recallPrev = (): void => {
    if (history.length === 0) return;
    if (historyIndex === null) {
      draftRef.current = value;
      recall(history.length - 1, history[history.length - 1]);
    } else if (historyIndex > 0) {
      recall(historyIndex - 1, history[historyIndex - 1]);
    }
  };

  // Down on the last line: step toward newer entries; stepping past the newest
  // restores the stashed draft (usually empty). No-op when not walking history.
  const recallNext = (): void => {
    if (historyIndex === null) return;
    if (historyIndex < history.length - 1) {
      recall(historyIndex + 1, history[historyIndex + 1]);
    } else {
      recall(null, draftRef.current);
    }
  };

  // Ink attaches the handler in an effect, so a key that lands after a render commits but before
  // that effect runs reached the previous render's closure, with its stale value and history
  // index. Renders are synchronous here (Ink's legacy root), so a stable forwarder reading the
  // newest handler from a ref is always current. Subscribing once also keeps this handler ahead
  // of App's, which the Return and Up/Down gates below need; re-subscribed per render, a cursor
  // blink moved it behind App's.
  const handleKeyRef = useRef<Parameters<typeof useInput>[0]>(() => {});
  const handleKey = useCallback<Parameters<typeof useInput>[0]>(
    (input, key) => handleKeyRef.current(input, key),
    [],
  );
  handleKeyRef.current = (rawInput, key) => {
    // A focus report, not a keystroke (focus.ts): it would otherwise be inserted as text —
    // or, mid-paste, glued into the paste.
    if (isFocusKeypress(rawInput) && !key.ctrl && !key.meta) return;
    const input = stripFocusReports(rawInput, opensWithReportRef.current);

    // Mid-paste. Chunk boundaries land anywhere, so whatever arrives inside the window is
    // paste content — including a fragment Ink parsed as Return (a chunk that begins at a
    // line break), which is exactly the split that submits half a paste. A ctrl chord can't
    // be paste content (Ink hands those over as the key name, not the byte); the one that
    // realistically lands here is ctrl-c, which means abandon the paste.
    if (pasteRef.current.timer) {
      if (key.ctrl) {
        clearTimeout(pasteRef.current.timer);
        pasteRef.current = { text: '', timer: null };
        return;
      }
      collectPaste(normalizePaste(input));
      return;
    }

    // Any key other than a bare Up/Down resets the remembered goal column.
    if (!((key.upArrow || key.downArrow) && !key.ctrl && !key.meta)) {
      goalColRef.current = null;
    }

    if (key.return) {
      // The suggestion overlay owns Return (App accepts the highlighted item,
      // or submits when the buffer is already complete). Every keypress hits
      // both useInput handlers, so without this gate the same Enter would
      // also submit here. Ordering keeps it correct: this handler runs before
      // App mutates the overlay state, because the stable forwarder above
      // subscribes once while App's inline handler re-subscribes to the end of
      // the list on each of its renders. The `suggesting` Up/Down gate below
      // relies on the same order.
      if (suggesting) return;
      if (value.endsWith('\\')) {
        update(value.slice(0, -1) + '\n', cursor);
        return;
      }
      // Busy is not a dead key: the parent queues the message and replays it
      // through the normal submit path once the agent is idle again.
      onSubmit(value);
      return;
    }

    // Newline insertion. Both Shift+Enter (when the terminal is configured to
    // emit it) and Ctrl+J arrive as a bare line feed — Ink names this 'enter'
    // (input '\n', key.return false), distinct from Return's carriage return
    // (\r). Insert a newline rather than submitting. A lone '\n' only; pasted
    // text with embedded newlines is multi-char and falls to insertion below.
    if (input === '\n') {
      update(value.slice(0, cursor) + '\n' + value.slice(cursor), cursor + 1);
      return;
    }

    if (key.delete && forwardDeleteRef.current) {
      const end = key.meta || key.ctrl ? wordForward(value, cursor) : nextBoundary(value, cursor);
      update(value.slice(0, cursor) + value.slice(end), cursor);
      return;
    }

    // macOS terminals usually send Backspace as DEL (\x7f), which some Ink
    // configurations route to key.delete rather than key.backspace. Treat both
    // as backward delete so it works consistently across platforms.
    if (key.backspace || key.delete) {
      if (key.meta || key.ctrl) {
        const start = wordBackward(value, cursor);
        update(value.slice(0, start) + value.slice(cursor), start);
      } else if (cursor > 0) {
        const start = previousBoundary(value, cursor);
        update(value.slice(0, start) + value.slice(cursor), start);
      }
      return;
    }

    // Option/Alt+Arrow jumps by word; Ctrl+Arrow jumps to line start/end.
    // (Cmd+Arrow can't be bound — macOS terminals never forward the ⌘ key.)
    if (key.leftArrow) {
      if (key.meta) setCursor(wordBackward(value, cursor));
      else if (key.ctrl) setCursor(lineStart(value, cursor));
      else setCursor(previousBoundary(value, cursor));
      return;
    }
    if (key.rightArrow) {
      if (key.meta) setCursor(wordForward(value, cursor));
      else if (key.ctrl) setCursor(lineEnd(value, cursor));
      else setCursor(nextBoundary(value, cursor));
      return;
    }

    // Up/Down walk between the rows the buffer is drawn on (wrapped rows included), holding the
    // on-screen column.
    // While a completion/approval overlay is open it owns the arrows (App
    // navigates the list), so we stay out of the way. Ctrl/Meta+Up/Down aren't
    // ours either. At the buffer edge — Up on the top row, Down on the bottom
    // one — there's no row to move to, so we recall message history instead.
    if ((key.upArrow || key.downArrow) && !suggesting && !key.ctrl && !key.meta) {
      const moved = moveByRow(
        value,
        cursor,
        bufferWidth(stdout.columns, promptText),
        key.upArrow ? -1 : 1,
        goalColRef.current,
      );
      if (!moved) {
        if (key.upArrow) recallPrev();
        else recallNext();
        return;
      }
      goalColRef.current = moved.col;
      setCursor(moved.cursor);
      return;
    }

    // Many macOS terminals emit readline word motions for Option+Arrow:
    // ESC-b / ESC-f (Ink reports these as meta + 'b'/'f'), not a modified
    // arrow sequence. Handle them so Option+Arrow word-jumps without Cmd.
    if (key.meta && (input === 'b' || input === 'f')) {
      setCursor(input === 'b' ? wordBackward(value, cursor) : wordForward(value, cursor));
      return;
    }
    // Alt+D deletes the word ahead, readline's counterpart of ctrl-w.
    if (key.meta && input === 'd') {
      update(value.slice(0, cursor) + value.slice(wordForward(value, cursor)), cursor);
      return;
    }

    if (key.meta && input === 'v') {
      onPasteImage?.();
      return;
    }

    if (key.ctrl) {
      if (input === 'a') setCursor(lineStart(value, cursor));
      else if (input === 'e') setCursor(lineEnd(value, cursor));
      else if (input === 'b') setCursor(previousBoundary(value, cursor));
      else if (input === 'f') setCursor(nextBoundary(value, cursor));
      // Forward delete only: an empty box does not exit, unlike a shell's ctrl-d, since exit is
      // ctrl-c twice and a stray ctrl-d would end the session with no confirm.
      else if (input === 'd')
        update(value.slice(0, cursor) + value.slice(nextBoundary(value, cursor)), cursor);
      // The current line, as ctrl-a and ctrl-e move by. At its edge the line break goes instead, so a
      // repeat carries on into the next line.
      else if (input === 'u') {
        const start = Math.min(lineStart(value, cursor), Math.max(0, cursor - 1));
        update(value.slice(0, start) + value.slice(cursor), start);
      } else if (input === 'k') {
        const end = Math.max(lineEnd(value, cursor), Math.min(value.length, cursor + 1));
        update(value.slice(0, cursor) + value.slice(end), cursor);
      } else if (input === 'w') {
        const start = wordBackward(value, cursor);
        update(value.slice(0, start) + value.slice(cursor), start);
      } else if (input === 'v') onPasteImage?.();
      return;
    }

    // Plain character insertion. A paste arrives here too: Ink hands the whole
    // clipboard over as one multi-char `input` (it has no bracketed-paste
    // support), and terminals encode the line breaks in a paste as carriage
    // returns. Normalize before inserting — raw \r would carriage-return the
    // rendered <Text> to column 0 and shred the box; CRs become \n so a
    // multi-line paste lands as a clean multi-line buffer (same shape as
    // Shift+Enter), which lineStart/lineEnd and the renderer already handle.
    if (input && !key.meta && !key.upArrow && !key.downArrow && !key.tab && !key.escape) {
      const text = normalizePaste(input);
      if (!text) return;
      // Big enough to be a paste the terminal may still be delivering: hold it open for the
      // rest of the chunks instead of editing the buffer once per chunk.
      if (text.length >= PASTE_CHUNK_MIN || text.includes('\n')) {
        collectPaste(text);
        return;
      }
      const next = value.slice(0, cursor) + text + value.slice(cursor);
      update(next, cursor + text.length);
    }
  };
  useInput(handleKey, { isActive: !disabled });

  const showPlaceholder = !value && !!placeholder && !disabled;
  // Both are pure functions of the buffer, the cursor and the box's size, and this component
  // re-renders far more often than any of those change: App owns the stream state, so a streaming
  // turn re-renders it every 33ms, the elapsed clock and the cursor blink add more, and the box
  // underneath a dialog re-renders on the dialog's own frames. `wrapRows` measures every word with
  // string-width per line (92µs for a 400-character buffer), which is worth not paying for a
  // buffer nobody touched. Keyed on the width read, so a resize re-wraps.
  const viewRows = (process.stdout.rows || 24) - reservedRows;
  const view = useMemo(() => clampToViewport(value, cursor, viewRows), [value, cursor, viewRows]);
  const columns = bufferWidth(stdout.columns, promptText);
  const wrapped = useMemo(() => wrapBuffer(view.text, view.cursor, columns), [view, columns]);

  // Dropped rather than wrapped when it does not fit, so it never changes the box's height.
  const hint =
    argumentHint && !disabled && stringWidth(value + argumentHint) <= columns ? argumentHint : null;
  // As over the placeholder, the cursor sits on the hint's first character.
  const cursorOnHint = hint !== null && cursor === value.length;

  // marginX={-1} pulls the frame out to the terminal's edge columns, past the App's paddingX={1}:
  // a box-drawing line runs down the centre of its cell, so a border sharing a column with the
  // status text below starts half a cell right of the text's ink and reads as a box that's a
  // touch too narrow. Out one column, the frame encloses the text column instead. Every overlay
  // that merges into this frame (Approval, Question, ModelSelect, Suggestions) does the same.
  return (
    <Box
      borderStyle={glyphs.border}
      borderTop={!attachedAbove}
      borderBottom={!attachedBelow}
      paddingLeft={1}
      paddingRight={2}
      marginX={-1}
      marginTop={attachedAbove ? 0 : 1}
    >
      {/* Unshrinkable: at the wrap edge Yoga otherwise squeezes "> " to ">" before wrapping the
          buffer, so the text jumps a column left for one keystroke and back on the next. The extra
          right padding keeps the wrap (and the cursor cell) off the border. */}
      <Box flexShrink={0}>
        <Text color={!disabled && mode === 'shell' ? theme.success : undefined}>{promptText}</Text>
      </Box>
      {showPlaceholder ? (
        <Box>
          {blinkOn ? (
            <>
              <Text>{`${INVERSE_ON}${placeholder[0]}${INVERSE_OFF}`}</Text>
              <Text color={theme.muted}>{placeholder.slice(1)}</Text>
            </>
          ) : (
            <Text color={theme.muted}>{placeholder}</Text>
          )}
        </Box>
      ) : (
        <Text>
          {cursorOnHint
            ? value
            : renderWithCursor(wrapped.text, wrapped.cursor, !disabled && blinkOn)}
          {cursorOnHint && blinkOn ? `${INVERSE_ON}${hint[0]}${INVERSE_OFF}` : null}
          {hint ? (
            <Text color={theme.muted}>{cursorOnHint && blinkOn ? hint.slice(1) : hint}</Text>
          ) : null}
        </Text>
      )}
    </Box>
  );
}

// Clean up typed/pasted text before it enters the buffer. Terminals send a
// paste's internal newlines as \r (or \r\n) and may, on some configs, wrap the
// payload in bracketed-paste markers; left in the buffer these corrupt the
// rendered input box. Fold every line ending to \n, drop the markers, and strip
// other C0 control chars (keeping \t and \n) so the buffer stays printable.
function normalizePaste(input: string): string {
  return input
    .replace(/\x1b\[20[01]~/g, '') // bracketed-paste start/end markers
    .replace(/\r\n?/g, '\n') // CRLF or lone CR -> LF
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''); // other controls (keep \t, \n)
}

// The box is part of Ink's dynamic frame, which has to stay shorter than the viewport: at or
// above it Ink repaints the whole terminal — wiping native scrollback — on every render, and the
// cursor blink alone renders twice a second. A large paste becomes a marker long before it gets
// here, but a buffer can still outgrow the screen a line at a time, so past that height the box
// shows a window around the cursor and says how many lines it's hiding. Counts logical lines, not
// wrapped rows: the wrapped case is bounded by the paste char threshold, and the estimate only
// has to keep the box off the viewport ceiling.
export function clampToViewport(
  value: string,
  cursor: number,
  rows = process.stdout.rows || 24,
): { text: string; cursor: number } {
  // Everything else the frame carries: the status bar, the working/queued lines, this box's own
  // border and margin, plus a row of slack.
  const max = Math.max(3, rows - 10);
  const lines = value.split('\n');
  if (lines.length <= max) return { text: value, cursor };
  const cursorLine = value.slice(0, cursor).split('\n').length - 1;
  const start = Math.min(Math.max(0, cursorLine - Math.floor(max / 2)), lines.length - max);
  const offset = lines.slice(0, start).reduce((n, l) => n + l.length + 1, 0);
  const above = start > 0 ? `${DIM_ON}… ${start} lines above${DIM_OFF}\n` : '';
  const belowCount = lines.length - start - max;
  const below = belowCount > 0 ? `\n${DIM_ON}… ${belowCount} lines below${DIM_OFF}` : '';
  return {
    text: above + lines.slice(start, start + max).join('\n') + below,
    cursor: cursor - offset + above.length,
  };
}

// The columns the buffer's <Text> is laid out in. The App pads everything by one column
// (`contentWidth`, layout.ts), but this box pulls out past that padding (marginX={-1} against the
// App's paddingX={1}), so it spans the frame and its chrome comes off the frame's width rather than
// the parent's pad: the border (2), padding (1 left + 2 right) and the prompt. Measured against
// Ink's own stdout (the width it lays the frame out in), not process.stdout, which under a test
// renderer is a different terminal.
function bufferWidth(columns: number | undefined, prompt: string): number {
  return Math.max(1, (columns || 80) - 5 - prompt.length);
}

// Pre-wrap the buffer so Ink never has to wrap it itself. Yoga's word wrap leaves the space a break
// landed on at the head of the continuation row, which starts that row — and the cursor block with
// it — one column right of the text's left edge, so the second row of a wrapped message reads as
// indented. Every other wrap in the UI is done by hand and drops exactly that whitespace
// (layout.ts's hangingWrap, Approval.tsx's dropWrapWhitespace); Ink wraps this one for us, so the
// drop has to happen here. Rows come out ≤ `width`, making Ink's own re-wrap of a row a no-op, and
// the wrap-ansi options are Ink's own (build/wrap-text.js), so the break points are the ones it
// would have chosen.
export function wrapBuffer(
  text: string,
  cursor: number,
  width: number,
): { text: string; cursor: number } {
  const rows = wrapRows(text, width);
  const joined = rows.map(r => r.body).join('\n');
  const row = rows[rowOfCursor(rows, cursor, width)];
  const mapped = row.out + Math.max(0, cursor - row.src);
  return { text: joined, cursor: Math.min(mapped, joined.length) };
}

// One drawn row of the buffer: its text, where it starts in the wrapped text (`out`), and where
// that text starts in the buffer (`src`, past any break whitespace the row dropped).
interface WrappedRow {
  body: string;
  out: number;
  src: number;
  // Where the row's slice of the buffer starts, dropped whitespace included: a cursor on that
  // whitespace still belongs to this row.
  from: number;
}

function wrapRows(text: string, width: number): WrappedRow[] {
  const w = Math.max(1, width);
  const rows: WrappedRow[] = [];
  let out = 0; // index in the wrapped text where the next row starts (rows joined with \n)
  let src = 0; // index into `text` of the current logical line's first character
  for (const line of text.split('\n')) {
    // trim:false keeps each row a slice of its line (the rows still join back to it), which is what
    // lets a position inside a row here be mapped to a position inside the row it lands in.
    const wrapped = wrapAnsi(line, w, { trim: false, hard: true }).split('\n');
    let start = 0; // index within `line` of the current row's first character
    wrapped.forEach((row, i) => {
      // Only rows the wrap produced (i > 0): leading whitespace on a LOGICAL line is content —
      // indented code, a tree listing — and dropping it would move the user's own text.
      const body = i === 0 ? row : row.replace(/^((?:\x1b\[[0-9;]*m)*) +/, '$1');
      const drop = row.length - body.length; // the whitespace, not any color codes ahead of it
      rows.push({ body, out, src: src + start + drop, from: src + start });
      out += body.length + 1;
      start += row.length;
    });
    src += line.length + 1;
  }
  return rows;
}

// The row a cursor is drawn on. A position on a row boundary goes to the earlier row (the end of
// the row it finishes) when that row has a column left for the cursor cell; a full row has none,
// and the cell drawn past its edge wrapped onto a row of its own, opening a blank row in the box.
// So there, as on dropped break whitespace, the cursor goes to the head of the row after it.
function rowOfCursor(rows: WrappedRow[], cursor: number, width: number): number {
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (cursor < r.from || cursor > r.src + r.body.length) continue;
    const next = rows[i + 1];
    const wrapsOn = next !== undefined && next.from === r.src + r.body.length;
    if (wrapsOn && cursor === next.from && stringWidth(r.body) >= width) continue;
    return i;
  }
  return rows.length - 1;
}

// Up/Down by drawn row, not by typed line: a long message wrapped onto three rows is three stops,
// and the column held is the one on screen. Null at the top or bottom row, where the caller recalls
// history instead.
export function moveByRow(
  text: string,
  cursor: number,
  width: number,
  dir: -1 | 1,
  goalCol: number | null,
): { cursor: number; col: number } | null {
  const rows = wrapRows(text, width);
  const at = rowOfCursor(rows, cursor, width);
  const target = at + dir;
  if (target < 0 || target >= rows.length) return null;
  const col = goalCol ?? Math.max(0, cursor - rows[at].src);
  const t = rows[target];
  let next = snapToBoundary(text, t.src + Math.min(col, t.body.length));
  // A word broken mid-way leaves the head of the next row on the same position as the end of the
  // row before it, which draws on the earlier row; step one in so the cursor actually moves down.
  if (rowOfCursor(rows, next, width) !== target && next < t.src + t.body.length) {
    next = nextBoundary(text, next);
  }
  return { cursor: next, col };
}

// Wraps like a letter, not a space, so the cursor cell stays on the row of the word it ends.
const NO_BREAK_SPACE = String.fromCharCode(0xa0);

function renderWithCursor(value: string, cursor: number, visible: boolean): string {
  const before = value.slice(0, cursor);
  const end = nextBoundary(value, cursor);
  const ch = cursor < value.length ? value.slice(cursor, end) : undefined;
  // At a line break or the end of the buffer there's no glyph to invert, so the
  // block would land on a zero-width newline and vanish. Draw it over a space
  // instead, and re-emit the newline after it so the line break is preserved.
  // The cell is drawn in both blink states, only its inverse toggles: dropping it on the off
  // phase changed the text's width, and at the wrap edge the word jumped rows twice a second.
  const synthetic = ch === undefined || ch === '\n';
  if (!visible && !synthetic) return value;
  const at = synthetic ? NO_BREAK_SPACE : ch;
  const after = ch === '\n' ? '\n' + value.slice(end) : value.slice(end);
  return visible ? before + INVERSE_ON + at + INVERSE_OFF + after : before + at + after;
}

function wordForward(value: string, cursor: number): number {
  let i = cursor;
  while (i < value.length && /\s/.test(value[i])) i++;
  while (i < value.length && /\S/.test(value[i])) i++;
  return i;
}

function wordBackward(value: string, cursor: number): number {
  let i = cursor;
  while (i > 0 && /\s/.test(value[i - 1])) i--;
  while (i > 0 && /\S/.test(value[i - 1])) i--;
  return i;
}

// Start/end of the current logical line (the buffer may span multiple lines
// via Shift+Enter or `\`-continuation), not the whole buffer.
function lineStart(value: string, cursor: number): number {
  const nl = value.lastIndexOf('\n', cursor - 1);
  return nl === -1 ? 0 : nl + 1;
}

function lineEnd(value: string, cursor: number): number {
  const nl = value.indexOf('\n', cursor);
  return nl === -1 ? value.length : nl;
}
