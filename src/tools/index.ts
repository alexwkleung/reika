import type { Config, Tool } from '../types.js';
import { imageReadTool, pdfFigureReadTool, readTool } from './read.js';
import { figureReader } from '../ocr/select.js';
import { listTool } from './list.js';
import { grepTool } from './grep.js';
import { globTool } from './glob.js';
import { editTool, positionalEditTool } from './edit.js';
import { positionalEditsEnabled } from './_lineref.js';
import { writeTool } from './write.js';
import { bashTool, grindBashTool, minimalBashTool, readOnlyBashTool } from './bash.js';
import { parallelSubagentTool, subagentTool } from './subagent.js';
import { canRunSubagentsInParallel } from '../agent/parallelsubagents.js';
import { backgroundTaskEnabled, backgroundTaskTool, stopBackgroundTaskTool } from './background.js';
import { askUserTool } from './ask.js';
import { fetchUrlTool } from './fetch.js';
import { createSearchTool } from './search.js';
import { SearxngProvider } from '../search/searxng.js';
import { CdpSearchProvider, type CdpProviderOptions } from '../search/cdp.js';
import { platform } from 'node:os';
import { ChromeHost, findChrome } from '../search/_chrome.js';
import type { SearchProvider } from '../search/types.js';

// `offline` (#392): the machine has no route out (tools/_net.ts `isOffline`), so neither web
// tool goes in the list — a tool the model can see is a tool it will call, and every call would
// fail. Decided once at startup and held for the session on purpose: the tool list is part of the
// round-0 prefix, and changing it mid-session throws away the KV cache (#69/#81). The caller
// prints the reason to the scrollback so a missing `search` is not a mystery.
// `subagentBaseURL`: where the session's subagents run as it starts. Held for the session too, so a
// `/model` switch moves whether a round runs in parallel but never the description.
export type ToolListOptions = { offline?: boolean; subagentBaseURL?: string };

export function defaultTools(config?: Config, opts: ToolListOptions = {}): Tool[] {
  const tools: Tool[] = [
    readToolFor(config),
    listTool,
    grepTool,
    globTool,
    editToolForSession(),
    writeTool,
    bashTool,
    opts.subagentBaseURL !== undefined && canRunSubagentsInParallel(opts.subagentBaseURL)
      ? parallelSubagentTool
      : subagentTool,
    ...webTools(config, opts),
  ];
  if (askEnabled()) tools.push(askUserTool);
  // Agent mode and grind (#1174): plan mode cannot mutate, and minimal is a fixed work surface whose
  // runs are what is being measured. Grind is not — its step 5 runs the suite, the slow command this
  // tool exists for, so it carries the tool exactly as agent mode does. Its stop (#1520) goes with
  // it and never without it: the pair is one capability, and the ledger names the stop only where
  // the tool is in the list.
  if (backgroundTaskEnabled()) tools.push(backgroundTaskTool, stopBackgroundTaskTool);
  return tools;
}

// The image-reading `read` only with a vision model to read with. REIKA_VISION_MODEL is session-wide
// (not per profile), like this list, so the round-0 prefix cannot change under a `/model` switch.
function readToolFor(config: Config | undefined): Tool {
  if (!config?.visionModel) return readTool;
  return (figureReader(config)?.budget.max ?? 0) > 0 ? pdfFigureReadTool : imageReadTool;
}

// #1132: the positional variant only under REIKA_EDIT_POSITION=1, so with it off the tool list in
// the round-0 prefix is byte-identical.
function editToolForSession(): Tool {
  return positionalEditsEnabled() ? positionalEditTool : editTool;
}

// The web pair. `fetch_url` is unconditional, unlike `search`: fetching a known URL needs no
// provider or credential, and the harness itself puts URLs in front of the model (pasted-link
// expansion, URL grounding) that it must be able to follow up on. Gating it behind the search
// provider left a reika without SearXNG unable to read a link the user had just handed it.
function webTools(config: Config | undefined, opts: ToolListOptions): Tool[] {
  if (opts.offline) return [];
  const tools: Tool[] = [fetchUrlTool];
  const search = makeSearchProvider(config);
  if (search) tools.push(createSearchTool(search));
  return tools;
}

// On by default (#198), off with REIKA_ASK=0 — the polarity every other default-on switch uses
// (cf. `pasteFetch`). Kept switchable rather than hardcoded for a specific reason beyond
// convention: this tool's whole effect is to PREVENT the failure it was built for, so the baseline
// arm of any measurement of that failure needs a build without it. The agent prompt's rule 7 keys
// off the tool list (prompt.ts `canAsk`), so it disappears on its own when this is off and the two
// arms differ by exactly one variable. Read per call, not at module load, so toggling it doesn't
// need a restart.
function askEnabled(): boolean {
  return process.env.REIKA_ASK !== '0';
}

