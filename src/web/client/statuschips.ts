import {
  backgroundRunningLabel,
  contextFill,
  formatCache,
  formatContext,
  formatTokensPerSecond,
  kFormat,
} from '../../display/format.js';
import type { WireState } from '../protocol.js';
import type { StreamStatus } from './eventstream.js';

// The quiet strip under the input box (direction B), built from the TUI status bar's helpers. The
// mode and model are the box's pills now, and whether a turn runs is the Stop button, so neither is
// repeated here; `turn N` was dropped with B. Each item is typed, so the strip can draw a meter.

export type StripItem =
  | { kind: 'tag'; text: string; tone: 'auto-approve' | 'unattended' | 'bypass' }
  // `fill` is null with no window known: the count is shown with no bar to fill.
  | { kind: 'meter'; fill: number | null; text: string; title: string; warn: boolean }
  | { kind: 'stat'; text: string; title: string }
  | { kind: 'alert'; text: string }
  // The branch's PR, as the TUI's chip: `PR #12`, plus `draft` or `merged` when that changes what
  // the branch means. `url` only when it is a GitHub page link.
  | { kind: 'pr'; number: number; url: string | null; state: 'draft' | 'merged' | null };

// `/Users/a/very/long/path` → `/Users/a/…/path`: both ends say where you are.
export function shortenMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - (keep - head))}`;
}

// The TUI's warning point on its gauge.
const CONTEXT_WARN_FILL = 0.8;

export function statusStrip(
  s: WireState,
  stream: StreamStatus | null,
  // Background tasks the turn still has running (#1174), from backgroundChipCount — 0 during the
  // hold, where the busy label already says it. The strip's state is the session's and a task's
  // life is the turn's, so the live turn passes it in rather than it being read off `s`.
  backgroundRunning = 0,
): StripItem[] {
  const items: StripItem[] = [];
  // Where a tool can ask, as in the TUI: chat's tools never prompt, basic has no tools (#1474),
  // and shell never runs the model.
  const gated = s.mode !== 'chat' && s.mode !== 'basic' && s.mode !== 'shell';
  if (gated && s.autoApprove === 'bypass') {
    items.push({ kind: 'tag', text: 'bypass approvals', tone: 'bypass' });
  } else if (gated && s.autoApprove === 'safe') {
    items.push({ kind: 'tag', text: 'auto approve', tone: 'auto-approve' });
  }
  if (gated && s.unattended && s.autoApprove !== 'bypass') {
    items.push({ kind: 'tag', text: 'unattended', tone: 'unattended' });
  }
  // The TUI's chip, in the same place: up front, so a build still running is read before the
  // ambient numbers, and present while the model streams, when the busy label cannot say it.
  if (backgroundRunning > 0) {
    items.push({
      kind: 'stat',
      text: backgroundRunningLabel(backgroundRunning),
      title: 'Background tasks still running this turn',
    });
  }

  // The TUI's order (Status.tsx): the engine's rate, how full the context is and its cache share,
  // then the session's totals and the branch. The model is the input box's pill.
  const rate = formatTokensPerSecond(s.decodeRate ?? undefined);
  if (rate) items.push({ kind: 'stat', text: rate, title: 'Decode speed' });

  // Against the usable limit, as the TUI's gauge is: history is shed there, so a share of the raw
  // window tops out short of 100% and its warning never fired (#1001). The raw window stays in the
  // tooltip, and is the ceiling only for a server that does not send the limit.
  const contextTokens = s.lastUsage?.promptTokens ?? s.estimatedContext ?? 0;
  const window = s.contextWindow ?? undefined;
  if (window) {
    const usable = s.contextUsable ?? undefined;
    const ceiling = usable ?? window;
    const fill = contextFill(contextTokens, ceiling) ?? 0;
    const pct = Math.round(fill * 100);
    // The TUI's numbers, `20k/23k (85%)`, without the word `context`: the bar beside it says that. The raw
    // window is in the title.
    items.push({
      kind: 'meter',
      fill: Math.min(1, fill),
      text: `${kFormat(contextTokens)}/${kFormat(ceiling)} (${pct}%)`,
      title: usable
        ? `${kFormat(contextTokens)} of a ${kFormat(window)} window. Older history is shed at ${kFormat(usable)} to leave room for the reply.`
        : `${kFormat(contextTokens)} of a ${kFormat(window)} window.`,
      warn: fill >= CONTEXT_WARN_FILL,
    });
  } else if (contextTokens > 0) {
    const text = formatContext(contextTokens);
    items.push({
      kind: 'meter',
      fill: null,
      text,
      title: `${text} (no context window known)`,
      warn: false,
    });
  }

  const cached = s.lastUsage?.cachedTokens;
  if (cached != null && contextTokens > 0) {
    items.push({
      kind: 'stat',
      text: formatCache(cached, contextTokens),
      title: `${kFormat(cached)} of the last prompt's ${kFormat(contextTokens)} tokens came from the provider's cache`,
    });
  }
  const approx = s.usage.estimated ? '~' : '';
  if (s.usage.promptTokens > 0 || s.usage.completionTokens > 0) {
    items.push({
      kind: 'stat',
      text: `${approx}${kFormat(s.usage.promptTokens)} ↑ ${approx}${kFormat(s.usage.completionTokens)} ↓`,
      title: 'Tokens sent and received this session',
    });
  }
  if (s.pr) {
    const url = s.pr.url && s.pr.url.startsWith('https://') ? s.pr.url : null;
    items.push({ kind: 'pr', number: s.pr.number, url, state: s.pr.state ?? null });
  }
  if (stream && stream !== 'open') items.push({ kind: 'alert', text: stream });
  return items;
}
