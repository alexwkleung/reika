import type {
  ApprovalAnswer,
  ApprovalRequest,
  AutoApproveMode,
  Config,
  ToolContext,
} from './types.js';
import { toolLabel } from './display/format.js';

// Whether an approval request runs without asking. The one rule both front-ends share (#52):
// `safe` approves anything the danger scan didn't flag, `off` approves nothing, and `bypass`
// never gets here — a caller in that mode passes no `requestApproval` at all, so the tools skip
// the gate entirely. What a `false` means is the caller's: the TUI opens the prompt, headless
// declines, since there is no one to ask.
export function autoApproves(mode: AutoApproveMode, req: ApprovalRequest): boolean {
  if (mode !== 'safe') return false;
  return !req.warnings || req.warnings.length === 0;
}

// Whether the env var decided the mode: an explicit `safe`/`bypass` shadows the session toggle.
// An explicit `off` does not — the "Always (this session)" choice on a prompt must still be able
// to lift it, exactly as it could before `safe` became the unset default.
export function autoApproveForced(
  config: Pick<Config, 'autoApprove' | 'autoApproveExplicit'>,
): boolean {
  return config.autoApproveExplicit === true && config.autoApprove !== 'off';
}

// The mode the TUI runs under: forced env, else the session toggle, else the config's own
// default. `session` is null until the user toggles it, so a default `safe` stays `safe` and an
// explicit `off` stays `off` without either being copied into React state at load time.
export function effectiveAutoApprove(
  config: Pick<Config, 'autoApprove' | 'autoApproveExplicit'> | null,
  session: boolean | null,
): AutoApproveMode {
  if (!config) return 'off';
  if (autoApproveForced(config)) return config.autoApprove;
  const on = session ?? config.autoApprove === 'safe';
  return on ? 'safe' : 'off';
}

// What a tool reports when its approval came back false. `target` is the tail the summary always
// carried (`: <command>`, ` for <path>`), so the attended wording is unchanged. Unattended (#526)
// the decline is nobody's answer, and saying "by user" makes a model stop or ask again; the
// wording steers it to go on without the step and leave it for the human.
export function declineSummary(
  action: string,
  target: string,
  ctx: Pick<ToolContext, 'unattended'>,
): string {
  if (!ctx.unattended) return `${action} declined by user${target}`;
  return `${action} not run${target} — unattended session, nobody to approve it. Carry on without it, or leave it for the user in your final reply.`;
}

// A decline the user explained. A bare "declined by user" leaves a small model guessing what to do
// next, and the guess is often the same call again; the reason turns the dead end into the next
// instruction. The quote rides the summary, the part that survives aging and the user sees on the row.
export function withDeclineFeedback(summary: string, feedback: string): string {
  return `${summary}\nThe user wrote: "${feedback}"`;
}

// The end-of-turn roll-up of what an unattended turn declined (#526). Built from the approval
// requests themselves, so it is complete by construction — a model asked to recall its declines
// could drop one or invent one. Null when nothing was declined.
export function formatUnattendedDeclines(reqs: ApprovalRequest[]): string | null {
  if (reqs.length === 0) return null;
  const lines = reqs.map(r => {
    // A fetch's subject is its host; the URL is the preview, and the URL is what was declined.
    const what =
      r.tool === 'bash' || r.tool === 'fetch_url' ? (r.preview.split('\n')[0] ?? '') : r.subject;
    // `toolLabel`, like the approval dialog: `r.tool` is a wire name (`mcp__srv__tool`), and this
    // list is read by the user (#265).
    return `  ${toolLabel(r.tool)}: ${what}`;
  });
  const n = reqs.length === 1 ? '1 action' : `${reqs.length} actions`;
  return [`Declined while unattended — ${n} left for you:`, ...lines].join('\n');
}

// How an approval was settled: the key pressed, a web tab, or no dialog at all.
export type ApprovalVia =
  | 'enter'
  | 'y'
  | 'n'
  | 'typed'
  | 'ctrl-c'
  | 'web'
  | 'auto'
  | 'unattended'
  | 'unknown';

// The debug line that says whether a dialog opened and what answered it. `waited` is there only
// when one did. Never the command or the typed reason: the log gets pasted into issues.
export function formatApproval(outcome: {
  request: ApprovalRequest;
  mode: AutoApproveMode;
  answer: ApprovalAnswer;
  via: ApprovalVia;
  always?: boolean;
  waitedMs?: number;
}): string {
  const { request, mode, answer, via, always, waitedMs } = outcome;
  const settled =
    typeof answer === 'object'
      ? 'declined-with-reason'
      : answer
        ? always
          ? 'approved-always'
          : 'approved'
        : 'declined';
  return [
    `approval tool=${request.tool} mode=${mode} warnings=${request.warnings?.length ?? 0}`,
    `answer=${settled} via=${via}`,
    ...(waitedMs === undefined ? [] : [`waited=${waitedMs}ms`]),
  ].join(' ');
}