// EXPERIMENT (plan mode): read-only exploration tools. No edit/write/subagent — so a model in plan
// mode structurally cannot mutate the repo. The only failure mode left is over-exploration, which the
// ledger + convergence nudge target.
//
// `readOnlyBashTool` (#109) is the shell, narrowed to commands `isProvablyReadOnly` can PROVE
// read-only. ON by default since 2026-09-18: plan mode is agent mode minus mutation, and a pipeline
// (`grep … | head`, `find`, `wc -l`) is inspection the four dedicated tools cannot express. The
// guarantee is unchanged in kind — plan mode still cannot mutate the repo — but it is enforced by
// a classifier rather than by the tool's absence, which is why `REIKA_PLAN_BASH=0` can still take
// it back out on its own. Read per call, not at module load, so toggling it doesn't need a restart.
//
// The web pair (#290) is in the list on the same argument: exploring a codebase is the mode's job,
// but a plan can turn on something the repo cannot settle — a library's docs, an API's shape, the
// issue the plan answers — and grounding that is the read-only affordance `read` is, one hop out.
// Same gating as agent mode, for the same reasons: `fetch_url` unconditionally, `search` only when a
// provider is configured (`makeSearchProvider`), and neither when the machine has no route out
// (#392). Given at session start, not per turn — the list is part of the round-0 prefix.
export function planTools(config?: Config, opts: ToolListOptions = {}): Tool[] {
  const tools = [readToolFor(config), listTool, grepTool, globTool];
  // `ask_user` belongs here as much as in agent mode: plan mode is where an ambiguity should surface,
  // before any code is written, and the tool touches nothing in the repo. It is also outside the
  // withdrawal set (LOOP_WITHDRAW_TOOLS) on purpose — a model that has been told to stop exploring
  // still needs a way to say what it cannot decide. The plan prompt names it (rule 5, #272), keyed
  // off this list through `canAsk` exactly as the agent prompt's rule 7 is, so REIKA_ASK=0 removes
  // the tool and the rule together in both modes.
  if (askEnabled()) tools.push(askUserTool);
  if (process.env.REIKA_PLAN_BASH !== '0') tools.push(readOnlyBashTool);
  tools.push(...webTools(config, opts));
  return tools;
}

// Minimal mode (#391): the shell, and nothing else. For setups where the upfront context load and
// its prefill are the cost that matters — SSD-streamed models that are beefy but absurdly slow —
// and for testing the harness against a model with no project information to lean on.
//
// No web tools even when a provider is configured: the mode's premise is that the model works from
// what the shell shows it, and `search` is the one tool whose results are neither the repo nor
// anything the harness can ground. `fetch_url` goes with it rather than staying unconditional as it
// does in agent mode, since the two affordances that put URLs in front of the model here
// (pasted-link expansion, URL grounding) are prompt-level and unaffected.
//
// `ask_user` stays, on the same reasoning it stays in plan mode: it loads no context, touches
// nothing, and costs one tool definition, and the prompt's permission rule is keyed to its presence
// through `canAsk` — so REIKA_ASK=0 removes the tool and the rule together here too. "Bash only"
// is about the work surface, not a literal count of one.
export function minimalTools(): Tool[] {
  const tools: Tool[] = [minimalBashTool];
  if (askEnabled()) tools.push(askUserTool);
  return tools;
}

// Grind mode (#556): the shell plus read and edit. The work surface is bash — the
// steps grind asks for (run the tests, write and run an edge-case check, review the diff) are all
// commands. read and edit stay because their gutter contract and exact-match failures are what the
// harness's edit machinery (read-first gate, edit-recovery grounding) is built on; editing through
// heredocs would add a failure class unrelated to the procedure being measured. No write (a new
// file is a heredoc), no subagent (the procedure is the model's own).
//
// The web pair is in, on plan mode's #290 argument (#589): "prove it, don't guess" covers a
// library's API shape as much as the repo, and without the tools the only road out is `curl`,
// which prompts on every call under `safe` and is denied the network under `bypass` or unattended
// — the long unattended grind is exactly where the model would be left guessing. Same gating as
// agent and plan mode.
//
// `background_task` is in on the same argument: step 5 is "run the existing tests", and that is the
// slow command the tool exists for. Grind is the longest-running turn shape, so blocking a round on
// a full suite costs it more than it costs agent mode. Gated like agent mode's copy, and the same
// reasoning extends to REIKA_BACKGROUND_AUTO in `runTurn`, which needs no tool in the list.
export function grindTools(config?: Config, opts: ToolListOptions = {}): Tool[] {
  const tools: Tool[] = [readToolFor(config), editToolForSession(), grindBashTool];
  if (askEnabled()) tools.push(askUserTool);
  tools.push(...webTools(config, opts));
  if (backgroundTaskEnabled()) tools.push(backgroundTaskTool, stopBackgroundTaskTool);
  return tools;
}

