import { useEffect, useRef, useState } from 'react';
import { useStdin, useStdout } from 'ink';

// Terminal focus tracking (issue #352). We draw our own cursor (Input.tsx), so the terminal's
// own "stop blinking when the window loses focus" never reaches it — the block kept blinking
// in every unfocused window. DECSET 1004 asks the terminal to report focus changes as
// `ESC [ I` (in) / `ESC [ O` (out); we read those off Ink's raw input emitter.
export const FOCUS_REPORT_ON = '\x1b[?1004h';
export const FOCUS_REPORT_OFF = '\x1b[?1004l';
const FOCUS_IN = '\x1b[I';
const FOCUS_OUT = '\x1b[O';

// A quick window switch, or one made while the event loop is busy, delivers several reports in one
// chunk, sometimes with typed text beside them. The last one is the current state.
export function parseFocusEvent(chunk: string): 'in' | 'out' | null {
  const last = Math.max(chunk.lastIndexOf(FOCUS_IN), chunk.lastIndexOf(FOCUS_OUT));
  if (last === -1) return null;
  return chunk.startsWith(FOCUS_IN, last) ? 'in' : 'out';
}

// Ink has no name for these sequences, so `useInput` hands them over as the raw text with the
// leading ESC stripped — `[I` / `[O`, no key flags — and a text field would insert them as typed
// characters. Handlers check this first and drop the keypress.
export function isFocusKeypress(input: string): boolean {
  return /^\[[IO](?:\x1b\[[IO])*$/.test(input);
}

// What was typed or pasted, for a chunk that carries reports as well. `opensWithReport` comes from
// the raw chunk: Ink has already taken the first ESC, and a bare `[I` may open a pasted `[Info] …`.
export function stripFocusReports(input: string, opensWithReport: boolean): string {
  const text = opensWithReport ? input.replace(/^\[[IO]/, '') : input;
  return text.replace(/\x1b\[[IO]/g, '');
}

// True until the terminal says otherwise: a terminal that doesn't report focus (or a tmux
// without `focus-events on`) never sends either sequence, and "focused" is the behaviour it
// had before. Reporting is switched on only for a real TTY — under a pipe or the test
// renderer there is no window to lose focus — and switched off again on unmount, plus on
// process exit as a safety net: left on, the user's shell gets `^[[I` typed at it on every
// window switch.
export function useTerminalFocus(): {
  focused: boolean;
  opensWithReportRef: { readonly current: boolean };
} {
  const [focused, setFocused] = useState(true);
  const opensWithReportRef = useRef(false);
  const { internal_eventEmitter } = useStdin();
  const { stdout } = useStdout();

  useEffect(() => {
    if (!internal_eventEmitter) return;
    const onInput = (chunk: string | Buffer): void => {
      const raw = typeof chunk === 'string' ? chunk : chunk.toString();
      opensWithReportRef.current = raw.startsWith(FOCUS_IN) || raw.startsWith(FOCUS_OUT);
      const event = parseFocusEvent(raw);
      if (event) setFocused(event === 'in');
    };
    // Ahead of every useInput handler, which reads the ref for the same chunk.
    internal_eventEmitter.prependListener('input', onInput);
    if (!stdout.isTTY) {
      return () => {
        internal_eventEmitter.removeListener('input', onInput);
      };
    }
    const off = (): void => {
      stdout.write(FOCUS_REPORT_OFF);
    };
    stdout.write(FOCUS_REPORT_ON);
    process.once('exit', off);
    return () => {
      internal_eventEmitter.removeListener('input', onInput);
      process.removeListener('exit', off);
      off();
    };
  }, [internal_eventEmitter, stdout]);

  return { focused, opensWithReportRef };
}
