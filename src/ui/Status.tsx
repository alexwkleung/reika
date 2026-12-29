import { Fragment, useRef } from 'react';
import { Box, Text } from 'ink';
import { supportsHyperlink } from './hyperlinks.js';
import type { Usage } from '../types.js';
import type { PrRef } from './pr.js';
import { theme } from './theme.js';
import {
  backgroundRunningLabel,
  contextFill,
  formatCache,
  formatContext,
  formatTokensPerSecond,
  kFormat,
} from '../display/format.js';

export { formatCache, formatContext };
import { useContentWidth } from './layout.js';
import {
  type Chip,
  FLOATING_GROUP,
  inGroup,
  SEP,
  type Segment,
  packChips,
  packStatus,
  type StatusPack,
} from './statuspack.js';

export type { Chip } from './statuspack.js';

export type StatusProps = {
  model: string;
  // A turn is running: the last chip offers abort instead of exit. The round's phase and timer are
  // the spinner's (Working), not the bar's: a chip that ticks every second moved the bar's rows.
  busy: boolean;
  usage: Usage;
  contextTokens?: number | null;
  contextWindow?: number;
  // The shed ceiling (compactThreshold) when the window is known — what the fill % is measured
  // against, so 100% means "the next request sheds", not "the window is physically full".
  contextUsable?: number;
  cachedTokens?: number;
  // Decode throughput of the last measurable round (#204), from agent/decoderate.ts — the engine's
  // own number where the engine reports one (#536, llama.cpp), our derivation otherwise. Absent
  // until a round generated enough tokens to measure one, and whenever the provider reported no
  // usage and no stats.
  decodeRate?: number;
  // Which PR the checked-out branch is attached to (ui/pr.ts), with its web URL when `gh`
  // reported one. Null until resolved, and whenever there is no open or merged PR to show.
  pr?: PrRef | null;
  autoApprove?: 'safe' | 'bypass';
  // REIKA_UNATTENDED (#526). A standing chip because the mode silently declines: left on by
  // accident during the day, it refuses a command the user would have approved.
  unattended?: boolean;
  // Background tasks the turn still has running (#1174), from backgroundChipCount: 0 during the
  // hold, where the busy label already says "waiting". While the model streams this chip is the
  // only sign a build or a suite is still going.
  backgroundRunning?: number;
  modeTag?: string;
  exitArmed?: boolean;
  // The packing to draw, from `useStatusLayout`. App measures the same packing to budget the live
  // region, and the two have to agree exactly — a bar that drew its own lines while the frame was
  // budgeted for another's would either overflow by a row or waste one. Absent when a bar is
  // rendered on its own (a test), which then packs fresh at the live width with nothing to hold
  // (#948).
  layout?: Chip[][];
};

// The bar's packing for this frame, held where the last one put it (#948). The packing is state,
// not a pure re-fit, because the bar's own text changes every second and a re-fit drops the row it
// has — see `packStatus` for what is held and for how long.
//
// App owns it and hands the lines down, rather than `Status` keeping its own: the row count is part
// of the live region's budget, so the frame has to be measured against the same packing it draws.
// Kept in a ref, so the packing is recomputed as part of the render that reads it and the row count
// can never be a frame behind the rows it describes.
export function useStatusLayout(props: StatusProps, width: number): StatusPack {
  const prev = useRef<StatusPack | null>(null);
  const pack = packStatus(statusChips(props), width, prev.current);
  prev.current = pack;
  return pack;
}

export function Status(props: StatusProps) {
  const width = useContentWidth();
  const lines = props.layout ?? packChips(statusChips(props), width);
  // One <Text> per packed line, chips as nested runs rather than siblings: a row Box of sibling
  // <Text>s hands each its own column when the row overflows, and every chip wraps in place into
  // a stack of two-to-four-character shards (#295). Packing here is what decides where the line
  // breaks; Ink's own wrap only ever sees a line that already fits, except for a single chip
  // wider than the terminal, which it hard-wraps as a last resort.
  return (
    <Box flexDirection="column">
      {lines.map((line, i) => (
        <Text key={i}>
          {line.map((chip, j) => (
            <Fragment key={j}>
              {j > 0 ? <Text color={theme.muted}>{SEP}</Text> : null}
              {chip.map((seg, k) => (
                <Text key={k} color={seg.color} underline={seg.underline}>
                  {seg.text}
                </Text>
              ))}
            </Fragment>
          ))}
        </Text>
      ))}
    </Box>
  );
}