// Chat mode (#1210): look things up, in the user's files or on the web, and change nothing. `read`
// also makes a long fetched page reachable past the cap, since fetch_url names its saved copy only
// to a model that has it (#377). No bash, unlike plan mode: the four tools cover a folder of notes.
export function chatTools(config?: Config, opts: ToolListOptions = {}): Tool[] {
  return [readToolFor(config), listTool, grepTool, globTool, ...webTools(config, opts)];
}

// Basic mode (#1474): plain conversation, and NOTHING else — not even `ask_user`, whose dialog
// would be a tool call in a request that has none. The empty list IS the mode: no tool definitions
// in the request, so no tokens spent on them and no chance of a needless call. What a model can be
// pointed at is read off this list (`promptGates`), so every agent-prompt clause gated on a tool
// drops out on its own.
export function basicTools(): Tool[] {
  return [];
}

// The settings `chooseSearchBackend` and `makeSearchProvider` read, rather than all of `Config`:
// `reika search` (#1427) has no model and so no config, and picks a provider by the same rule.
export type SearchConfig = Pick<Config, 'searxngUrl' | 'cdpSearch' | 'cdpPort'>;

export type SearchBackend = 'cdp' | 'searxng';
export type SearchChoice = {
  backend: SearchBackend | undefined;
  // Why CDP was picked: the user asked for it, or a browser was found. Worded differently in the
  // notice, since "found automatically" is the case a user did not configure.
  cdpVia?: 'flag' | 'detected';
  // SearXNG is configured but CDP outranks it — the one case the user must be told about.
  searxngShadowed: boolean;
};
export type SearchProbe = { platform: NodeJS.Platform; hasChrome: () => boolean };

const systemProbe: SearchProbe = {
  platform: platform(),
  hasChrome: () => findChrome() !== undefined,
};

// Exported for the precedence test: which provider wins when both are configured is a rule, and a
// rule stated only in a comment is one refactor away from silently inverting.
//
// Both providers are local-first — no third-party tool-use APIs, no credentials. CDP wins whenever
// it is chosen (#235): SearXNG reaches engines as a bare HTTP client and gets CAPTCHA'd for it,
// where a real browser on a persistent profile keeps being served. Auto-detection is macOS-only
// because only there does the launch stay out of sight (`open -g -na`); elsewhere a Chrome window
// would pop up and take focus on a search nobody opted into. Detection is an access check on a few
// fixed paths — nothing launches until the first search.
export function chooseSearchBackend(
  config?: SearchConfig,
  probe: SearchProbe = systemProbe,
): SearchChoice {
  const mode = config?.cdpSearch ?? 'off';
  const cdpVia =
    mode === 'on'
      ? 'flag'
      : mode === 'auto' && probe.platform === 'darwin' && probe.hasChrome()
        ? 'detected'
        : undefined;
  const searxng = Boolean(config?.searxngUrl);
  if (cdpVia) return { backend: 'cdp', cdpVia, searxngShadowed: searxng };
  return { backend: searxng ? 'searxng' : undefined, searxngShadowed: false };
}

export function makeSearchProvider(
  config?: SearchConfig,
  probe: SearchProbe = systemProbe,
  cdp: CdpProviderOptions = {},
): SearchProvider | undefined {
  const { backend } = chooseSearchBackend(config, probe);
  if (backend === 'cdp')
    return new CdpSearchProvider(new ChromeHost({ port: config?.cdpPort }), cdp);
  if (backend === 'searxng' && config?.searxngUrl) return new SearxngProvider(config.searxngUrl);
  return undefined;
}

// The startup receipt when both providers are configured: a SearXNG URL the user set that silently
// goes unused reads as SearXNG being broken. Every session, not once — it describes a standing
// config the user can resolve in one line.
export function searchPrecedenceNotice(choice: SearchChoice): string | undefined {
  if (!choice.searxngShadowed) return undefined;
  const how = choice.cdpVia === 'detected' ? 'Chrome, found automatically' : 'Chrome';
  return `Web search uses ${how} (CDP), which takes precedence over REIKA_SEARXNG_URL. Set REIKA_CDP_SEARCH=0 to search through SearXNG instead.`;
}
