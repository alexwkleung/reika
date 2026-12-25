import { selfRepeatRatio } from './reasoningtrace.js';

// A tool call whose arguments repeat themselves: the reasoning and content cuts read neither. The
// replay to re-run before moving a number is evals/callspin-replay.ts.
export const CALL_SPIN_MIN_CHARS = 6000;

// An edit carries its block twice (old_string and new_string), so a healthy call reaches 0.5.
export const CALL_SPIN_RATIO = 0.7;

export const CALL_SPIN_DEBOUNCE = 1000;

const CALL_SPIN_WINDOWS = [CALL_SPIN_MIN_CHARS, 12000, 24000];

export type CallSpinReading = { spinning: boolean; ratio: number; chars: number };

export function callSpinSignal(args: string): CallSpinReading {
  const chars = args.length;
  if (chars < CALL_SPIN_MIN_CHARS) return { spinning: false, ratio: 0, chars };
  const ratio = Math.max(...CALL_SPIN_WINDOWS.map(w => selfRepeatRatio(args.slice(-w))));
  return { spinning: ratio >= CALL_SPIN_RATIO, ratio, chars };
}

// Judges a call's arguments as they stream, once per CALL_SPIN_DEBOUNCE characters. Null when there
// is nothing new to judge. Shorter arguments than last time are the reply's next call.
export function callSpinWatch(): (args: string) => CallSpinReading | null {
  let checkedAt = 0;
  return args => {
    if (args.length < checkedAt) checkedAt = 0;
    if (args.length < CALL_SPIN_MIN_CHARS || args.length - checkedAt < CALL_SPIN_DEBOUNCE) {
      return null;
    }
    checkedAt = args.length;
    return callSpinSignal(args);
  };
}
