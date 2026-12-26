import { Box, Text } from 'ink';
import type { ModelTarget } from './models.js';
import { glyphs } from './glyphs.js';
import { wrappedRows } from './layout.js';
import { pickerRows, windowStart } from './pickerwindow.js';
import { truncateToWidth } from './termtext.js';
import { theme } from './theme.js';

const HINT = '↑↓ navigate  ·  enter switch  ·  esc cancel';

// Interactive /model picker. Like Approval and Suggestions, this renders as the
// top half of one continuous frame whose bottom half is the input box
// (`borderBottom={false}` + the input's `attachedAbove`), so the list reads as
// part of the prompt region rather than a card floating above it.
export function ModelSelect({
  targets,
  selectedIndex,
  currentModel,
  baseURL,
  subagent,
  reservedRows = 0,
}: {
  targets: ModelTarget[];
  selectedIndex: number;
  // The active profile's resolved model and the default base URL, shown as
  // header context (what the old printed list surfaced).
  currentModel: string;
  baseURL: string;
  subagent?: string;
  // Other live rows (plan checklist, queued messages, a wrapped status bar) the list leaves room for.
  reservedRows?: number;
}) {
  // Reserve a few cols for the round border, paddingX, and the `› ` marker.
  const termWidth = process.stdout.columns || 100;
  const maxDisplay = Math.max(20, termWidth - 8);
  // Margins, the border, and the header rows, which wrap on a narrow pane.
  const head = [`• Model  ${currentModel}`, `  base: ${baseURL}`, HINT];
  if (subagent) head.push(`  subagent: ${subagent}`);
  const chrome = 4 + head.reduce((n, row) => n + wrappedRows(row, Math.max(1, termWidth - 2)), 0);
  const room = pickerRows(chrome + reservedRows);
  // The two rows saying what is out of view are only there when something is.
  const windowed = targets.length > room;
  const visible = windowed ? Math.max(1, room - 2) : targets.length;
  const start = windowStart(targets.length, selectedIndex, visible);
  const below = targets.length - start - visible;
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
        <Text color={theme.tool}>{'• Model'}</Text>
        <Text color={theme.secondary}>{`  ${currentModel}`}</Text>
      </Text>
      <Text color={theme.muted}>{`  base: ${baseURL}`}</Text>
      {subagent ? <Text color={theme.muted}>{`  subagent: ${subagent}`}</Text> : null}
      <Box flexDirection="column" marginTop={1}>
        {windowed ? <Text color={theme.muted}>{start > 0 ? `  ↑ ${start} more` : ' '}</Text> : null}
        {targets.slice(start, start + visible).map((t, i) => {
          const selected = start + i === selectedIndex;
          // A named profile shows its mapping, and its extra models show the
          // same name in front so a router's menu reads as one group. An entry
          // keyed by its own model name with no group — the default's
          // auto-models, an ad-hoc /model target — reads best as the bare
          // model, since `x → x` is noise. A profile living on another base
          // URL says so — that's the detail that makes switching to it a
          // different thing than switching models on the default server.
          const offBase = t.kind === 'profile' && t.baseURL !== baseURL;
          const group = t.group ?? (t.name === t.model.toLowerCase() ? null : t.name);
          const label = group ? `${group} → ${t.model}` : t.model;
          // One Text with nested runs (not siblings): on wrap Ink drops the
          // char at a sibling boundary, which would clip a long label.
          return (
            <Text key={start + i} wrap="truncate-end">
              <Text color={selected ? theme.accent : undefined}>{selected ? '› ' : '  '}</Text>
              <Text color={selected ? theme.accent : undefined}>
                {truncateToWidth(label, maxDisplay)}
              </Text>
              {offBase ? <Text color={theme.muted}>{`  @ ${t.baseURL}`}</Text> : null}
              {t.adhoc ? <Text color={theme.muted}>{'  (not in config)'}</Text> : null}
              {t.active ? <Text color={theme.muted}>{'  (current)'}</Text> : null}
            </Text>
          );
        })}
        {windowed ? <Text color={theme.muted}>{below > 0 ? `  ↓ ${below} more` : ' '}</Text> : null}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.muted}>{HINT}</Text>
      </Box>
    </Box>
  );
}
