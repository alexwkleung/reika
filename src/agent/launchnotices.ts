import type { Config, Message, Mode } from '../types.js';
import { sandboxWritePathsNotice } from '../tools/_sandboxpaths.js';

// What the session found at boot that the user has to see, in the session's own words.
export type LaunchFacts = {
  // The model the session opened on.
  model: string;
  limitsNotice?: string;
  windowNotice?: string;
  budgetWarning?: string;
  offline: boolean;
  searchNotice?: string;
  mcpNotices: string[];
};

const OFFLINE_NOTICE =
  'No network — search and fetch_url tools are off for this session. Restart Reika once you are back online to get them back.';

type LaunchConfig = Pick<Config, 'modeModelErrors' | 'envNumberErrors' | 'projectEnvNotice'> &
  Partial<Pick<Config, 'sandbox' | 'sandboxWritePaths' | 'sandboxWritePathErrors'>>;

// The extra sandbox-writable paths (#1135), said at launch because they widen what an unprompted
// command may change. Nothing when the sandbox is off or not on this platform: the paths then
// widen nothing, and a line about them would claim a sandbox that is not there.
export function sandboxWritePathLines(
  config: LaunchConfig,
  platform: NodeJS.Platform = process.platform,
): { content: string; tone: 'info' | 'warn'; emphasis?: 'lead' }[] {
  if (config.sandbox === false || platform !== 'darwin') return [];
  const lines: { content: string; tone: 'info' | 'warn'; emphasis?: 'lead' }[] = [];
  if (config.sandboxWritePaths?.length) {
    // `emphasis: 'lead'` tints the "Sandbox:" label in the info color and leaves the rest muted,
    // so a widened sandbox reads as a signal rather than one more grey line. The skipped-entry line
    // below gets the same shape without asking: a warn notice defaults to 'lead'.
    lines.push({
      content: sandboxWritePathsNotice(config.sandboxWritePaths),
      tone: 'info',
      emphasis: 'lead',
    });
  }
  for (const error of config.sandboxWritePathErrors ?? [])
    lines.push({ content: error, tone: 'warn' });
  return lines;
}

// A profile named after its own model — the auto-profiles REIKA_MODEL's extra entries make, where
// the key is the lowercased model — would otherwise read `profile 'x' (x)`: the name already says
// the model, so the parenthetical is dropped rather than repeated.
function profileLabel(profile: string, model: string): string {
  const same = profile.toLowerCase() === model.toLowerCase();
  return same ? `profile '${profile}'` : `profile '${profile}' (${model})`;
}

// The lines a front end prints under the splash, in order. Every one is `skipAutosave`: they
// describe this launch, and a resume would replay and stack them.
export function buildLaunchNotices(input: {
  facts: LaunchFacts;
  config: LaunchConfig;
  mode: Mode;
  defaultMode: Mode;
  profile: string;
}): Message[] {
  const { facts, config, mode, defaultMode, profile } = input;
  const notices: Message[] = [];
  const say = (content: string, tone?: 'info' | 'warn', emphasis?: 'line' | 'lead'): void => {
    notices.push({
      role: 'system',
      content,
      ...(tone ? { tone } : {}),
      ...(emphasis ? { emphasis } : {}),
      skipAutosave: true,
    });
  };
  // Opening somewhere other than where the env alone would put the session is a fact the user has
  // to see — a plan-mode start answers a task with a plan, not edits — so it gets a persistent
  // line, not just the status-bar tag.
  const resumed = [
    ...(mode !== defaultMode ? [`${mode} mode`] : []),
    ...(profile !== 'default' ? [profileLabel(profile, facts.model)] : []),
  ];
  if (resumed.length > 0) say(`Resumed ${resumed.join(' and ')} from the last session.`);
  if (facts.limitsNotice) say(facts.limitsNotice);
  if (facts.windowNotice) say(facts.windowNotice, 'warn');
  // A window/reserve split that leaves too little room degrades silently — reads truncated every
  // round, the model re-reading the same file (#262).
  if (facts.budgetWarning) say(facts.budgetWarning, 'warn');
  if (facts.offline) say(OFFLINE_NOTICE, 'warn');
  if (facts.searchNotice) say(facts.searchNotice, 'info');
  // A REIKA_MODE_MODELS entry that named nothing the config has (#616): the mode keeps the
  // session's model, which reads as the feature not working unless the typo is named.
  for (const problem of config.modeModelErrors ?? []) say(problem, 'warn');
  for (const problem of config.envNumberErrors ?? []) say(problem, 'warn');
  if (config.projectEnvNotice) say(config.projectEnvNotice, 'warn');
  for (const line of sandboxWritePathLines(config)) say(line.content, line.tone, line.emphasis);
  // The healthy MCP summary is the only good news (#265). Keying on the failure wording instead
  // would miss `REIKA_MCP_SERVERS: …`, the case where no server started at all. `'lead'` tints the
  // "MCP:" label in the info color so the label reads like the Sandbox line above it; the warn
  // lines already get their lead by default.
  for (const notice of facts.mcpNotices) {
    const healthy = notice.startsWith('MCP: ');
    say(notice, healthy ? 'info' : 'warn', healthy ? 'lead' : undefined);
  }
  return notices;
}
