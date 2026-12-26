// How much of a long list the /model and /resume pickers draw. They live in Ink's dynamic frame,
// where a frame as tall as the viewport repaints the terminal and wipes its scrollback.

// The input box, the status bar, and slack: what Approval leaves under itself.
const BELOW_PICKER_ROWS = 6;

// Rows left for entries once `chrome` (the picker's own rows and other live ones) is paid for.
export function pickerRows(chrome: number, rows = process.stdout.rows || 24): number {
  return Math.max(3, rows - BELOW_PICKER_ROWS - chrome);
}

// Keeps the cursor inside the window, scrolling only when it would leave it.
export function windowStart(total: number, selected: number, rows: number): number {
  if (total <= rows) return 0;
  return Math.min(Math.max(0, selected - Math.floor(rows / 2)), total - rows);
}
