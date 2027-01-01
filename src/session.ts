import { assertRawConfig, loadConfig, resolveProfile, withProbedLimits } from './config.js';
import { ensureNoteSlot } from './provider/noteslot.js';
import { debugLog, formatEndpointLine } from './debug.js';
import { repoMapBudgetFor } from './context/repomap.js';
import {
  needsLimitsProbe,
  probeModelLimits,
  type ModelLimitsProbe,
} from './provider/modellimits.js';
import {
  bootstrap,
  instructionsBudgetFor,
  refitInstructions,
  refitRepoMap,
} from './context/bootstrap.js';
import {
  basicTools,
  chatTools,
  chooseSearchBackend,
  defaultTools,
  minimalTools,
  grindTools,
  planTools,
  searchPrecedenceNotice,
} from './tools/index.js';
import { isOffline } from './tools/_net.js';
import { connectMcpServers, type McpRuntime } from './mcp/manager.js';
import { PayloadStore } from './store/payloads.js';
import { runTurn, type ShrinkCounts } from './agent/loop.js';
import { PrefixTrace } from './agent/prefixtrace.js';
import type { NativeImage } from './agent/attachments.js';
import { GenReserve, withGenReserve } from './agent/genreserve.js';
import { detectIdentity, setIdentity } from './ui/identity.js';
import { setDisplayRoot } from './ui/paths.js';
import { kFormat } from './display/format.js';
import { planWritten } from './ui/commands.js';
import {
  isBasicPrompt,
  isMinimalPrompt,
  isGrindPrompt,
  turnPromptMode,
  turnRefines,
  turnTools,
} from './agent/modes.js';
import { buildImplementPrompt } from './agent/turncommands.js';
import { VIBE_IMPLEMENT_DISPLAY } from './store/sessions.js';
import type {
  Config,
  ContextBundle,
  Message,
  Mode,
  Profile,
  RawConfig,
  ResolvedConfig,
  Side,
  Tool,
  Usage,
} from './types.js';

// One session: boot plus the state a turn hands the next (#403). The loop was never UI-coupled, but
// "a session" was — each consumer booted its own and threaded calibration, rates and shrink counts
// by hand, and the copies drifted (the eval runner never probed the window, so it measured a
// configuration no TUI session runs). App, headless and the eval runner all drive this; slash
// commands, the scrollback and every dialog stay with the front end that draws them.

type RunTurnOptions = Parameters<typeof runTurn>[0];

// The loop's live callbacks, passed through as-is. The ones that feed threaded state (usage, shrink,
// calibration, rates) are wrapped so the session records them first and the consumer still hears.
export type SessionEvents = Partial<
  Pick<
    RunTurnOptions,
    | 'onMessage'
    | 'onContentDelta'
    | 'onReasoningDelta'
    | 'onPromptProgress'
    | 'onToolCallProgress'
    | 'onRateLimitWait'
    | 'onStreamStall'
    | 'onPhase'
    | 'onSubagent'
    | 'onSubagentRows'
    | 'onCompactionNote'
    | 'onTypecheck'
    | 'onRecovering'
    | 'onBackgroundWait'
    | 'onBackgroundRunning'
    | 'onBackground'
    | 'onReasoningStatus'
    | 'onReasoningReset'
    | 'onUsage'
    | 'onLiveUsage'
    | 'onContextEstimate'
    | 'onShrink'
    | 'onCalibration'
    | 'onPrefillRate'
    | 'onDecodeRate'
    | 'onToolProgress'
    | 'onToolStart'
    | 'onPlanProgress'
  >
>;

export type SessionOptions = {
  cwd: string;
  // Defaults to loadConfig(). Unresolved: pick the profile with `profile` (#832).
  config?: RawConfig;
  profile?: string;
  // False when nobody can answer: a model that sees ask_user calls it and stalls, so it is not
  // offered at all, and the loop reads canAsk from the tool list so the prompt agrees.
  canAsk?: boolean;
  requestApproval?: RunTurnOptions['requestApproval'];
  requestQuestion?: RunTurnOptions['requestQuestion'];
  events?: SessionEvents;
};

export type ToolLists = {
  agent: Tool[];
  plan: Tool[];
  chat: Tool[];
  basic: Tool[];
  minimal: Tool[];
  grind: Tool[];
};