export function statusChips({
  model,
  busy,
  usage,
  contextTokens,
  contextWindow,
  contextUsable,
  cachedTokens,
  decodeRate,
  pr,
  autoApprove,
  unattended,
  backgroundRunning,
  modeTag,
  exitArmed,
}: StatusProps): Chip[] {
  const approx = usage.estimated ? '~' : '';
  const tokens =
    usage.promptTokens > 0 || usage.completionTokens > 0
      ? `${approx}${kFormat(usage.promptTokens)}↑ ${approx}${kFormat(usage.completionTokens)}↓`
      : '';

  // Current context size and how full the window is. The fill % drives the color so a
  // long run that's approaching the limit is visible at a glance.
  const fill = contextFill(contextTokens, contextUsable ?? contextWindow);
  const ctx = formatContext(contextTokens, contextWindow, contextUsable);
  const ctxColor = fill != null && fill >= 0.8 ? theme.warning : theme.muted;
  // Share of the prompt the provider served from cache last call. Absent when the
  // provider doesn't report it.
  const cache = formatCache(cachedTokens, contextTokens);
  // How fast the last measurable round decoded (#204). No color of its own: it is a fact about the
  // engine, not a warning about anything the user should act on.
  const rate = formatTokensPerSecond(decodeRate);
  // Which PR the checked-out branch is attached to, when one exists — the number links out.
  const prChipSegments = prChip(pr);

  // Grouped by how often they are read: what changes how input behaves, then the engine, then how
  // full the context is, then the session's running total and the branch. A wrap falls between
  // groups (statuspack.ts). No sheds or folds: each one has its own scrollback line, and /stats
  // has the totals. No standing key hints either: shift+tab is on the splash and in /help, and
  // ctrl-c's exit asks for a second press, which says so.
  const chips: Chip[] = [];
  if (modeTag) chips.push(inGroup('state', [{ text: modeTag, color: modeColor(modeTag) }]));
  // The approval chip only means something where a tool can ask: chat mode's tools (file
  // reads, fetch, search) ask for no ordinary approval, basic mode has no tools at all (#1474) and
  // shell mode never runs the model, so in those the chip would promise a gate that nothing goes
  // through (#373).
  const gated = modeTag !== 'chat' && modeTag !== 'basic' && modeTag !== 'shell';
  if (autoApprove && gated) {
    chips.push(
      inGroup('state', [
        {
          text: autoApprove === 'bypass' ? 'bypass approvals' : 'auto approve',
          // `safe` is the default, so it takes no colour, only a grey one step above the ambient
          // chips; bypass, where nothing ever asks, is red.
          color: autoApprove === 'bypass' ? theme.error : theme.secondary,
        },
      ]),
    );
  }
  // Not under bypass: nothing prompts there, so there is nothing for unattended to decline.
  if (unattended && autoApprove !== 'bypass' && gated) {
    chips.push(inGroup('state', [{ text: 'unattended', color: theme.autoApprove }]));
  }
  // A task the turn is still running, by either route. Up front with the other "what is happening"
  // chips, so it is read before the ambient numbers, and never under a dialog: it is the fact that
  // stays true while the model streams on.
  if (backgroundRunning && backgroundRunning > 0) {
    chips.push(
      inGroup('state', [{ text: backgroundRunningLabel(backgroundRunning), color: theme.info }]),
    );
  }
  chips.push(inGroup('engine', muted(model)));
  if (rate) chips.push(inGroup('engine', muted(rate)));
  if (ctx) chips.push(inGroup('context', [{ text: ctx, color: ctxColor }]));
  if (cache) chips.push(inGroup('context', muted(cache)));
  if (tokens) chips.push(inGroup('totals', muted(tokens)));
  if (prChipSegments) chips.push(inGroup('pr', prChipSegments));
  if (exitArmed) {
    chips.push(
      inGroup(FLOATING_GROUP, [{ text: 'press ctrl-c again to exit', color: theme.tool }]),
    );
  } else if (busy) {
    chips.push(inGroup(FLOATING_GROUP, [{ text: 'esc to stop', color: theme.muted }]));
  }
  return chips;
}

function muted(text: string): Chip {
  return [{ text, color: theme.muted }];
}

// Soft pastel per mode tag; falls back to muted for anything unexpected.
function modeColor(mode: string): string {
  switch (mode) {
    case 'plan':
      return theme.modePlan;
    case 'vibe':
      return theme.modeVibe;
    case 'minimal':
      return theme.modeMinimal;
    case 'grind':
      return theme.modeGrind;
    case 'chat':
      return theme.modeChat;
    case 'basic':
      return theme.modeBasic;
    case 'shell':
      return theme.modeShell;
    default:
      return theme.modeAgent;
  }
}

// `PR #12` when the branch has an open PR, `PR #12 draft` or `PR #12 merged` when that changes
// what the branch is for, empty when there is none (or we couldn't tell). Merged gets a color of
// its own: it is the one state where the next commit on this branch goes nowhere. The
// number is the click target, the `PR` label is not, so the chip comes in two segments — and the
// separating space rides on the *label*, not the number: a segment's underline runs the whole
// width of the segment it is on, so a leading space inside the number would draw a column of
// underline before the `#` and open a clickable gap ahead of it.
//
// `links` is the OSC 8 gate, injected so the plain-text branch is testable where stdout is a pipe
// (the same function-form check markdown.ts's renderLink makes, and for the same reason: it re-reads
// the environment, so FORCE_HYPERLINK reaches it). Where the terminal takes hyperlinks the number
// is an underlined `theme.link` run that opens the PR; where it doesn't, or where `gh` never gave
// us a URL, the plain number keeps a link hue and no underline — the underline is the one cue that
// says "this clicks", and it stays off exactly when there is nothing to click.
export function prChip(
  pr?: PrRef | null,
  links: boolean = supportsHyperlink(process.stdout),
): Chip | null {
  const number = pr?.number;
  if (number == null || number <= 0) return null;
  const label: Segment = { text: 'PR ', color: theme.secondary };
  const shown = `#${number}`;
  const url = pr?.url;
  // Outside the link, or the underline would run under the word and past the click target.
  const suffix: Chip = pr?.state
    ? [
        {
          text: ` ${pr.state}`,
          color: pr.state === 'merged' ? theme.prMerged : theme.secondary,
        },
      ]
    : [];
  if (url && links) {
    return [
      label,
      { text: `\x1b]8;;${url}\x07${shown}\x1b]8;;\x07`, color: theme.link, underline: true },
      ...suffix,
    ];
  }
  return [label, { text: shown, color: url ? theme.link : theme.secondary }, ...suffix];
}
