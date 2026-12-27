import { ticksPerWord, WORKING_WORDS } from './workingwords.js';

// One long turn as the busy line sees it, run against both front ends (Working.render.test.tsx,
// web/client/busyline.test.tsx). They keep separate clocks, and a clock fault only shows after
// minutes of labels coming and going, which a short render test never reaches.

export type BusyLineDriver = {
  // Null text is the ordinary turn, which rotates the working words.
  show: (text: string | null, tone: BusyTone) => Promise<void>;
  tick: () => Promise<void>;
  // The label as drawn, without its trailing ellipsis.
  label: () => string;
  spinner: () => string;
  // Where the glow is, for a front end that steps it itself; the page leaves it to a CSS animation.
  glow?: { at: () => string; longestStill: number };
};

type BusyTone = 'accent' | 'prefill' | 'info';
type Phase = { text: string | null; tone: BusyTone; ticks: number };

const TURN_TICKS = 3750; // five minutes

const ROUND: Phase[] = [
  { text: 'Processing context 12% · ~15s left', tone: 'prefill', ticks: 9 },
  { text: 'Processing context 97% · ~1s left', tone: 'prefill', ticks: 9 },
  { text: null, tone: 'accent', ticks: 130 },
  { text: 'Writing tool call (bash) · 1.0k chars', tone: 'accent', ticks: 7 },
  { text: 'Writing tool call (bash) · 2.4k chars', tone: 'accent', ticks: 7 },
  { text: null, tone: 'accent', ticks: 23 },
  { text: 'Typechecking', tone: 'info', ticks: 31 },
  { text: null, tone: 'accent', ticks: 260 },
];

// Returns every broken rule rather than throwing on the first, so a failure says how it broke.
export async function busyTimelineFaults(line: BusyLineDriver): Promise<string[]> {
  const faults: string[] = [];
  let now = 0;
  let word: string | null = null;
  let wordSince = 0;
  let glowSince = 0;
  let glowAt = line.glow?.at();
  let stuck = false;

  while (now < TURN_TICKS) {
    for (const phase of ROUND) {
      await line.show(phase.text, phase.tone);
      for (let i = 0; i < phase.ticks; i++) {
        const spinner = line.spinner();
        await line.tick();
        now++;
        const label = line.label();
        if (line.spinner() === spinner) faults.push(`tick ${now}: the spinner did not move`);

        const glow = line.glow?.at();
        if (glow !== glowAt) {
          glowAt = glow;
          glowSince = now;
        } else if (line.glow && now - glowSince === line.glow.longestStill + 1) {
          faults.push(`tick ${now}: the glow stopped on "${label}"`);
        }

        if (phase.text !== null) {
          if (label !== phase.text) faults.push(`tick ${now}: "${label}" over "${phase.text}"`);
          continue;
        }
        if (!(WORKING_WORDS as readonly string[]).includes(label)) {
          faults.push(`tick ${now}: "${label}" is not a working word`);
        } else if (label !== word) {
          if (word !== null && now - wordSince < ticksPerWord(word)) {
            faults.push(`tick ${now}: "${word}" left after ${now - wordSince} ticks`);
          }
          // The first word's hold began at mount, under the labels the round opens on.
          wordSince = word === null ? 0 : now;
          word = label;
          stuck = false;
        } else if (!stuck && i > 0 && now - wordSince > ticksPerWord(word)) {
          faults.push(`tick ${now}: "${word}" was held past its ${ticksPerWord(word)} ticks`);
          stuck = true;
        }
      }
    }
  }
  return faults;
}