export type SubmitOptions = {
  mode: Mode;
  // What the user prompt is recorded as when it differs from what it runs as: /implement typed in
  // vibe mode runs an agent turn but belongs to the vibe session. Vibe itself records as vibe.
  recordAs?: Mode;
  // What the user bubble shows when it differs from the model text (a skill body, a mention).
  display?: string;
  skill?: string;
  // Images the model is shown directly on a native-vision profile, for the first turn only: vibe's
  // implement phase gets none, since by then the image is history's note, not live bytes.
  nativeImages?: NativeImage[];
  // Pasted links the user declined in the confirm dialog (#1307): the turn's fetch_url refuses
  // them, instead of treating them as sourced because they came from the user's own prompt.
  declinedUrls?: string[];
  // Overrides the mode's tool list: an eval fixture runs plan tools under the agent prompt.
  tools?: Tool[];
  // `/compact` (issue #481): a harness-driven compaction — compaction-note round + fold — with no
  // user turn and no reply. The fold joins the same session-cumulative counters the automatic
  // shrink events advance, so the two paths stay in sync regardless of which fired last.
  manualCompact?: boolean;
  // Eval-only (evals/nudge-resume.ts): resume a turn at a truncation carry. See RunTurn's resumeCarry.
  resumeCarry?: string[];
  signal?: AbortSignal;
  // Per-submit over the session's own, for a front end whose handlers close over render state.
  events?: SessionEvents;
  requestApproval?: RunTurnOptions['requestApproval'];
  requestQuestion?: RunTurnOptions['requestQuestion'];
  isUnattended?: RunTurnOptions['isUnattended'];
  // Brackets each loop turn the submit runs (vibe runs two), for a front end that owns per-turn
  // state. A start that returns a signal aborts that turn alone; otherwise `signal` covers all.
  onTurnStart?: () => AbortSignal | void;
  onTurnEnd?: () => void;
  // Given, a failed turn is reported here and the submit carries on as if the turn had ended —
  // which for vibe means no written plan, so no implementation. Absent, the failure throws.
  onTurnError?: (error: Error) => void;
};

// What a front end renders from: changes whenever the profile, the config or the bundle does.
export type SessionSnapshot = {
  // Unresolved: every profile, with `profile` naming the active one.
  config: Config;
  profile: string;
  bundle: ContextBundle;
};

export type Session = {
  readonly bundle: ContextBundle;
  // The active profile resolved onto the config — what a turn runs with.
  readonly config: ResolvedConfig;
  readonly profile: string;
  readonly offline: boolean;
  // Which search provider won when both are configured; undefined otherwise, or when offline.
  readonly searchNotice: string | undefined;
  // What the startup probe learned, worded for the user; undefined when it found nothing.
  readonly limitsNotice: string | undefined;
  // A warning when the server answered and no window could be found anywhere.
  readonly windowNotice: string | undefined;
  // MCP servers' connections and what they offer (#265). Closed by the front end on exit; empty
  // when nothing is configured.
  readonly mcp: McpRuntime;
  // Startup lines about MCP — what connected, what failed, and any config error — for the front end
  // to print once. Not in the model's context: it describes the harness, not the task.
  readonly mcpNotices: string[];
  readonly lists: ToolLists;
  // Model-facing history of the active side: the loop appends and folds it in place, and the fold
  // must survive to the next turn (#183).
  readonly history: Message[];
  // Everything the turns emitted since the last reset, in order — what a transcript saves.
  readonly transcript: Message[];
  readonly totals: Usage;
  readonly lastUsage: Usage | undefined;
  readonly shrink: ShrinkCounts;
  readonly calibration: number | undefined;
  readonly decodeRate: number | undefined;
  // Runs one prompt as `mode` and returns the messages it emitted. Vibe is a plan turn, then the
  // implement prompt as an agent turn only when a plan was actually written.
  submit(text: string, opts: SubmitOptions): Promise<Message[]>;
  getSnapshot(): SessionSnapshot;
  subscribe(listener: () => void): () => void;
  // Switches the active profile. A profile with no window asks its endpoint (#417), not awaited by
  // the switch itself; the promise carries the notices for what the probe learned or failed to.
  setProfile(name: string): Promise<Message[]>;
  addProfile(name: string, profile: Profile): void;
  updateBundle(update: (bundle: ContextBundle) => ContextBundle): void;
  // Chat and basic each keep their own model history (isolated from agent/plan/shell and from each
  // other); crossing the boundary stashes the side being left and restores the other.
  switchSide(side: Side): void;
  // Replaces every side's model history with a resumed conversation; the side on screen is the one
  // `switchSide` last moved to.
  loadHistory(sides: Partial<Record<Side, Message[]>>): void;
  // Drops the conversation and everything measured about it. What was learned about the engine stays:
  // the model is the same one, and a switch after this goes through `setProfile`.
  reset(): void;
};

