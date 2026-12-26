// A dialog that opens while a prompt is being typed leaves the keys with the prompt until they
// pause this long: the `y` in a word, or a space, would otherwise approve a command unread. Longer
// than the gap between two words, short enough that a dialog read first answers at once.
export const TYPING_PAUSE_MS = 1000;

// `lastTypedAt` is 0 when nothing is being typed: never yet, or the line was just sent. 0 back means a dialog may take keys.
export function typingPauseLeft(lastTypedAt: number, now: number): number {
  return Math.max(0, TYPING_PAUSE_MS - (now - lastTypedAt));
}
