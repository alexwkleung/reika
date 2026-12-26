import { useEffect, useRef, useState } from 'react';
import { typingPauseLeft, TYPING_PAUSE_MS } from '../../display/typinghold.js';

// Whether the open dialog waits for the input box to go quiet (display/typinghold.ts). While held,
// the box keeps the focus and the dialog takes no key; a click on it still answers.
export function useTypingHold(dialogId: string | null): {
  held: boolean;
  onKey(key: string): void;
} {
  const lastTyped = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [seen, setSeen] = useState<string | null>(null);
  const [held, setHeld] = useState(false);
  // Decided while rendering the dialog in: an effect would run after the box had been disabled and
  // the first button focused.
  if (dialogId !== seen) {
    setSeen(dialogId);
    setHeld(dialogId !== null && typingPauseLeft(lastTyped.current, Date.now()) > 0);
  }
  const heldNow = useRef(false);
  heldNow.current = held;
  const arm = (ms: number) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setHeld(false), ms);
  };
  useEffect(() => {
    if (!held) return;
    arm(typingPauseLeft(lastTyped.current, Date.now()));
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [held, dialogId]);
  return {
    held,
    onKey: key => {
      // Enter ends the line, so a dialog that line raises is answerable at once. Under a held
      // dialog it is one more key: a doubled Enter must not approve.
      lastTyped.current = key === 'Enter' && !heldNow.current ? 0 : Date.now();
      if (heldNow.current) arm(TYPING_PAUSE_MS);
    },
  };
}