export async function createSession(opts: SessionOptions): Promise<Session> {
  if (opts.config) assertRawConfig(opts.config, 'createSession');
  let cfg: Config = opts.config ?? loadConfig();
  let profile = opts.profile ?? 'default';
  // Identity detection runs CONCURRENTLY with bootstrap, not before it. Four git subprocesses cost
  // ~28ms warm, pure added latency to first paint if serialized (measured: 29ms bootstrap + 28ms
  // detect = 56ms serial, 36ms concurrent). Both are still awaited, so the scrubber's token set is
  // loaded before any message can be rendered or saved; detection is best-effort, fail-open like
  // the other scrub layers. The window probe (#417) rides the same concurrency: a local server
  // answers in milliseconds, and it must land before anything reads the window.
  const [booted, probed, , mcp] = await Promise.all([
    bootstrap(opts.cwd),
    needsLimitsProbe(cfg.profiles[profile] ?? cfg.profiles.default)
      ? probeModelLimits(cfg.profiles[profile] ?? cfg.profiles.default)
      : Promise.resolve(undefined),
    cfg.anon
      ? detectIdentity(opts.cwd)
          .then(setIdentity)
          .catch(() => {})
      : Promise.resolve(),
    // MCP servers start here, concurrently with everything else: they are subprocesses whose
    // handshake takes as long as it takes, and the session cannot build its tool list without them.
    // A server that fails comes back as a notice, not an exception (#265).
    connectMcpServers(cfg.mcpServers ?? []),
  ]);
  const startProfile = cfg.profiles[profile] ?? cfg.profiles.default;
  if (probed) cfg = withProbedLimits(cfg, profile, probed);
  // The map and the instructions are both fitted to the window, which the probe above only now
  // supplies. Re-fit on every change below too: a /model switch or a late probe can move the
  // window, and a /cd brings a bundle loaded at the defaults.
  const fitBundle = (b: ContextBundle): ContextBundle => {
    const window = resolveProfile(cfg, profile).contextWindow;
    return refitInstructions(
      refitRepoMap(b, repoMapBudgetFor(window, cfg.repoMapBudget)),
      instructionsBudgetFor(window),
    );
  };
  let bundle = fitBundle(booted);
  setDisplayRoot(bundle.cwd);
  // Profiles whose probe reached no server (llama-server still loading): asked again at the next
  // submit on that profile, awaited so the window governs that turn rather than the one after.
  const retryWindow = new Set<string>();
  if (probed && !probed.reached) retryWindow.add(profile);
  // #827: which slot the per-round note takes on this endpoint. Fired here so it overlaps startup,
  // awaited at each submit once the user's message is on screen and before the turn's first request,
  // so it never runs between rounds (a probe there would evict a single-slot server's cache), and
  // asked again at a submit if the server was not up.
  void ensureNoteSlot(resolveProfile(cfg, profile));
  const logEndpoint = (): void => {
    const p = resolveProfile(cfg, profile);
    debugLog(formatEndpointLine(profile, p.model, p.baseURL));
  };
  logEndpoint();

  // No route out → no web tools this session (#392). Checked once, here, because the tool list is
  // part of the cached prefix; the per-turn latch in the tools covers a drop later.
  const offline = isOffline();
  const filter = (tools: Tool[]): Tool[] =>
    opts.canAsk === false ? tools.filter(t => t.name !== 'ask_user') : tools;
  const subagentBaseURL = cfg.subagentBaseURL ?? resolveProfile(cfg, profile).baseURL;
  const lists: ToolLists = {
    // MCP tools ride the agent list only, by the rule that decides every other list: a mode's
    // guarantee is structural, and an MCP tool is opaque to the harness — nothing here can prove a
    // server's tool does not write files, so plan mode (which cannot mutate the repo) and chat
    // (no filesystem or shell) cannot have one. Agent mode is where an added capability belongs.
    agent: filter([...defaultTools(cfg, { offline, subagentBaseURL }), ...mcp.tools]),
    plan: filter(planTools(cfg, { offline })),
    chat: filter(chatTools(cfg, { offline })),
    basic: filter(basicTools()),
    minimal: filter(minimalTools()),
    grind: filter(grindTools(cfg, { offline })),
  };

  const sessionEvents = opts.events ?? {};
  let side: Side = 'agent';
  let history: Message[] = [];
  let stashed: Partial<Record<Side, Message[]>> = {};
  let transcript: Message[] = [];
  const payloads = new PayloadStore();
  let prefixTrace = new PrefixTrace();
  let totals: Usage = { promptTokens: 0, completionTokens: 0 };
  let lastUsage: Usage | undefined;
  let shrink: ShrinkCounts = { sheds: 0, folds: 0 };
  let calibration: number | undefined;
  let prefillRate: number | undefined;
  let decodeRate: number | undefined;
  // Learned from what this model generates (#551), so it goes wherever the decode rate goes.
  let genReserve = new GenReserve();

  const listeners = new Set<() => void>();
  let snapshot: SessionSnapshot = { config: cfg, profile, bundle };
  const changed = (): void => {
    bundle = fitBundle(bundle);
    snapshot = { config: cfg, profile, bundle };
    for (const l of listeners) l();
  };

  const probeNotices = (name: string, before: Profile, probe: ModelLimitsProbe): Message[] => {
    const notices: Message[] = [];
    const notice = probedLimitsNotice(probe);
    if (notice) {
      cfg = withProbedLimits(cfg, name, probe);
      changed();
      notices.push({ role: 'system', content: notice });
    }
    const warn = noWindowNotice(probe, before, name);
    if (warn) notices.push({ role: 'system', content: warn, tone: 'warn' });
    return notices;
  };

  const retryWindowProbe = async (): Promise<Message[]> => {
    const current = cfg.profiles[profile];
    if (!current || !retryWindow.has(profile) || current.contextWindow != null) return [];
    const probe = await probeModelLimits(current);
    if (probe.reached) retryWindow.delete(profile);
    return probeNotices(profile, current, probe);
  };

  const runOne = async (
    text: string,
    active: Mode,
    recorded: Mode,
    submit: SubmitOptions,
  ): Promise<Message[]> => {
    const events = { ...sessionEvents, ...submit.events };
    const emitted: Message[] = [];
    const emit = (msg: Message): void => {
      transcript.push(msg);
      emitted.push(msg);
      events.onMessage?.(msg);
    };
    const signal = submit.onTurnStart?.() ?? submit.signal;
    // Staged like App's pendingNotices: a receipt follows whatever opens the turn and never
    // precedes it — the user echo normally, but a manual compaction (#481) has none. Hoisted out of
    // try so the tail flush below can't drop it on a turn that emits no message at all.
    const pending: Message[] = [];
    try {
      pending.push(...(await retryWindowProbe()));
      // The turn's endpoint, read once: a /model switch while the turn runs lands on the next one,
      // so this is both what its rounds send and what its prompt is stamped with below.
      const turnConfig = resolveProfile(cfg, profile);
      await runTurn({
        ...events,
        userInput: text,
        userDisplay: submit.display,
        userSkill: submit.skill,
        nativeImages: submit.nativeImages,
        declinedUrls: submit.declinedUrls,
        history,
        bundle,
        config: turnConfig,
        tools: submit.tools ?? turnTools(active, lists),
        payloads,
        signal: signal ?? undefined,
        requestApproval: submit.requestApproval ?? opts.requestApproval,
        requestQuestion: submit.requestQuestion ?? opts.requestQuestion,
        isUnattended: submit.isUnattended,
        promptMode: turnPromptMode(active),
        minimalPrompt: isMinimalPrompt(active),
        grindPrompt: isGrindPrompt(active),
        basicPrompt: isBasicPrompt(active),
        // Plan refinement (#46) is for plan-mode follow-ups only — a vibe-chain turn (recorded as
        // vibe) never refines, since its plan phase is a new task even when a plan sits right above.
        allowRefine: turnRefines(recorded),
        manualCompact: submit.manualCompact,
        resumeCarry: submit.resumeCarry,
        // After the user echo, so the prompt is on screen while a probe runs; still before the
        // turn's first request, never between rounds.
        beforeFirstRequest: () =>
          ensureNoteSlot(resolveProfile(cfg, profile), undefined, signal ?? undefined),
        // The prompt carries the turn's mode and model from here on (the loop has no notion of
        // either), so a saved transcript can say what each turn was and which model produced it.
        // Not the model on a subagent's task: it may run on REIKA_SUBAGENT_MODEL.
        onMessage: raw => {
          const msg: Message =
            raw.role === 'user'
              ? { ...raw, mode: recorded, ...(raw.nested ? {} : { model: turnConfig.model }) }
              : raw;
          emit(msg);
          for (const n of pending.splice(0)) emit(n);
        },
        onUsage: u => {
          // An estimate says nothing about the last real request, which is what lastUsage is for.
          if (!u.estimated) lastUsage = u;
          totals = {
            promptTokens: totals.promptTokens + u.promptTokens,
            completionTokens: totals.completionTokens + u.completionTokens,
            ...(u.cachedTokens != null || totals.cachedTokens != null
              ? { cachedTokens: (totals.cachedTokens ?? 0) + (u.cachedTokens ?? 0) }
              : {}),
            ...(u.estimated || totals.estimated ? { estimated: true } : {}),
          };
          events.onUsage?.(u);
        },
        priorShrink: shrink,
        onShrink: (event, counts) => {
          shrink = counts;
          events.onShrink?.(event, counts);
        },
        priorCalibration: calibration,
        onCalibration: f => {
          calibration = f;
          events.onCalibration?.(f);
        },
        priorPrefillRate: prefillRate,
        onPrefillRate: r => {
          prefillRate = r;
          events.onPrefillRate?.(r);
        },
        priorDecodeRate: decodeRate,
        onDecodeRate: r => {
          decodeRate = r;
          events.onDecodeRate?.(r);
        },
        prefixTrace,
        genReserve,
      });
    } catch (e) {
      if (!submit.onTurnError) throw e;
      submit.onTurnError(e as Error);
    } finally {
      for (const n of pending.splice(0)) emit(n);
      submit.onTurnEnd?.();
    }
    return emitted;
  };

  const submit = async (text: string, submitOpts: SubmitOptions): Promise<Message[]> => {
    if (submitOpts.mode !== 'vibe') {
      return runOne(text, submitOpts.mode, submitOpts.recordAs ?? submitOpts.mode, submitOpts);
    }
    const planned = await runOne(text, 'plan', 'vibe', submitOpts);
    // No planFinal marker means the plan phase was aborted or dead-ended — never chain edits off a
    // turn that didn't actually commit a plan.
    if (!planWritten(planned)) {
      const skipped: Message = {
        role: 'system',
        content: 'vibe: the plan phase ended without a written plan — skipping implementation.',
      };
      transcript.push(skipped);
      planned.push(skipped);
      ({ ...sessionEvents, ...submitOpts.events }).onMessage?.(skipped);
      return planned;
    }
    // No history threading needed: the plan phase appended straight into the shared model history,
    // so the implement phase picks it up from there.
    const implemented = await runOne(buildImplementPrompt(''), 'agent', 'vibe', {
      ...submitOpts,
      mode: 'agent',
      display: VIBE_IMPLEMENT_DISPLAY,
      skill: undefined,
      nativeImages: undefined,
    });
    return [...planned, ...implemented];
  };

  const setProfile = (name: string): Promise<Message[]> => {
    const next = cfg.profiles[name];
    if (!next) return Promise.resolve([]);
    profile = name;
    // The tok/s chip describes the model that produced it (#204) — left standing, the previous
    // model's rate reads as the new one's until a round here measures one.
    decodeRate = undefined;
    genReserve = new GenReserve();
    changed();
    logEndpoint();
    void ensureNoteSlot(resolveProfile(cfg, name));
    if (!needsLimitsProbe(next)) return Promise.resolve([]);
    return probeModelLimits(next).then(probe => {
      if (!probe.reached) retryWindow.add(name);
      return probeNotices(name, next, probe);
    });
  };

  const reset = (): void => {
    history = [];
    stashed = {};
    transcript = [];
    // With the history and stashes gone, no payloadId can reach the store anymore.
    payloads.clear();
    totals = { promptTokens: 0, completionTokens: 0 };
    lastUsage = undefined;
    shrink = { sheds: 0, folds: 0 };
    // The engine holds none of the dropped bytes, so the trace compares against nothing.
    prefixTrace = new PrefixTrace();
  };

  return {
    get bundle() {
      return bundle;
    },
    // With the learned reserve applied, so the KV warm and the gauge budget with the number the
    // next round will (#551).
    get config() {
      return withGenReserve(resolveProfile(cfg, profile), genReserve);
    },
    get profile() {
      return profile;
    },
    offline,
    searchNotice: offline ? undefined : searchPrecedenceNotice(chooseSearchBackend(cfg)),
    limitsNotice: probed && probedLimitsNotice(probed),
    windowNotice: probed && noWindowNotice(probed, startProfile, profile),
    mcp,
    // Config errors come first: they explain a server that never even started.
    mcpNotices: [...(cfg.mcpErrors ?? []), ...mcp.notices],
    lists,
    get history() {
      return history;
    },
    get transcript() {
      return transcript;
    },
    get totals() {
      return totals;
    },
    get lastUsage() {
      return lastUsage;
    },
    get shrink() {
      return shrink;
    },
    get calibration() {
      return calibration;
    },
    get decodeRate() {
      return decodeRate;
    },
    submit,
    getSnapshot: () => snapshot,
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setProfile,
    addProfile: (name, next) => {
      cfg = { ...cfg, profiles: { ...cfg.profiles, [name]: next } };
      changed();
    },
    updateBundle: update => {
      const next = update(bundle);
      if (next === bundle) return;
      bundle = next;
      setDisplayRoot(bundle.cwd);
      changed();
    },
    switchSide: next => {
      if (next === side) return;
      stashed[side] = history;
      history = stashed[next] ?? [];
      delete stashed[next];
      side = next;
    },
    loadHistory: sides => {
      history = sides[side] ?? [];
      stashed = {};
      for (const other of ['agent', 'chat', 'basic'] as Side[]) {
        if (other !== side && sides[other]) stashed[other] = sides[other];
      }
    },
    reset,
  };
}

