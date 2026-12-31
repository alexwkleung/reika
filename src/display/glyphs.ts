// The ornaments both front ends draw: the TUI picks a set per terminal (ui/glyphs.ts), and the page
// always draws the unicode one (web/client/blocks.tsx).
import { BRAILLE_SPINNER } from './workingwords.js';

export type Glyphs = {
  // Tool call and prose marker. U+23FA needs VS15 to stay one column (see Scrollback).
  call: string;
  // The same mark bare, for dialogs; syncframe restores VS15 at the stream.
  dialogCall: string;
  toolResult: string;
  bar: string;
  notice: string;
  noticeWarn: string;
  check: string;
  next: string;
  // The turn-complete square. The unicode one is emoji-capable; syncframe pins it to text.
  done: string;
  brand: string;
  spinner: readonly string[];
  border: 'round' | 'single';
  // A dotted line in a diagram, across and down.
  dash: string;
  dashDown: string;
};

export const unicodeGlyphs: Glyphs = {
  call: '⏺︎',
  dialogCall: '⏺',
  toolResult: '↳',
  bar: '▎',
  notice: '❯',
  noticeWarn: '⟳',
  check: '✓',
  next: '▸',
  // Not `■`, which hangs under the text's baseline in Menlo-family fonts.
  done: '◼',
  brand: '✿',
  spinner: BRAILLE_SPINNER,
  border: 'round',
  dash: '╌',
  dashDown: '┆',
};

export const basicGlyphs: Glyphs = {
  call: '●',
  dialogCall: '●',
  toolResult: '└',
  bar: '│',
  notice: '›',
  noticeWarn: '!',
  check: '√',
  next: '►',
  done: '■',
  brand: '*',
  spinner: ['|', '/', '-', '\\'],
  border: 'single',
  dash: '-',
  dashDown: ':',
};
