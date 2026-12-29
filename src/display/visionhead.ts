// What the vision model said, as the user reads it under a `read` row (#1363). One rule for the
// terminal (ui/Scrollback.tsx), the saved transcript and the web page (web/client/MessageRow.tsx),
// which draws the same preview and can open it to the full text. Imports only a type: the browser
// page bundles this.
import type { VisionNote } from '../types.js';

// Per description: three rows at 80 columns. A chart's description runs a page long, and past that
// the preview stops being the glance that tells a misreading from a reading.
export const VISION_HEAD_CHARS = 240;
// Across all of them: a read that returns pages described earlier in the session can carry any
// number of them, so the block needs a ceiling of its own. The descriptions drawn fit inside it;
// the `…(N more described)` line, when there is one, is drawn on top of that.
export const VISION_HEAD_TOTAL_CHARS = 600;
// What a cut preview ends in.
export const VISION_CUT = '…';

export type VisionHead = {
  // Ready to draw: one line per description, `…` where a cut fell.
  text: string;
  // The preview is shorter than `notes`, so a front end that can expand has something to open.
  truncated: boolean;
};

export function visionHead(notes: VisionNote[]): VisionHead {
  const described = notes
    .map(note => ({ label: note.label ?? '', body: note.text.replace(/\s+/g, ' ').trim() }))
    .filter(note => note.body);
  const lines: string[] = [];
  let total = 0;
  let shown = 0;
  let truncated = false;
  for (const { label, body } of described) {
    const line = label ? `${label}: ${body}` : body;
    const room = VISION_HEAD_TOTAL_CHARS - total;
    // Under a marker's worth of space a cut says nothing, so the rest is counted instead.
    if (room < 2) break;
    const cap = Math.min(VISION_HEAD_CHARS, room);
    if (line.length <= cap) {
      lines.push(line);
      total += line.length + 1;
      shown++;
      continue;
    }
    const cut = cutLine(line, cap);
    lines.push(cut);
    total += cut.length + 1;
    shown++;
    truncated = true;
    // Cut by the total rather than by this description: the pages after it are not shown either.
    if (cap < VISION_HEAD_CHARS) break;
  }
  const left = described.length - shown;
  if (left > 0) {
    lines.push(`…(${left} more described)`);
    truncated = true;
  }
  return { text: lines.join('\n'), truncated };
}

// At a word boundary: a preview ending `checkou…` reads as a broken word rather than a cut. The
// space has to be in the later part of the window, or a long run with one space far behind it
// (`foo /a/b/c/…)` would keep almost none of the text.
function cutLine(text: string, cap: number): string {
  // The marker is inside the budget, so a cut line is at most `cap` chars and the running total
  // stays under VISION_HEAD_TOTAL_CHARS rather than a couple of chars over it.
  const room = cap - VISION_CUT.length;
  const head = text.slice(0, room);
  const space = head.lastIndexOf(' ');
  const kept = space > room * 0.6 ? head.slice(0, space) : head;
  return `${kept.replace(/[\s,;:.]+$/, '')}${VISION_CUT}`;
}