// A window the harness took off the endpoint changes what the session does (compaction, the
// payload cap), so the user is told where the number came from — a gauge denominator alone
// reads as configured. Undefined when the probe found nothing worth saying.
export function probedLimitsNotice(probe: ModelLimitsProbe): string | undefined {
  const parts: string[] = [];
  if (probe.window) {
    const from = probe.windowSource === 'catalog' ? 'the models.dev catalog' : 'the endpoint';
    parts.push(
      `Context window of ${kFormat(probe.window)} tokens, from ${from} (REIKA_CONTEXT_WINDOW overrides).`,
    );
  }
  if (probe.maxOutput) {
    parts.push(
      `Output capped at ${kFormat(probe.maxOutput)} tokens per reply, from the models.dev catalog.`,
    );
  }
  return parts.length > 0 ? parts.join(' ') : undefined;
}

// A server that answered without a window (Ollama, a router the catalog does not list) leaves the
// session with no compaction and per-round payload aging, and nothing on screen would say why.
// Not while the probe is unreached: the retry at the next submit may still find one. A hosted
// endpoint gets the catalog's side of it too: a provider that moved its URL on models.dev reads
// as "no window" with nothing pointing at the move, and the keys named are this profile's own.
export function noWindowNotice(
  probe: ModelLimitsProbe,
  before: Profile,
  name = 'default',
): string | undefined {
  if (before.contextWindow != null || !probe.reached || probe.window) return undefined;
  const lead = `No context window known for ${before.model}, so there is no compaction and older tool output is dropped from every request.`;
  const miss = probe.catalogMiss;
  if (!miss) {
    return `${lead} Set REIKA_CONTEXT_WINDOW to the server's context size.`;
  }
  const group = before.group ?? name;
  const prefix = group === 'default' ? 'REIKA' : `REIKA_${group.toUpperCase()}`;
  const parts = [
    lead,
    miss.baseListed
      ? `models.dev lists ${before.baseURL} but not ${before.model} under it.`
      : `models.dev has no entry for ${before.baseURL}.`,
  ];
  if (!miss.baseListed && miss.sameHost.length > 0) {
    parts.push(
      `It lists this host at ${miss.sameHost.join(', ')} — if the provider moved, update ${prefix}_BASE_URL.`,
    );
  }
  parts.push(`Or set ${prefix}_CONTEXT_WINDOW to the model's context size.`);
  return parts.join(' ');
}
