import { Box, Text } from 'ink';
import { useMemo } from 'react';
import type { SessionEntry } from '../store/sessions.js';
import { glyphs } from './glyphs.js';
import { truncateToWidth } from './termtext.js';
import { theme } from './theme.js';
import { displayCwd } from './scrub.js';
import stringWidth from 'string-width';
import { pickerRows, windowStart } from './pickerwindow.js';

// A project can collect hundreds of sessions, and the picker lives in the dynamic frame, where a
// frame as tall as the viewport repaints the whole terminal (see Scrollback.tsx). So the list is
// a fixed-height window that scrolls with the cursor.
export const RESUME_VISIBLE_ROWS = 8;
// Margin, border, heading, the list's margin and its two arrow rows, and the hint with its margin.
const CHROME_ROWS = 8;

// Interactive /resume picker. Same frame as ModelSelect: the top half of one continuous box whose
// bottom half is the input.
export function ResumeSelect({
  entries,
  selectedIndex,
  heading,
  currentCwd,
  reservedRows = 0,
}: {
  entries: SessionEntry[];
  selectedIndex: number;
  // Which list this is ("this project", "saved (root)"), since the project list falls back to root.
  heading: string;
  // The folder reika is in: a session from another one says which (#1426).
  currentCwd?: string;
  // Other live rows (plan checklist, queued messages, a wrapped status bar) the list leaves room for.
  reservedRows?: number;
}) {
  const termWidth = process.stdout.columns || 100;
  const maxDisplay = Math.max(20, termWidth - 8);
  const visible = Math.min(RESUME_VISIBLE_ROWS, pickerRows(CHROME_ROWS + reservedRows));
  const start = windowStart(entries.length, selectedIndex, visible);
  const shown = entries.slice(start, start + visible);
  const below = entries.length - start - shown.length;
  // Locale formats vary in width ("9:05 a.m." vs "11:28 p.m."); padding over every entry, not just
  // the visible ones, keeps the title column still while the window scrolls. Formatted once per
  // list: toLocaleString over hundreds of entries on every cursor move was the picker's whole cost.
  const whens = useMemo(() => {
    const now = new Date();
    const formatted = entries.map(e => formatSavedAt(e.savedAt, now));
    const width = Math.max(0, ...formatted.map(w => stringWidth(w)));
    return formatted.map(w => w + ' '.repeat(width - stringWidth(w)));
  }, [entries]);
  return (
    <Box
      borderStyle={glyphs.border}
      borderBottom={false}
      flexDirection="column"
      paddingX={1}
      marginX={-1}
      marginTop={1}
    >
      <Text>
        <Text color={theme.tool}>{'• Resume'}</Text>
        <Text color={theme.secondary}>{`  ${heading} · ${entries.length}`}</Text>
      </Text>
      <Box flexDirection="column" marginTop={1}>
        <Text color={theme.muted}>{start > 0 ? `  ↑ ${start} newer` : ' '}</Text>
        {shown.map((e, i) => {
          const selected = start + i === selectedIndex;
          const when = whens[start + i];
          const label = e.title ?? '(untitled)';
          // The model is what tells apart two sessions opened with the same prompt; `chat` and
          // `basic` mark a session holding one (#875), which otherwise reads like any other. A session from
          // another folder says which one (#1426), since `/resume` lists the whole repo.
          const where =
            e.cwd && displayCwd(e.cwd) !== displayCwd(currentCwd ?? '')
              ? ` · ${displayCwd(e.cwd)}`
              : '';
          const tail = `  ${e.messageCount} ${e.messageCount === 1 ? 'msg' : 'msgs'}${e.chat ? ' · chat' : ''}${e.basic ? ' · basic' : ''}${e.model ? ` · ${e.model}` : ''}${where}`;
          const budget = Math.max(10, maxDisplay - stringWidth(when) - stringWidth(tail) - 2);
          // One Text with nested runs: on wrap Ink drops the char at a sibling boundary.
          return (
            <Text key={e.path} wrap="truncate-end">
              <Text color={selected ? theme.accent : undefined}>{selected ? '› ' : '  '}</Text>
              <Text color={theme.muted}>{`${when}  `}</Text>
              <Text color={selected ? theme.accent : undefined}>
                {truncateToWidth(label, budget)}
              </Text>
              <Text color={theme.muted}>{tail}</Text>
            </Text>
          );
        })}
        <Text color={theme.muted}>{below > 0 ? `  ↓ ${below} older` : ' '}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.muted}>{'↑↓ navigate  ·  enter resume  ·  esc cancel'}</Text>
      </Box>
    </Box>
  );
}

// Local time in the user's own convention (`Sep 22, 11:28 p.m.` under en-CA), with the year only
// when it isn't this one. The save stamp is ISO UTC; a list is read by wall clock.
export function formatSavedAt(iso: string, now: Date = new Date(), locale?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return savedAtFormat(locale, d.getFullYear() !== now.getFullYear()).format(d);
}

// `toLocaleString` builds a formatter on every call, and a project with a thousand sessions formats
// the stamp of every one of them when the picker opens — ~30ms of the lag between `/resume` and the
// list. One formatter per (locale, with-year) branch is built once and reused, which is ~1ms.
const SAVED_AT_FORMATS = new Map<string, Intl.DateTimeFormat>();

function savedAtFormat(locale: string | undefined, withYear: boolean): Intl.DateTimeFormat {
  const key = `${withYear ? 'y' : ''}\u0000${locale ?? ''}`;
  let found = SAVED_AT_FORMATS.get(key);
  if (!found) {
    found = new Intl.DateTimeFormat(locale, {
      year: withYear ? 'numeric' : undefined,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    SAVED_AT_FORMATS.set(key, found);
  }
  return found;
}
