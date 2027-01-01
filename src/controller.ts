import type { ImageAttachment, NativeImage } from './agent/attachments.js';
import {
  canDrain,
  queuedMessage,
  queueReceipt,
  takeNext,
  type QueuedMessage,
  type SubmitAnswers,
} from './agent/busyqueue.js';
import { frozenStreamMessage } from './agent/frozenstream.js';
import {
  backgroundStopReceipt,
  stopBackgroundForUser,
  type BackgroundTasks,
} from './agent/backgroundtasks.js';
import { buildLaunchNotices } from './agent/launchnotices.js';
import type { ShrinkCounts } from './agent/loop.js';
import {
  isBasicPrompt,
  isGrindPrompt,
  isMinimalPrompt,
  modePromptOf,
  modeSide,
  modeTakesPrompt,
  resolveModeCommand,
  turnMode,
  turnPromptMode,
  turnRefines,
  turnTools,
} from './agent/modes.js';
import { createPrefixWarmer } from './agent/warm.js';
import { imageReadLabel, readImageAttachment, type ImageRead } from './agent/imageattach.js';
import { expandTypedAnswer } from './agent/answerinput.js';
import { isWarmableInput } from './ui/warmtrigger.js';
import {
  isShellShortcut,
  shellShortcutCommand,
  shellShortcutRefusal,
} from './display/shellline.js';
import { resolveReplyCommand, unknownCommandText } from './agent/replycommands.js';
import { matchSkill } from './skills/skillmatch.js';
import { makeWorktree, parseWorktreeArgs, worktreePromptOf } from './agent/worktree.js';
import { copyReceipt, pickCopyText } from './agent/copycommand.js';
import { writeClipboardText } from './ui/clipboard.js';
import {
  buildShellRunsBlock,
  captureShellRun,
  holdShellRun,
  shellRunBudget,
  type ShellRun,
} from './agent/shellruns.js';
import {
  buildSubmitInput,
  type SubmitInput,
  skillToConfirm,
  urlsToConfirm,
  type SubmitNotice,
  type SubmitStage,
} from './agent/submitinput.js';
import {
  resolveToggleCommand,
  toggleReceipt,
  type ToggleCommand,
  type ToggleName,
} from './agent/togglecommands.js';
import {
  IMPLEMENT_MODES,
  isImplementCommand,
  parseCommand,
  resolveSkillCommand,
  resolveTurnCommand,
  type ImplementMode,
  type TurnCommand,
} from './agent/turncommands.js';
import {
  autoApproveForced,
  autoApproves,
  effectiveAutoApprove,
  formatUnattendedDeclines,
  formatApproval,
  type ApprovalVia,
} from './approval.js';
import { homedir } from 'node:os';
import { stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { inheritProfile, modeSwitchProfile, resolveProfile } from './config.js';
import { bootstrap } from './context/bootstrap.js';
import { budgetWarning, formatBudget } from './context/bundlesize.js';
import { addFileToIndex } from './context/files.js';
import { repoPlace, type RepoPlace } from './context/gitdir.js';
import { debugLog, processSessionStem } from './debug.js';
import { launchProfiles, persistableMode, type LastState } from './laststate.js';
import { invokeMcpTool, mcpArgumentHint, parseMcpArgs, type McpCommand } from './mcp/tools.js';
import { createSession as createRealSession, type Session, type SessionEvents } from './session.js';
import {
  countRealTurns,
  typedLines,
  forAutosave,
  listSessions,
  loadSession,
  modelHistoryFromScrollback,
  newSessionPath,
  projectHistoryDir,
  listProjectSessions,
  readSessionHeader,
  sessionPlaceOf,
  ROOT_HISTORY_DIR,
  saveHeader,
  writeSession,
  type SessionEntry,
  type SessionSides,
} from './store/sessions.js';
import { claimSession, releaseSession, type SessionClaim } from './store/sessionlock.js';
import {
  buildTranscriptMeta,
  saveTranscript as writeTranscript,
  type TranscriptMeta,
  type TranscriptShrinkEvent,
} from './store/transcript.js';
import { execStream } from './tools/bash.js';
import { isOffline } from './tools/_net.js';
import { clearIdentity, enableAnon, isAnon } from './ui/identity.js';
import { COMMANDS, isBackgroundStopCommand, isSaveCommand } from './ui/commands.js';
import { expandPastes, type PastedText } from './display/pastes.js';
import { buildModelTargets, type ModelTarget } from './ui/models.js';
import type { CommandHints } from './display/commandhint.js';
import {
  commandHints,
  computeSuggestions,
  type SkillEntry,
  type SuggestionState,
} from './ui/suggest.js';
import {
  CONFIRM_ACCEPT,
  implementModeConfirmSpec,
  pastedUrlAnswer,
  pastedUrlConfirmSpec,
  resumeFolderConfirmSpec,
  RESUME_GO,
  skillConfirmSpec,
  TOGGLE_CANCEL,
  TOGGLE_OFF,
  TOGGLE_ON,
  toggleConfirmSpec,
  type ConfirmSpec,
} from './ui/dialogspecs.js';
import type { PastedUrlAnswer } from './agent/pastedurls.js';
import type { Approvals } from './ui/summary.js';
import { resolvePr, type PrRef } from './ui/pr.js';
import type {
  ApprovalAnswer,
  ApprovalRequest,
  AutoApproveMode,
  Config,
  Message,
  Mode,
  QuestionAnswer,
  QuestionRequest,
  Side,
  Usage,
} from './types.js';

// The conversation a front end shows, held outside any UI framework (#584): the scrollback of the
// side on screen, the other side's scrollback while it is off screen, the mode, whether a turn is
// running, the prompts waiting for it to end, whatever is waiting on the user, and whether a tool
// has to ask at all. A front end renders from `getSnapshot`/`subscribe` and changes them only
// through these methods, as it does with the session — a copy kept in UI state goes stale between
// a change and the next render.
//
// The session holds the model-facing history; this holds what the user sees, which also carries
// notices, command echoes and shell output and is never folded.
//
// Map of `createController`, in file order: snapshot/live setters and autosave (`saveNow`),
// approval/question/confirm gates, mode and model (`switchModel`, `modeChanged`), `boot`,
// `runTurn` (mirrors every loop event into `live` and the counters), `runCommand`, the pre-send
// questions (`decide*`, `askSubmitAnswers`), `submit`/`runLine`, then the `controller` object
// literal, which holds the rest: queue, dialogs' answers, `transition`, `newConversation`,
// resume, `/cd`, `/save`, `submitPrompt`, `runShell`, `runMcpCommand`, `abort`/`stop`.

// The sides a controller holds scrollbacks for, in the order a resume receipt names them.
const SIDES: readonly Side[] = ['agent', 'chat', 'basic'];
// The mode a resumed session opens in for each side: agent's side covers every non-isolated mode.
const SIDE_MODES: Record<Side, Mode> = { agent: 'agent', chat: 'chat', basic: 'basic' };

const AUTOSAVE_INTERVAL_MS = 3000;
// How often the status bar's PR is looked up again (ui/pr.ts caches the gh call per branch).
const PR_POLL_MS = 15_000;

// Input history's bounds: far past what anyone walks back through with ↑, and small enough to send
// to a web tab whole.
export const MAX_HISTORY_ENTRIES = 500;
export const MAX_HISTORY_CHARS = 2_000_000;

// `loading` until the session has booted, `error` when it could not.
export type ControllerStatus = 'loading' | 'idle' | 'busy' | 'error';

// What `/resume` comes to: sessions to pick from under a heading, or a line saying why not.
export type ResumeList = { entries: SessionEntry[]; heading: string } | { reply: string };

// What a resume found about the session's last folder (#1426): whether its file is this folder's
// own (or another worktree's of the same repo), where it was last open, and whether that folder
// is gone.
export type ResumeOptions = { keepFile?: boolean; lastCwd?: string; goneFrom?: string };

// Tells the model the folder moved under a resumed conversation (#1426): it is full of paths from
// the old one, and nothing else in the history says they no longer name the working tree.
function folderMovedBlock(from: string, to: string): string {
  return [
    '<folder>',
    `This session was saved in ${from} and is now open in ${to}. Earlier messages refer to paths in ${from}; the working folder is now ${to}, and relative paths resolve there.`,
    '</folder>',
  ].join('\n');
}

const isDirectory = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
};

// Null as soon as `signal` aborts, whatever step the work is on: the user stops waiting then, and a
// step that does not take the signal (a link's fetch) ends on its own bound.
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | null> {
  const settled = work.then(
    value => (signal.aborted ? null : value),
    (e: unknown) => {
      if (signal.aborted) return null;
      throw e;
    },
  );
  const aborted = new Promise<null>(resolve => {
    if (signal.aborted) resolve(null);
    else signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  return Promise.race([settled, aborted]);
}

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return resolve(homedir(), p.slice(2));
  return p;
}

export type ControllerSnapshot = {
  messages: Message[];
  mode: Mode;
  status: ControllerStatus;
  // When the status became busy, for both front ends' turn timers; null while it is not.
  busySince: number | null;
  // Prompts submitted while a turn was running, oldest first.
  queue: QueuedMessage[];
  // A queued prompt has been handed back and its submit has not settled yet.
  replaying: boolean;
  // Lines sent, oldest first, for ↑/↓ recall in every front end. Kept across /new and a resume, as
  // a shell keeps its history across `clear`, and a resume adds the lines typed in that session.
  // Never saved on its own: a fresh launch starts empty.
  history: string[];
  // A line is past the queue check and has not settled: its questions, its expansions or its run.
  // The status is still idle through the first two, so this is what sends a second line to the
  // queue (#993).
  preparing: boolean;
  // The line whose expansion the user is waiting on (an image described, a link fetched), as its
  // bubble will show it; null when nothing is waited on. Live only: a cancel puts the line back in
  // the box, and the terminal cannot take back a scrollback row.
  sending: string | null;
  // What is waiting on the user, one of each at most: a tool asking to act, the model asking a
  // question (`ask_user`), and the harness asking before a prompt is sent.
  approval: ApprovalRequest | null;
  question: QuestionRequest | null;
  confirm: ConfirmSpec | null;
  // How many tool actions ran and how many were refused, asked about or not.
  approvals: Approvals;
  // The session's own answer to "auto-approve ordinary actions?" and to "is anyone here?". Null
  // until the user sets one, which leaves the config's value in force.
  sessionAutoApprove: boolean | null;
  sessionUnattended: boolean | null;
  // Why the session could not boot, while the status is `error`.
  error: string | null;
  // What the session measured: the token total, the last real request's count, the pre-send
  // estimate that fills the gauge before one lands, the sheds and folds, and the decode rate of the
  // model on now. /stats, the status bar and every saved header read these.
  usage: Usage;
  lastUsage: Usage | null;
  estimatedContext: number | null;
  shrink: ShrinkCounts;
  decodeRate: number | undefined;
  // The PR the project's checked-out branch is attached to, for the status bar; null without one,
  // or without `gh`, a repo or the network (ui/pr.ts).
  pr: PrRef | null;
};

// One prompt's turn. `mode` is the one turn's override of the controller's mode (/implement flips
// the mode and submits in one tick); `notices` land right after the turn's user bubble, the
// placement the URL grounder follows: a receipt reads as a follow-on to the action, never as an
// announcement in front of it.
export type TurnOptions = {
  display?: string;
  mode?: Mode;
  nativeImages?: NativeImage[];
  manualCompact?: boolean;
  // Stamped on the turn's user message: compaction needs to know its opening tool call was a
  // skill's mandate rather than picked by position (#275), and the content is just the body.
  skill?: string;
  // Pasted links the user declined in the confirm dialog (#1307): fetch_url refuses them this turn.
  declinedUrls?: string[];
  notices?: Message[];
};

// What a front end hears while a turn runs. The live stream is its own state; `onMessage` sees
// each message before it lands in the scrollback. The request wrappers stand in for the
// controller's own dialogs, for a front end that resets a dialog's cursor first.
export type TurnFrontEnd = {
  events?: Omit<SessionEvents, 'onMessage'>;
  onMessage?(msg: Message): void;
  // After the status goes busy, and before it goes idle.
  onTurnStart?(): void;
  onTurnEnd?(): void;
  requestApproval?: (request: ApprovalRequest) => Promise<ApprovalAnswer>;
  requestQuestion?: (request: QuestionRequest) => Promise<QuestionAnswer | null>;
};

// A typed prompt's input-box state. `onStage` names what the submit is waiting on, and gets null
// when it stops; `onBuilt` is the images taken by the prompt, which a failed build leaves alone.
export type SubmitPromptInput = {
  answers: SubmitAnswers;
  images: ImageAttachment[];
  pastes: PastedText[];
  onStage(stage: SubmitStage | null): void;
  onBuilt?(): void;
  // The user cancelled it while it was being expanded: nothing was sent.
  onCancelled?(text: string): void;
  // The scrollback row for a prompt that came out of a command line: the line as typed, so a plan
  // started by `/plan <text>` reads as the one line it was (#1437).
  display?: string;
};

// What a front end hands `boot`. The loaders are passed in so a test never reads the developer's
// own config or saved state. `onConfig` runs before the session is awaited, and `onSession` before
// any launch notice lands, so a front end can paint its header in the same tick as the notices.
export type BootInput = {
  cwd: string;
  loadConfig: () => Config;
  lastState: LastState;
  // The mode the env alone would start in; opening in another one is announced.
  defaultMode: Mode;
  // `--profile`: holds like a `/model` pick, but is never saved as the last session's.
  profile?: string;
  onConfig?(config: Config): void;
  onSession?(session: Session, started: { profile: string; own: string }): void;
};

// A shell-mode run's output as it streams, bracketed by its busy spell.
export type ShellFrontEnd = {
  onStart?(): void;
  onProgress?(chunk: string): void;
  onEnd?(): void;
};

type EventArg<K extends keyof SessionEvents> = Parameters<NonNullable<SessionEvents[K]>>[0];

// The turn in flight, as a front end draws it: the streamed text, the tool block, the call that is
// running and the per-turn indicators.
export type LiveTurn = {
  phase: EventArg<'onPhase'> | null;
  content: string;
  reasoning: string;
  // A shell-mode run streams here under the empty name.
  tool: { name: string; output: string } | null;
  // The call that is running, when it started and its number. Null while an approval or question
  // is open (#509): the approval happens inside the call, so a running row under it names
  // unpermitted work.
  pending: RunningCall | null;
  plan: EventArg<'onPlanProgress'> | null;
  usage: NonNullable<EventArg<'onLiveUsage'>> | null;
  subagent: EventArg<'onSubagent'>;
  // Subagents running side by side (#1140), a row each; null when none are.
  subagents: EventArg<'onSubagentRows'> | null;
  note: EventArg<'onCompactionNote'>;
  typechecking: EventArg<'onTypecheck'>;
  recovering: EventArg<'onRecovering'>;
  // Background tasks the turn is held for (#1174); 0 when it is not.
  backgroundWait: EventArg<'onBackgroundWait'>;
  // Background tasks still running (#1174), by either route; 0 when none are. Unlike the hold above
  // this is set from the moment one starts, so a front end can show it while the model streams.
  backgroundRunning: EventArg<'onBackgroundRunning'>;
  promptProgress: NonNullable<EventArg<'onPromptProgress'>> | null;
  // The call the model is writing, whose arguments are drawn nowhere until it commits.
  callProgress: NonNullable<EventArg<'onToolCallProgress'>> | null;
  // Milliseconds left in a wait for a rate-limited endpoint (#1312); 0 when the request is not
  // waiting one out. Ephemeral in-progress status, so the busy label and not a scrollback line.
  rateLimitWait: EventArg<'onRateLimitWait'>;
  // Milliseconds a hosted reply has been quiet part-way (#1355); 0 while it is arriving.
  streamStall: EventArg<'onStreamStall'>;
  // Whether that silence happened with no route out (#1410); false when not stalled.
  streamStallOffline: boolean;
  // Milliseconds since any bytes arrived, keep-alives included (#1410); 0 when not stalled.
  streamStallNoData: number;
  // The reasoning block may be looping (the live hint, not a verdict).
  looping: EventArg<'onReasoningStatus'>;
};

// `call` counts every call the controller has seen start, so two same-name calls differ and a
// front end can key a per-call delay on it (#951).
export type RunningCall = { name: string; since: number; call: number };

// A delta for streamed text, `usage` for the in-flight token estimate, `live` for anything else; the
// new value is read off `live`. `usage` has its own type because it moves with every chunk (#1387).
export type LiveChange =
  // `at` is the channel's streamed length before this chunk, so a consumer that keeps its own copy
  // of the text can tell whether the chunk continues it without joining and comparing the whole
  // thing per delta (the web bridge's scrubbers, which did exactly that: ~90MB of short-lived
  // strings over a 90KB reply).
  | { type: 'delta'; channel: 'content' | 'reasoning' | 'tool'; text: string; at: number }
  | { type: 'usage' }
  | { type: 'live' };

export function emptyLive(): LiveTurn {
  return {
    phase: null,
    content: '',
    reasoning: '',
    tool: null,
    pending: null,
    plan: null,
    usage: null,
    subagent: false,
    subagents: null,
    note: false,
    typechecking: false,
    recovering: false,
    backgroundWait: 0,
    backgroundRunning: 0,
    promptProgress: null,
    callProgress: null,
    rateLimitWait: 0,
    streamStall: 0,
    streamStallOffline: false,
    streamStallNoData: 0,
    looping: false,
  };
}

// What a front end hands `runCommand`: the hooks for the commands that end in a turn, a dialog or
// a picker of its own.
export type CommandFrontEnd = {
  // For a command that ends in a model turn.
  turn: TurnFrontEnd;
  // The paste store, which a skill command's arguments may point into.
  pastes: PastedText[];
  // A mode command's text (`/plan <text>`, #1437) is submitted as a prompt, so it expands like a
  // typed one: the box's attachments, the stage narration, and the hook that takes them. `submit`
  // hands its own front end straight through, so these are the same objects the prompt path uses.
  images?: ImageAttachment[];
  onStage?: SubmitPromptInput['onStage'];
  onImagesTaken?(): void;
  // A prompt that was taken, then cancelled while an image or a link was still being read (`abort`).
  // Its attachments were not taken; `line` is for putting back in the box.
  onCancelled?(line: string): void;
  // /implement's answer to "which mode", asked before the command was sent (#561).
  implementMode?: ImplementMode;
  // The answers to what a mode command's text raised, asked before the command was sent (#1437).
  promptAnswers?: SubmitAnswers;
  // Opens a dialog the front end's way, with its cursor on `initial`. The controller's own
  // `openConfirm` when absent.
  ask?(spec: ConfirmSpec, initial?: number): Promise<number | 'abort'>;
  exit(): void;
  // Bare /model and /resume: the front end shows its own picker over what the controller lists.
  pickModel(targets: ModelTarget[]): void;
  pickSession(list: { entries: SessionEntry[]; heading: string }): void;
  // `/help`'s key rows for this front end's keys; the TUI's when absent.
  helpKeys?: readonly string[];
};

// What a front end hands `submit` for a typed line: the command hooks, the shell's, and the input
// box's. `images` and `pastes` are read when the line needs them, which is after its questions.
export type InputFrontEnd = Omit<CommandFrontEnd, 'implementMode' | 'promptAnswers'> & {
  shell: ShellFrontEnd;
  // The image attachments in the box.
  images: ImageAttachment[];
  onStage: SubmitPromptInput['onStage'];
  // The box's attachments went with the line: built into its prompt, or queued with it.
  onImagesTaken?(): void;
  // The line was taken and the box should clear. `line` goes into input history, and is absent for
  // a queued or an empty line, which is not recalled.
  onTaken(line?: string): void;
  // Just before /implement's mode question opens, for whatever the typed command left open.
  beforeImplementQuestion?(): void;
};

export type Controller = {
  getSnapshot(): ControllerSnapshot;
  subscribe(listener: () => void): () => void;
  // The running turn as it stands. Not part of the snapshot: streamed text changes many times a
  // second, and a snapshot change re-renders every subscriber.
  readonly live: LiveTurn;
  // A listener that throws is dropped, so a broken front end cannot take the turn down.
  subscribeLive(listener: (change: LiveChange) => void): () => void;
  // The running call even while a dialog hides it from `live`: the dialog is about that call.
  readonly runningCall: RunningCall | null;
  // The same values as the snapshot, for a caller that is not rendering.
  readonly messages: Message[];
  readonly mode: Mode;
  readonly status: ControllerStatus;
  setStatus(status: ControllerStatus): void;
  // Holds a prompt until the running turn ends, and prints its receipt.
  enqueue(message: QueuedMessage): void;
  // The next queued prompt to replay, or null while the queue has to wait. The caller submits it
  // and calls `replayDone` once that submit settles; nothing else is handed out until then.
  takeQueued(blockers: { resuming: boolean }): QueuedMessage | null;
  replayDone(): void;
  readonly approval: ApprovalRequest | null;
  readonly question: QuestionRequest | null;
  readonly confirm: ConfirmSpec | null;
  // The approval gate a turn is run with (#526, approval.ts): an ordinary action runs unasked
  // under `safe`, an unattended session declines what would have asked, and anything else goes on
  // screen and resolves when `answerApproval` is called. Every outcome is counted.
  requestApproval(request: ApprovalRequest): Promise<ApprovalAnswer>;
  // `always` is the "Always (this session)" answer: it also turns the session's auto-approve on.
  // An answer with nothing open is ignored, here and below.
  // `via` is the key or route the answer came by, for the debug log only.
  answerApproval(answer: ApprovalAnswer, opts?: { always?: boolean; via?: ApprovalVia }): void;
  // The mode the gate is running under: the env's when it forces one, else the session's toggle,
  // else the config's default.
  readonly autoApprove: AutoApproveMode;
  readonly unattended: boolean;
  // `/approvals`, `/unattended` or `/anon` as typed (agent/togglecommands.ts): a line to print, a
  // pick to ask the user for, or a switch to flip. Null for any other command.
  toggleCommand(name: string, args: string): ToggleCommand | null;
  // Flips one of the three switches and prints its receipt under `echo`.
  setToggle(toggle: ToggleName, on: boolean, echo?: Message): Promise<void>;
  // What an unattended session declined since this was last called.
  takeUnattendedDeclines(): ApprovalRequest[];
  // Null is the question dropped unanswered.
  openQuestion(request: QuestionRequest): Promise<QuestionAnswer | null>;
  answerQuestion(answer: QuestionAnswer | null): void;
  // The chosen row, or 'abort' for the dialog dismissed with nothing chosen.
  openConfirm(spec: ConfirmSpec): Promise<number | 'abort'>;
  answerConfirm(choice: number | 'abort'): void;
  append(...messages: Message[]): void;
  // Puts a new scrollback on screen in place of the current one.
  replace(messages: Message[]): void;
  // Changes the mode without touching the scrollback or the session's side. Like every mode
  // change it is remembered for the next launch and brings the mode's own model with it.
  setMode(mode: Mode): void;
  // A mode switch the user made. Crossing the chat boundary puts the current scrollback away and
  // brings the other side's back; `trailing` lands after it either way.
  transition(mode: Mode, trailing?: Message[]): void;
  // The session, once it has booted. `own` is the profile it opened on, which a mode with no
  // model of its own comes back to.
  readonly session: Session | null;
  // Loads the config, opens the session on the profile the last session and the start mode's own
  // model (#616) give, and prints the launch notices. Idle and the session on success; on any
  // failure, `error` with its message in the snapshot and null.
  boot(input: BootInput): Promise<Session | null>;
  // Hands over a session built elsewhere; `boot` ends here.
  attachSession(session: Session, own: string): void;
  // `/model <name>` and the picker's choice: a profile, one of the config's models, or any other
  // name, which is tried on the active profile's server. It pins the session to that model and
  // is what the next launch resumes on.
  pickModel(typed: string, echo?: Message): void;
  // What the model picker and `/model` completion list.
  modelTargets(): ModelTarget[];
  // A model picked this session outranks the mode's own until `/new` (#616).
  readonly modelPinned: boolean;
  // The completion list for the input box's text: commands, skills, MCP commands, `/model`
  // arguments and `@` files. Null before boot and when nothing matches.
  completions(text: string): SuggestionState | null;
  // What each slash command takes, drawn dimmed after `/command `.
  commandHints(): CommandHints;
  // A front end saw the box become a prompt (`isWarmEdge`): with REIKA_WARM on, prefill the
  // engine's cache with the prefix the submit will send (#81, #998). Only while idle and outside
  // shell mode; a repeat on the same prefix (a second tab) dedupes in the warmer.
  warm(text: string): void;
  // Image bytes a front end got hold of, read on the active profile's route (#979).
  readImage(bytes: Uint8Array, origin: string, signal?: AbortSignal): Promise<ImageRead>;
  // What readImage is about to run, for a front end that narrates the wait; null for native bytes.
  imageReadLabel(): string | null;
  // A typed approval reason or `ask_user` answer with its image and paste markers expanded
  // (#1241), on the active profile. Null before boot.
  expandAnswer(
    text: string,
    opts: {
      images: ImageAttachment[];
      pastes: PastedText[];
      onStage?: (stage: SubmitStage) => void;
      signal?: AbortSignal;
    },
  ): Promise<{ expanded: string; notices: SubmitNotice[] } | null>;
  // When this conversation began: launch, or the last `newConversation`.
  readonly startedAt: number;
  // `/new`: drops both sides and everything the session learned about the engine, and starts over
  // in agent mode on the default profile with the counters, the auto-approve toggle and the model
  // pick cleared. The scrollback is seeded with the echo and a receipt, since an empty screen
  // reads as a fresh launch.
  // No echo is a click (the web's New conversation): the cleared transcript is its receipt.
  newConversation(echo?: Message): void;
  // Puts a saved session in this one's place and hands back the rows to show: the side that is
  // now on screen, then a receipt. The caller shows them, in slices if it wants, starting with a
  // `replace`. A session with only one side opens on that side (#875).
  loadConversation(
    sides: SessionSides,
    from: { title?: string; path: string },
    claim?: SessionClaim | null,
    opts?: ResumeOptions,
  ): Message[];
  // Reads a saved session and loads it, for every front end. Rejects when the file cannot be read,
  // with the conversation on screen untouched. Null when the user cancelled at the folder question
  // (`#1426`), which leaves the conversation as it was. `onLoading` fires once that question is
  // settled or was never needed: before it the wait is the user's, so a front end draws no spinner.
  resumeSession(
    from: { title?: string; path: string },
    onLoading?: () => void,
  ): Promise<Message[] | null>;
  // Both sides' scrollbacks, whichever one is on screen.
  sides(): Record<Side, Message[]>;
  // The sides not on screen that hold prompts, and how many each holds: a resumed chat or basic
  // conversation seen from another mode is an empty screen that is not an empty session.
  offScreen(): { side: Side; turns: number }[];
  // The file this conversation auto-saves to (#1), or null before its first save and after a
  // `newConversation`. Fixed once set, so a conversation is one entry in the resume list.
  readonly sessionPath: string | null;
  // Writes the conversation now and resolves when that write, and any before it, has landed.
  // The controller also saves on its own: when a real prompt first appears, whenever a turn or a
  // command ends, and at most every few seconds while a turn runs.
  saveNow(): Promise<void>;
  // `/cd <path>`: re-indexes the project at `target` (relative to the current one, `~` expanded)
  // and moves the session there. Busy while it runs; a failure leaves the session where it was.
  changeDirectory(target: string, echo: Message): Promise<void>;
  // `/save`: writes the scrollback on screen to the history root as a transcript, redacted unless
  // `raw`. Works mid-turn (#226), where it holds everything up to the last finished round.
  saveTranscript(raw: boolean, echo: Message): Promise<void>;
  // `/resume [all|root]`: the sessions to offer, the one in progress left out. Chat mode lists
  // chats (#875), and a project with nothing to list falls back to the manual saves.
  resumeList(args: string): Promise<ResumeList>;
  // The web history drawer's list, newest first: unlike `resumeList`, answered while busy, with no
  // fallback to the root, no chat filter, and the session in progress kept. `project` covers the
  // whole repo (#1426). Empty before boot.
  sessionList(scope: 'project' | 'root'): Promise<SessionEntry[]>;
  // Runs one prompt through the session as the controller's mode (or `opts.mode`) and hands back
  // what it emitted, or nothing before the session has booted. Busy for each loop turn it runs
  // (vibe runs two), each with its own abort; under `bypass` there is no approval gate at all.
  runTurn(text: string, opts: TurnOptions, front: TurnFrontEnd): Promise<Message[]>;
  // A typed prompt, after its questions are answered: expanded (mentions, images, pasted links, a
  // routed skill), with the shell runs since the last prompt in front of it, then run. A second
  // prompt while the first is still expanding is dropped.
  submitPrompt(text: string, input: SubmitPromptInput, front: TurnFrontEnd): Promise<void>;
  // A shell-mode command: raw bash, no model. Echoed and shown, and held for the next prompt,
  // which is how the model sees it.
  // `typed` is the line as entered when that is not the command itself (`! ls`): the echo shows
  // it, and ↑ after a resume is rebuilt from the echo.
  runShell(command: string, front: ShellFrontEnd, typed?: string): Promise<void>;
  // A slash-invoked MCP tool (#265), shown as a shell message and never in the model history.
  runMcpCommand(raw: string, command: McpCommand, args: string): Promise<void>;
  // Stops the turn, shell command or MCP call that is running, or the prompt still being expanded.
  // False when nothing was.
  abort(): boolean;
  // Stops the background tasks the running turn is holding for, and leaves the turn itself alone
  // (#1520): the only lever there was ctrl-c, which ends the turn and takes every task with it.
  // `args` is what was typed after `/bg`: a task id, or empty for all of them. Returns what it
  // stopped, for the receipt, or why it stopped nothing. It appends nothing of its own: the caller
  // owns the lines, as `/bg`'s own branch does.
  stopBackgroundTasks(args: string): ReturnType<typeof stopBackgroundForUser>;
  // A line the user cleared without sending, kept for ↑ so an accidental clear costs nothing.
  keepDraft(line: string): void;
  // For a front end shutting down: aborts what runs and refuses every later turn, shell run and
  // MCP call, a line still asking its questions included, which `abort` cannot reach because
  // nothing is running yet.
  stop(): void;
  // Bumped by `/new` and a resume: what a front end held for one conversation is not the next's.
  readonly conversation: number;
  // A typed `/command`, decided in a fixed order: /new, /exit, the commands that only print, the
  // mode commands, the ones that end in a turn, /cd, /resume, /save, the toggles, /model, an MCP
  // tool, then a skill. Each is echoed in the scrollback, except where its turn's own bubble is
  // the echo.
  runCommand(raw: string, front: CommandFrontEnd): Promise<void>;
  // A line typed into the input box. A mid-turn /save runs at once (#226). Otherwise its questions
  // are asked now, whether it runs now or is queued behind a running turn (or a boot), since the
  // replay may run with nobody at the desk; `carried` is a replayed entry's answers, and only a
  // question that never came up then is asked. A dismissed question drops the line and leaves it
  // in the box. Then it is a command, a shell command or a prompt.
  submit(input: string, front: InputFrontEnd, carried?: SubmitAnswers): Promise<void>;
};

export function createController(opts: {
  mode: Mode;
  // Saves what the next launch opens on (#365): a mode the user switched to, a model they picked.
  // Every front end hands in the same one, so a session started in one resumes in another.
  remember: (state: LastState) => void;
  // Where sessions are kept; the default is the user's history directory.
  historyRoot?: string;
  createSession?: typeof createRealSession;
  // Stamps when a pending call started.
  now?: () => number;
  // Polls the branch's PR for the status bar. Off unless a front end asks, so a test's controller
  // never shells out to git or gh.
  pollPr?: boolean;
}): Controller {
  // Looked up per call, so a clock swapped in after creation is the one read.
  const now = opts.now ?? (() => Date.now());
  let snapshot: ControllerSnapshot = {
    messages: [],
    mode: opts.mode,
    status: 'loading',
    busySince: null,
    queue: [],
    replaying: false,
    history: [],
    preparing: false,
    sending: null,
    approval: null,
    question: null,
    confirm: null,
    approvals: { approved: 0, declined: 0 },
    sessionAutoApprove: null,
    sessionUnattended: null,
    error: null,
    usage: { promptTokens: 0, completionTokens: 0 },
    lastUsage: null,
    estimatedContext: null,
    shrink: { sheds: 0, folds: 0 },
    decodeRate: undefined,
    pr: null,
  };
  // The events behind the shrink counts, for the saved header only: a shed lands every few rounds
  // on a small window, so as scrollback lines they would be noise.
  let shrinkEvents: TranscriptShrinkEvent[] = [];
  let unattendedDeclines: ApprovalRequest[] = [];
  let resolveApproval: ((answer: ApprovalAnswer) => void) | null = null;
  let approvalOpenedAt = 0;
  let resolveQuestion: ((answer: QuestionAnswer | null) => void) | null = null;
  let resolveConfirm: ((choice: number | 'abort') => void) | null = null;
  // Confirms asked while one is open, shown in turn: a second over the first would orphan the
  // first's promise and hang its submit (#993). Two tabs can each be asked about a line.
  const waitingConfirms: (() => void)[] = [];
  let stashed: Partial<Record<Side, Message[]>> = {};
  let session: Session | null = null;
  const warmer = createPrefixWarmer();
  // The model a mode switch comes back to when the new mode has none of its own (#616): the
  // profile the session opened on, or 'default' once the model is unpinned.
  let ownProfile = 'default';
  // The user said which model this session runs, which outranks the per-mode map (#616).
  let modelPinned = false;
  let startedAt = Date.now();
  let conversation = 0;
  let stopped = false;
  let sessionPath: string | null = null;
  // The file whose marker this process holds (store/sessionlock.ts) — the same as `sessionPath`
  // whenever that file is one it claimed, and null when the continuation is a copy of somebody
  // else's session, or a new conversation, or a root save left where it is.
  let sessionLock: string | null = null;
  // The file a resume has claimed and is still reading.
  let resumingPath: string | null = null;
  // The process's first transcript shares the debug log's name (#761); a later one gets its own.
  let stemClaimed = false;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let saveQueued = false;
  // Writes run one after another: two in flight could rename out of order and leave the older
  // snapshot on disk.
  let saveChain: Promise<void> = Promise.resolve();
  let saveFailed = false;
  // The real-turn count a resume loaded. Nothing is written until the conversation grows past it,
  // so opening a session and leaving neither copies a /save file into the project nor re-stamps
  // a project session as the newest.
  let saveHold: number | null = null;
  // Where the session's folder sits in its repo, kept current at boot and on every move (#1426).
  // Null outside a git repo or before the folder was looked up; the header records it when known.
  let cwdPlace: { cwd: string; place: RepoPlace | null } | null = null;
  // Set when a resumed session opened in a different folder than it last ran in (#1426): the next
  // model message is prefixed with it, since the conversation's paths still name the old folder.
  let openedElsewhere: { from: string; to: string } | null = null;
  const historyRoot = opts.historyRoot ?? ROOT_HISTORY_DIR;
  const listeners = new Set<() => void>();
  // Whatever is running: a turn, a shell command or an MCP call.
  let aborter: AbortController | null = null;
  // The running turn's background registry (#1520), handed in by the loop when the turn builds it
  // and cleared when the turn ends: it lives exactly as long as its turn, so /bg can only ever reach
  // the tasks of the turn that is running.
  let turnBackground: BackgroundTasks | null = null;
  // Shell-mode runs since the last prompt, prepended to the next one (agent/shellruns.ts).
  let heldShellRuns: ShellRun[] = [];
  // A hint the user declined once is noise the second time, and the user who wanted it typed the
  // slash command instead.
  const hintedSkills = new Set<string>();
  // The status is still idle while a prompt expands, which can wait on the network for a pasted
  // link, so a second Enter would otherwise start a second turn.
  let submitting = false;
  // The prompt being expanded. Its own controller: `aborter` belongs to a busy turn, and the status
  // is still idle here. Without it a vision request, which has no time limit, would hold the
  // session in `preparing` with every later prompt queued behind it.
  let expander: AbortController | null = null;

  let live: LiveTurn = emptyLive();
  // Streamed text, held as the chunks the deltas carried and joined into `live` only when the text
  // is read. A delta arrives per SSE chunk — hundreds a second on a fast engine — and appending
  // each one to the string copies the whole reply every time: O(n²) over a long answer, with the
  // garbage collected mid-stream, which is what the frame times showed as stutter. Reads happen per
  // painted frame (the live-region flush) and at every place that needs the text as it stands right
  // now: a loop break's frozen copy, a front end reading `live`. The joined result is the same
  // string object until another chunk arrives, which is what the live region's row memo compares
  // on — and nothing here is held back: `live` is always the turn as it stands at the read.
  let contentChunks: string[] = [];
  let reasoningChunks: string[] = [];
  let toolChunks: string[] = [];
  const foldLiveText = (): void => {
    if (contentChunks.length) {
      live = { ...live, content: live.content + contentChunks.join('') };
      contentChunks = [];
    }
    if (reasoningChunks.length) {
      live = { ...live, reasoning: live.reasoning + reasoningChunks.join('') };
      reasoningChunks = [];
    }
    if (toolChunks.length) {
      if (live.tool) {
        const { name, output } = live.tool;
        live = { ...live, tool: { name, output: output + toolChunks.join('') } };
      }
      toolChunks = [];
    }
  };
  // How much text a channel holds right now: what is already folded into `live` plus the chunks
  // still waiting to be joined. Read once per delta, for the `at` it carries. Summing the chunks
  // is O(chunks), not O(text) — the fold they are waiting for is the O(text) one this avoids.
  const channelLen = (folded: string, chunks: string[]): number =>
    chunks.reduce((n, c) => n + c.length, folded.length);
  let callsStarted = 0;
  const liveListeners = new Set<(change: LiveChange) => void>();
  const notifyLive = (change: LiveChange): void => {
    for (const listener of [...liveListeners]) {
      try {
        listener(change);
      } catch {
        liveListeners.delete(listener);
      }
    }
  };
  const setLive = (next: Partial<LiveTurn>, type: 'live' | 'usage' = 'live'): void => {
    // A change that overwrites a channel drops that channel's pending chunks instead of joining
    // them first: a clear after a commit would otherwise build a string it immediately throws away.
    if ('content' in next) contentChunks = [];
    if ('reasoning' in next) reasoningChunks = [];
    if ('tool' in next) toolChunks = [];
    foldLiveText();
    live = { ...live, ...next };
    notifyLive({ type });
  };
  const pendingHidden = (): boolean => snapshot.approval !== null || snapshot.question !== null;
  // A chunk for another tool than the one streaming starts a block of its own.
  const liveToolProgress = (chunk: string, name: string): void => {
    if (live.tool && live.tool.name === name) {
      const at = channelLen(live.tool.output, toolChunks);
      toolChunks.push(chunk);
      notifyLive({ type: 'delta', channel: 'tool', text: chunk, at });
      return;
    }
    setLive({ tool: { name, output: chunk } });
  };

  const set = (next: Partial<ControllerSnapshot>): void => {
    const hiddenBefore = pendingHidden();
    const was = snapshot.status;
    snapshot = { ...snapshot, ...next };
    // Derived here, so no route to a busy status can leave the turn timer behind.
    if (snapshot.status !== was)
      snapshot.busySince = snapshot.status === 'busy' ? Date.now() : null;
    for (const listener of listeners) listener();
    // After the snapshot listeners, so a front end has the dialog before the row it hides.
    if (live.pending && hiddenBefore !== pendingHidden()) notifyLive({ type: 'live' });
    // Only these two changes mean there is news to save.
    if ('messages' in next || 'status' in next) saveSoon();
  };
  // Every side's scrollback, whichever one is on screen.
  const bothSides = (): Record<Side, Message[]> => {
    const onScreen = modeSide(snapshot.mode);
    const out = {} as Record<Side, Message[]>;
    for (const side of SIDES) {
      out[side] = side === onScreen ? snapshot.messages : (stashed[side] ?? []);
    }
    return out;
  };
  const projectDir = (): string | null =>
    session ? projectHistoryDir(session.bundle.cwd, opts.historyRoot) : null;
  // The basename only: enough to find the transcript under history/, no home path in the log.
  const logSessionFile = (path: string): void =>
    debugLog(`[reika:debug] session file=${basename(path)}`);
  const stopSaveTimer = (): void => {
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = null;
  };
  // Give back the marker on the file this process was writing, before the conversation moves on to
  // another one. Only a session that is actually written takes a marker: with auto-save off
  // nothing goes to disk, so there is nothing to guard and no file to leave behind.
  // After the writes already queued: given back sooner, another Reika could read the file before
  // the last of them landed and later save over it.
  const handBack = (): void => {
    const path = sessionLock;
    sessionLock = null;
    if (!path) return;
    void saveChain.then(() => {
      if (path !== sessionLock && path !== resumingPath) releaseSession(path);
    });
  };
  const claimForResume = (path: string, keepFile: boolean): SessionClaim | null =>
    keepFile && session?.getSnapshot().config.autosave ? claimSession(path) : null;
  // Whether a file sits directly in one of the history root's project directories, rather than
  // being a manual /save at the root (#1426): only a project file continues in place.
  const inProjectsDir = (path: string): boolean =>
    dirname(dirname(path)) === join(historyRoot, 'projects');
  // Where the session's folder sits in its repo, from the boot/move lookup when it is the folder
  // the header is for. The header is built synchronously, so it cannot look the folder up here.
  const placeForHeader = (cwd: string): RepoPlace | null =>
    cwdPlace?.cwd === cwd ? cwdPlace.place : null;
  const saveNow = (): Promise<void> => {
    stopSaveTimer();
    const dir = projectDir();
    if (!session || !dir || !session.getSnapshot().config.autosave) return saveChain;
    const all = bothSides();
    const saved = {
      agent: forAutosave(all.agent),
      chat: forAutosave(all.chat),
      basic: forAutosave(all.basic),
    };
    const turns = SIDES.reduce((n, side) => n + countRealTurns(saved[side]), 0);
    // Nothing typed yet: the launch notices alone are not a session worth listing.
    if (turns === 0 || turns <= (saveHold ?? 0)) return saveChain;
    saveHold = null;
    if (sessionPath === null) {
      const stem = stemClaimed ? undefined : processSessionStem();
      stemClaimed = true;
      const fresh = newSessionPath(dir, new Date(), stem);
      // The stem ends in random hex, so no live Reika can already have this file; the marker is
      // only here so that the next one to open the session sees this process still has it.
      claimSession(fresh);
      sessionLock = fresh;
      sessionPath = fresh;
      logSessionFile(sessionPath);
      // Nothing in the snapshot moved, but a front end that marks the current session must hear
      // that this one now has a file.
      for (const listener of listeners) listener();
    }
    const path = sessionPath;
    const meta = transcriptMeta(session, saved.agent, snapshot.status === 'busy');
    saveChain = saveChain
      .then(() => writeSession(path, saved, meta))
      .catch((e: unknown) => {
        // Said once: a full disk fails every save the same way, and the session itself is fine.
        if (saveFailed) return;
        saveFailed = true;
        append({
          role: 'system',
          tone: 'warn',
          content: `auto-save failed: ${(e as Error).message} — /resume won't have this session; /save still works.`,
        });
      });
    return saveChain;
  };
  // At once on the first real prompt (a session exists from the moment it is typed) and whenever
  // nothing is running; while a turn runs, at most once per interval, so a crash loses seconds of
  // a long turn without a write per round. One decision per tick, however many changes it held.
  const saveSoon = (): void => {
    if (saveQueued) return;
    saveQueued = true;
    queueMicrotask(() => {
      saveQueued = false;
      if (!session?.getSnapshot().config.autosave) return;
      if (snapshot.status !== 'busy' || sessionPath === null) {
        void saveNow();
        return;
      }
      saveTimer ??= setTimeout(() => {
        saveTimer = null;
        void saveNow();
      }, AUTOSAVE_INTERVAL_MS);
    });
  };
  // What `newConversation` and a resume both drop beside the conversation itself.
  const freshMeasurements = (): Partial<ControllerSnapshot> => {
    shrinkEvents = [];
    return {
      usage: { promptTokens: 0, completionTokens: 0 },
      lastUsage: null,
      estimatedContext: null,
      shrink: { sheds: 0, folds: 0 },
    };
  };
  // The header both /save and the auto-save write; `msgs` is what the file's body holds. The
  // active profile's model and server, so it names what was actually running, not the default.
  const transcriptMeta = (s: Session, msgs: Message[], midTurn: boolean): TranscriptMeta => {
    const cfg = s.getSnapshot().config;
    const profile = cfg.profiles[s.profile] ?? cfg.profiles.default;
    const place = placeForHeader(s.bundle.cwd);
    return buildTranscriptMeta({
      msgs,
      model: profile.model,
      baseURL: profile.baseURL,
      cwd: s.bundle.cwd,
      ...(place ? { repo: place.repo, rel: place.rel } : {}),
      mode: snapshot.mode,
      midTurn,
      status: {
        totals: snapshot.usage,
        lastUsage: snapshot.lastUsage,
        estimatedContext: snapshot.estimatedContext,
        shrink: s.shrink,
        shrinkEvents,
        contextWindow: profile.contextWindow ?? cfg.contextWindow,
        // The session's reserve is the learned one (#551), the number the next round compacts at.
        minGenTokens: s.config.minGenTokens ?? profile.minGenTokens,
      },
    });
  };
  const counted = (approved: boolean): Approvals => ({
    approved: snapshot.approvals.approved + (approved ? 1 : 0),
    declined: snapshot.approvals.declined + (approved ? 0 : 1),
  });
  const config = () => session?.getSnapshot().config ?? null;
  const autoApprove = (): AutoApproveMode =>
    effectiveAutoApprove(config(), snapshot.sessionAutoApprove);
  const unattended = (): boolean => snapshot.sessionUnattended ?? config()?.unattended === true;
  const append = (...messages: Message[]): void => {
    if (messages.length > 0) set({ messages: [...snapshot.messages, ...messages] });
  };

  // `picked` is the user's own choice, which pins the session to it and is remembered. A switch
  // a mode makes is neither: its model is re-derived from REIKA_MODE_MODELS at every launch, and
  // saving it would strand the next session there after the map changed.
  const switchModel = (target: string, echo: Message | undefined, picked: boolean): void => {
    const cfg = config();
    const next = cfg?.profiles[target];
    if (!session || !cfg || !next) return;
    const kind = cfg.models.map(m => m.toLowerCase()).includes(target) ? 'model' : 'profile';
    // The tok/s chip describes the model that produced it (#204), so it goes with any switch: one
    // the user picked or one a mode change brought.
    if (snapshot.decodeRate !== undefined) set({ decodeRate: undefined });
    // Not awaited: the switch is instant, and a turn submitted before the window probe (#417)
    // answers runs without a window, as it would have anyway.
    void session.setProfile(target).then(notices => append(...notices));
    if (picked) {
      modelPinned = true;
      opts.remember({ profile: target });
    }
    append(...(echo ? [echo] : []), {
      role: 'system',
      content: next.adhoc
        ? `Switched to model '${next.model}' — not in your config; using it anyway on ${next.baseURL}`
        : `Switched to ${kind} '${target}' (${next.model})`,
    });
  };
  // A mode without a model of its own comes back to the session's, so plan → agent is a round
  // trip. Nothing moves for a pinned model or for shell, which reaches no model.
  const applyModeModel = (): void => {
    const cfg = config();
    if (!session || !cfg || modelPinned) return;
    const target = modeSwitchProfile(cfg, snapshot.mode, ownProfile);
    if (!target || target === session.profile || !cfg.profiles[target]) return;
    switchModel(target, undefined, false);
  };
  const setMode = (mode: Mode): void => {
    if (mode === snapshot.mode) return;
    set({ mode });
    modeChanged();
  };
  // Every route to a new mode ends here, so the saved state and the mode's model cannot miss one.
  // Chat and shell are not modes a session can open in, so they leave the last work mode saved.
  const modeChanged = (): void => {
    const persisted = persistableMode(snapshot.mode);
    if (persisted) opts.remember({ mode: persisted });
    applyModeModel();
  };

  const logApproval = (
    request: ApprovalRequest,
    answer: ApprovalAnswer,
    via: ApprovalVia,
    asked: { always?: boolean; waitedMs?: number } = {},
  ): void =>
    debugLog(
      `[reika:debug] ${formatApproval({ request, mode: autoApprove(), answer, via, ...asked })}`,
    );
  const requestApproval = (request: ApprovalRequest): Promise<ApprovalAnswer> => {
    // `bypass` never reaches here: a turn in that mode runs with no gate at all.
    if (autoApproves(autoApprove(), request)) {
      logApproval(request, true, 'auto');
      set({ approvals: counted(true) });
      return Promise.resolve(true);
    }
    // A dialog nobody answers stalls the turn until morning, so it is declined the way headless
    // declines; the tool's own summary says why.
    if (unattended()) {
      unattendedDeclines.push(request);
      logApproval(request, false, 'unattended');
      set({ approvals: counted(false) });
      return Promise.resolve(false);
    }
    return new Promise(resolve => {
      resolveApproval = resolve;
      approvalOpenedAt = Date.now();
      set({ approval: request });
    });
  };
  const openQuestion = (request: QuestionRequest): Promise<QuestionAnswer | null> =>
    new Promise(resolve => {
      resolveQuestion = resolve;
      set({ question: request });
    });
  const openConfirm = (spec: ConfirmSpec): Promise<number | 'abort'> =>
    new Promise(resolve => {
      if (stopped) return resolve('abort');
      const show = (): void => {
        resolveConfirm = resolve;
        set({ confirm: spec });
      };
      if (resolveConfirm) waitingConfirms.push(show);
      else show();
    });
  const setStatus = (status: ControllerStatus): void => {
    if (status !== snapshot.status) set({ status });
  };

  // The poll only shells out to git (cheap, local); the `gh` lookup behind it is cached per branch,
  // so a branch switched in another terminal shows within a tick without hammering the network.
  // The cache hands back the same object while it is fresh, so an unchanged PR sets nothing.
  let prTimer: ReturnType<typeof setInterval> | null = null;
  const checkPr = async (): Promise<void> => {
    const s = session;
    if (!s || s.getSnapshot().config.prBadge === false) return;
    const next = await resolvePr(s.bundle.cwd, Date.now());
    if (next !== snapshot.pr) set({ pr: next });
  };
  const startPrPoll = (): void => {
    if (!opts.pollPr || prTimer) return;
    void checkPr();
    prTimer = setInterval(() => void checkPr(), PR_POLL_MS);
    prTimer.unref?.();
  };

  const attachSession = (attached: Session, own: string): void => {
    session = attached;
    ownProfile = own;
    // A session opens on the agent side; one launched in chat or basic must hold that side instead.
    const startSide = modeSide(snapshot.mode);
    if (startSide !== 'agent') attached.switchSide(startSide);
    startPrPoll();
  };
  const createSession = opts.createSession ?? createRealSession;
  const boot = async (input: BootInput): Promise<Session | null> => {
    try {
      const cfg = input.loadConfig();
      // Resolved before the session is created so the window probe and the splash describe the
      // model it actually opens on.
      const started = launchProfiles(cfg, snapshot.mode, input.lastState, input.profile);
      input.onConfig?.(cfg);
      // Unattended (#526): ask_user would open a dialog nobody answers, so it is not offered.
      const s = await createSession({
        cwd: input.cwd,
        config: cfg,
        profile: started.profile,
        canAsk: !cfg.unattended,
      });
      attachSession(s, started.own);
      cwdPlace = { cwd: s.bundle.cwd, place: await repoPlace(s.bundle.cwd) };
      modelPinned = started.named;
      input.onSession?.(s, { profile: started.profile, own: started.own });
      // Startup only: a later /model switch reports its own window in /stats.
      const runtime = s.config;
      // The window/reserve arithmetic goes to the log always; the scrollback hears of it only
      // under the floor (#262).
      debugLog(formatBudget(s.bundle, runtime));
      append(
        ...buildLaunchNotices({
          facts: {
            model: runtime.model,
            limitsNotice: s.limitsNotice,
            windowNotice: s.windowNotice,
            budgetWarning: budgetWarning(s.bundle, runtime),
            offline: s.offline,
            searchNotice: s.searchNotice,
            mcpNotices: s.mcpNotices,
          },
          config: cfg,
          mode: snapshot.mode,
          defaultMode: input.defaultMode,
          // A named profile was asked for just now, so it is not announced as resumed.
          profile: started.named ? 'default' : started.profile,
        }),
        ...(started.notice
          ? [
              {
                role: 'system' as const,
                content: started.notice,
                tone: 'warn' as const,
                skipAutosave: true,
              },
            ]
          : []),
      );
      setStatus('idle');
      return s;
    } catch (e) {
      set({ status: 'error', error: (e as Error).message });
      return null;
    }
  };

  const runTurn = async (
    text: string,
    turn: TurnOptions,
    front: TurnFrontEnd,
  ): Promise<Message[]> => {
    const s = session;
    const cfg = config();
    if (!s || !cfg || stopped) return [];
    let notices = turn.notices ?? [];
    const activeMode = turn.mode ?? snapshot.mode;
    // A resumed session that opened somewhere else tells the model so with its next message
    // (#1426). Prefixed to the user's text, as shell-mode runs are: their message has no request
    // of its own beside the conversation it continues.
    // A /compact turn sends no user message, so the note waits for one that does.
    let input = text;
    let display = turn.display;
    if (openedElsewhere && !turn.manualCompact) {
      display ??= text;
      input = `${folderMovedBlock(openedElsewhere.from, openedElsewhere.to)}\n\n${input}`;
      openedElsewhere = null;
    }
    return s.submit(input, {
      mode: activeMode,
      // What this turn is recorded as on its prompt, which is not always what it runs as.
      recordAs: turnMode(snapshot.mode, activeMode),
      display,
      skill: turn.skill,
      nativeImages: turn.nativeImages,
      manualCompact: turn.manualCompact,
      declinedUrls: turn.declinedUrls,
      requestApproval:
        cfg.autoApprove === 'bypass' ? undefined : (front.requestApproval ?? requestApproval),
      requestQuestion: front.requestQuestion ?? openQuestion,
      isUnattended: unattended,
      onTurnStart: () => {
        setStatus('busy');
        // The plan checklist is cleared too; the turn's seed restores it when a plan is in history.
        setLive({ ...emptyLive(), phase: 'thinking' });
        front.onTurnStart?.();
        aborter = new AbortController();
        return aborter.signal;
      },
      onTurnError: e => {
        append({ role: 'error', content: e.message });
      },
      onTurnEnd: () => {
        // After the final reply, so a glance at the end of a night's scrollback shows what is left.
        const declined = formatUnattendedDeclines(unattendedDeclines.splice(0));
        if (declined) append({ role: 'system', content: declined, tone: 'warn' });
        // The checklist outlives its turn, so the user sees what is left before continuing.
        setLive({ ...emptyLive(), plan: live.plan });
        front.onTurnEnd?.();
        setStatus('idle');
        aborter = null;
      },
      events: {
        ...front.events,
        onContentDelta: delta => {
          const at = channelLen(live.content, contentChunks);
          contentChunks.push(delta);
          notifyLive({ type: 'delta', channel: 'content', text: delta, at });
          front.events?.onContentDelta?.(delta);
        },
        onReasoningDelta: delta => {
          const at = channelLen(live.reasoning, reasoningChunks);
          reasoningChunks.push(delta);
          notifyLive({ type: 'delta', channel: 'reasoning', text: delta, at });
          front.events?.onReasoningDelta?.(delta);
        },
        onToolProgress: (chunk, tool) => {
          liveToolProgress(chunk, tool);
          front.events?.onToolProgress?.(chunk, tool);
        },
        onToolStart: name => {
          callsStarted += 1;
          setLive({ pending: { name, since: now(), call: callsStarted } });
          front.events?.onToolStart?.(name);
        },
        onPhase: phase => {
          // Leaving the thinking phase ends the reasoning block the hint was about.
          setLive({ phase, ...(phase !== 'thinking' ? { looping: false } : {}) });
          front.events?.onPhase?.(phase);
        },
        onSubagent: subagent => {
          // The nested task message draws the call's row above itself, so the live one ends here.
          setLive({ subagent, ...(subagent ? { pending: null } : {}) });
          front.events?.onSubagent?.(subagent);
        },
        onSubagentRows: subagents => {
          setLive({ subagents });
          front.events?.onSubagentRows?.(subagents);
        },
        onCompactionNote: note => {
          setLive({ note });
          front.events?.onCompactionNote?.(note);
        },
        onTypecheck: typechecking => {
          setLive({ typechecking });
          front.events?.onTypecheck?.(typechecking);
        },
        onRecovering: recovering => {
          setLive({ recovering });
          front.events?.onRecovering?.(recovering);
        },
        onBackgroundWait: backgroundWait => {
          setLive({ backgroundWait });
          front.events?.onBackgroundWait?.(backgroundWait);
        },
        onBackgroundRunning: backgroundRunning => {
          setLive({ backgroundRunning });
          front.events?.onBackgroundRunning?.(backgroundRunning);
        },
        // Not forwarded to the front end: the registry is a live object, and a front end that wants
        // one stopped asks the controller (`stopBackgroundTasks`), which is what /bg calls (#1520).
        onBackground: background => {
          turnBackground = background ?? null;
        },
        onPlanProgress: steps => {
          // Copied: the loop mutates its tracker array in place.
          setLive({ plan: steps.map(step => ({ ...step })) });
          front.events?.onPlanProgress?.(steps);
        },
        onPromptProgress: progress => {
          setLive({ promptProgress: progress ?? null });
          front.events?.onPromptProgress?.(progress);
        },
        onToolCallProgress: progress => {
          setLive({ callProgress: progress ?? null });
          front.events?.onToolCallProgress?.(progress);
        },
        onRateLimitWait: rateLimitWait => {
          setLive({ rateLimitWait });
          front.events?.onRateLimitWait?.(rateLimitWait);
        },
        onStreamStall: (streamStall, offline, noDataMs) => {
          setLive({ streamStall, streamStallOffline: offline, streamStallNoData: noDataMs });
          front.events?.onStreamStall?.(streamStall, offline, noDataMs);
        },
        onLiveUsage: usage => {
          setLive({ usage: usage ?? null }, 'usage');
          front.events?.onLiveUsage?.(usage);
        },
        onReasoningStatus: looping => {
          setLive({ looping });
          front.events?.onReasoningStatus?.(looping);
        },
        onReasoningReset: () => {
          // A loop-break recovery (#55): what had streamed is frozen into the scrollback where it
          // stood, so the next round streams into a fresh block. The compaction note round streams
          // as content and commits as a notice, which clears no content, so content goes too.
          foldLiveText();
          const frozen = frozenStreamMessage({
            content: live.content,
            reasoning: live.reasoning,
            note: live.note,
            nested: live.subagent,
          });
          // Cleared before the frozen copy lands, or one frame draws the text twice (#985).
          setLive({ content: '', reasoning: '', looping: false });
          if (frozen) append(frozen);
          front.events?.onReasoningReset?.();
        },
        onUsage: u => {
          const t = snapshot.usage;
          set({
            // The gauge and cache chip read lastUsage, and an estimate has no real count for either.
            ...(u.estimated ? {} : { lastUsage: u }),
            usage: {
              promptTokens: t.promptTokens + u.promptTokens,
              completionTokens: t.completionTokens + u.completionTokens,
              ...(u.cachedTokens != null
                ? { cachedTokens: (t.cachedTokens ?? 0) + u.cachedTokens }
                : t.cachedTokens != null
                  ? { cachedTokens: t.cachedTokens }
                  : {}),
              ...(u.estimated || t.estimated ? { estimated: true } : {}),
            },
          });
          // The real count is in; the estimate it replaces is shown no more.
          if (live.usage !== null) setLive({ usage: null }, 'usage');
          front.events?.onUsage?.(u);
        },
        onContextEstimate: tokens => {
          set({ estimatedContext: tokens });
          front.events?.onContextEstimate?.(tokens);
        },
        onShrink: (event, counts) => {
          // The last reported prompt size predates the shed/fold, and the gauge prefers it over
          // the estimate — so /compact, with no request after its fold, kept the pre-fold fill.
          set({ shrink: counts, lastUsage: null });
          // Stamp the turn the way the status line counts turns (assistant messages so far), so
          // the saved event lines up with the `turn N` a reader sees in the header.
          const turnNumber = snapshot.messages.filter(m => m.role === 'assistant').length + 1;
          shrinkEvents = [...shrinkEvents, { turn: turnNumber, ...event }];
          front.events?.onShrink?.(event, counts);
        },
        onDecodeRate: rate => {
          set({ decodeRate: rate });
          front.events?.onDecodeRate?.(rate);
        },
        onMessage: msg => {
          if (msg.role === 'assistant') setLive({ content: '', reasoning: '' });
          // The result the pending row stood in for has landed.
          else if (msg.role === 'tool') setLive({ tool: null, pending: null });
          front.onMessage?.(msg);
          if (msg.role === 'tool') {
            // Keeps `@` autocomplete current with files the model writes this turn, so a
            // just-created file is attachable without a restart or /cd. The diff path is relative
            // (write/edit emit `relative(cwd, …)`), matching fileIndex. addFileToIndex no-ops on
            // existing/filtered paths.
            //
            // That relativeness is load-bearing, not incidental: `ignore` throws a RangeError on an
            // absolute path, so an out-of-project write would take the turn down here. write/edit
            // keep a separate `display` string for the user- and model-facing text and never put
            // it on `diff.path`. A bash command's changes qualify the same way, minus deletions and
            // anything that reached outside cwd (`../` is exactly what `ignore` throws on).
            const written = [
              ...(msg.diff?.path ? [msg.diff.path] : []),
              ...(msg.changes?.files ?? [])
                .filter(f => f.kind !== 'deleted' && !f.path.startsWith('..'))
                .map(f => f.path),
            ];
            if (written.length > 0) {
              s.updateBundle(prev => {
                const next = written.reduce(
                  (idx, p) => addFileToIndex(idx, p, prev.ignore),
                  prev.fileIndex,
                );
                return next === prev.fileIndex ? prev : { ...prev, fileIndex: next };
              });
            }
          }
          if (msg.role === 'user' && notices.length > 0) {
            const flushed = notices;
            notices = [];
            append(msg, ...flushed);
            return;
          }
          append(msg);
        },
      },
    });
  };

  // Carries out what a turn command resolved to (agent/turncommands.ts): its lines, the mode
  // switch and the submit. The typed command is the turn's bubble, unless the turn emits no user
  // message and the command is echoed by hand.
  const runTurnCommand = async (
    cmd: TurnCommand,
    raw: string,
    echo: Message,
    front: TurnFrontEnd,
  ): Promise<void> => {
    if (cmd.kind === 'refuse') {
      append(echo, { role: 'system', content: cmd.content });
      return;
    }
    if (cmd.switchTo) setMode(cmd.switchTo);
    const before = cmd.before.map(n => ({ role: 'system' as const, ...n }));
    if (cmd.echo || before.length > 0) {
      append(...(cmd.echo ? [echo] : []), ...before);
    }
    // The override forces this turn's tools + promptMode regardless of a not-yet-flushed mode.
    await runTurn(
      cmd.modelText,
      {
        display: cmd.echo ? undefined : raw,
        mode: cmd.mode,
        manualCompact: cmd.manualCompact,
        skill: cmd.skill,
        notices: cmd.after.map(n => ({ role: 'system' as const, ...n })),
      },
      front,
    );
  };

  const runCommand = async (raw: string, front: CommandFrontEnd): Promise<void> => {
    const { name, args } = parseCommand(raw);
    // `meta` keeps this command echo in the scrollback but out of the model-facing history.
    const echo: Message = { role: 'user', content: raw, meta: true };

    if (name === 'clear' || name === 'new') {
      controller.newConversation(echo);
      return;
    }
    if (name === 'exit' || name === 'quit') {
      front.exit();
      return;
    }
    // The commands that only print (agent/replycommands.ts).
    const reply = resolveReplyCommand(name, {
      cwd: session?.bundle.cwd,
      skills: session?.bundle.skills ?? [],
      messages: snapshot.messages,
      usage: snapshot.usage,
      startedAt,
      approvals: snapshot.approvals,
      shrink: snapshot.shrink,
      mcpList: () => session?.mcp.list(),
      ...(front.helpKeys ? { helpKeys: front.helpKeys } : {}),
    });
    if (reply !== null) {
      append(echo, { role: 'system', content: reply });
      return;
    }
    // /agent, /plan and the other mode commands (agent/modes.ts). Text after the name is submitted
    // as the mode's first prompt, so `/plan <text>` is one line rather than two (#1437).
    const modeCommand = resolveModeCommand(name, {
      mode: snapshot.mode,
      busy: snapshot.status === 'busy',
      prompt: args,
    });
    if (modeCommand) {
      if (modeCommand.kind === 'refuse') {
        append(echo, { role: 'system', content: modeCommand.content });
        return;
      }
      if (modeCommand.kind === 'switch') {
        controller.transition(modeCommand.to, [
          // With a prompt to send, the typed line is the turn's own bubble; a bare switch has no
          // turn, so the echo is the only row it leaves.
          ...(modeCommand.prompt ? [] : [echo]),
          { role: 'system', content: modeCommand.banner },
          ...(modeCommand.notice
            ? [{ role: 'system' as const, content: modeCommand.notice, tone: 'warn' as const }]
            : []),
        ]);
      }
      if (modeCommand.prompt) await submitModePrompt(modeCommand.prompt, raw, front);
      return;
    }
    // /implement, /compact and /search end in a model turn. Search availability is read off the
    // session's own tool lists rather than re-derived from config, so it agrees with the offline
    // case too — that one is decided once at startup and never revisited.
    const turnCommand = resolveTurnCommand(name, args, {
      mode: snapshot.mode,
      implementMode: front.implementMode,
      searchAvailable: target => {
        const lists = session?.lists;
        return !!lists && turnTools(target, lists).some(t => t.name === 'search');
      },
      offline: isOffline,
    });
    if (turnCommand) {
      await runTurnCommand(turnCommand, raw, echo, front.turn);
      return;
    }
    // /copy reads the scrollback, never the model history: a reply the model can no longer see
    // (folded, or on the other side's stash) is still the user's to copy while it is on screen.
    if (name === 'copy') {
      const pick = pickCopyText(snapshot.messages, args);
      if ('error' in pick) {
        append(echo, { role: 'system', content: pick.error });
        return;
      }
      const wrote = await writeClipboardText(pick.text);
      append(echo, copyReceipt(pick.label, wrote));
      return;
    }
    if (name === 'cd') {
      await controller.changeDirectory(args, echo);
      return;
    }
    if (name === 'worktree') {
      await runWorktree(args, raw, echo, front);
      return;
    }
    if (name === 'resume') {
      const list = await controller.resumeList(args);
      if ('reply' in list) {
        append(echo, { role: 'system', content: list.reply });
        return;
      }
      append(echo);
      front.pickSession(list);
      return;
    }
    if (name === 'save') {
      await controller.saveTranscript(args.trim().toLowerCase() === '--raw', echo);
      return;
    }
    // /bg [id] (#1520): drops the running turn's background tasks, or one, and nothing else. The tasks are per-turn
    // and the registry is the turn's own, so an idle /bg has nothing to stop and says so rather than
    // looking like it did something. The model is not sent a round about it: the user stopped waiting,
    // and a round after that would be spent on work they just cancelled.
    if (name === 'bg') {
      const outcome = controller.stopBackgroundTasks(args);
      append(
        echo,
        ...('refused' in outcome
          ? [
              {
                role: 'system' as const,
                tone: 'info' as const,
                emphasis: 'lead' as const,
                content: outcome.refused,
              },
            ]
          : outcome.stopped.map(t => ({
              role: 'system' as const,
              tone: 'info' as const,
              emphasis: 'lead' as const,
              content: backgroundStopReceipt(t, 'user'),
            }))),
      );
      return;
    }
    // /approvals, /unattended and /anon (agent/togglecommands.ts). The bare command asks (#625);
    // cancelling changes nothing and leaves the echo as the only record, like a dismissed picker.
    const toggle = controller.toggleCommand(name, args);
    if (toggle) {
      if (toggle.kind === 'reply') {
        append(echo, { role: 'system', content: toggle.content });
        return;
      }
      let on: boolean;
      if (toggle.kind === 'ask') {
        const spec = toggleConfirmSpec({ title: toggle.title, subtitle: toggle.subtitle });
        const initial = toggle.currentlyOn ? TOGGLE_ON : TOGGLE_OFF;
        const choice = await (front.ask ? front.ask(spec, initial) : openConfirm(spec));
        if (choice === 'abort' || choice === TOGGLE_CANCEL) {
          append(echo);
          return;
        }
        on = choice === TOGGLE_ON;
      } else {
        on = toggle.on;
      }
      await controller.setToggle(toggle.toggle, on, echo);
      return;
    }
    if (name === 'model') {
      if (!config()) {
        append(echo, { role: 'system', content: 'config not loaded' });
        return;
      }
      if (args.trim()) {
        controller.pickModel(args, echo);
        return;
      }
      // Bare /model is the picker. The echo lands now so the command shows in the scrollback even
      // if the picker is dismissed.
      const targets = controller.modelTargets();
      append(echo);
      front.pickModel(targets);
      return;
    }
    // An MCP tool (#265) before a skill: the two share one dispatch point, and a command name
    // carries a colon, which no built-in or skill does — the shapes cannot collide.
    const mcpCommand = session?.mcp.commands.find(c => c.name === name);
    if (mcpCommand) {
      await controller.runMcpCommand(raw, mcpCommand, args);
      return;
    }
    // No echo for a skill: unlike the UI-only commands above it runs a real turn, and runTurn
    // emits its own user message rendered from `raw` — the bubble reads `/issue 14` while the
    // model receives the skill body. Pre-appending would double it.
    const skillCommand = resolveSkillCommand(name, args, {
      skills: session?.bundle.skills ?? [],
      mode: snapshot.mode,
      pastes: front.pastes,
    });
    if (skillCommand) {
      await runTurnCommand(skillCommand, raw, echo, front.turn);
      return;
    }
    append(echo, { role: 'system', content: unknownCommandText(name) });
  };

  // The decide* questions resolve to their answer, 'abort' for a dismissed dialog, or undefined
  // when nothing needed asking.
  const ask = (front: InputFrontEnd, spec: ConfirmSpec): Promise<number | 'abort'> =>
    front.ask ? front.ask(spec) : openConfirm(spec);

  // The skill the user's own words route to (#425). A strong match is asked about rather than
  // injected: the user is the classifier, and the keyword matcher's false positives (a prompt
  // that merely opens with the skill's noun) stop costing a turn.
  const decideSkillRoute = async (
    prompt: string,
    mode: Mode,
    front: InputFrontEnd,
  ): Promise<string | null | 'abort' | undefined> => {
    const cfg = config();
    if (!session || !cfg) return undefined;
    // Every model mode but chat asks (#565). Plan mode asks too — its prompt already keeps an
    // applied body from turning into edits.
    const match = skillToConfirm(prompt, {
      skills: session.bundle.skills,
      skillAuto: cfg.skillAuto,
      mode,
      contextWindow: cfg.profiles[session.profile]?.contextWindow ?? cfg.contextWindow,
    });
    if (!match) return undefined;
    const choice = await ask(front, skillConfirmSpec(match));
    return choice === 'abort' ? 'abort' : choice === CONFIRM_ACCEPT ? match.skill.name : null;
  };

  // The pasted-link confirm (#448, #1307): a URL the prompt is not a request for — one inside a
  // pasted error, a log line, a link that merely starts or ends the prompt — is asked about rather
  // than fetched, since a GET on a confirm or tracking link has already acted. A URL the prompt IS
  // a request for (agent/pastedurls.ts's shape gate) needs no dialog unless the mode is 'always'.
  // Only the row that says not to open them refuses the turn's own fetch_url calls on those links.
  const decidePastedUrls = async (
    prompt: string,
    mode: Mode,
    front: InputFrontEnd,
  ): Promise<PastedUrlAnswer | 'abort' | undefined> => {
    const cfg = config();
    if (!cfg) return undefined;
    const urls = urlsToConfirm(prompt, { pasteFetch: cfg.pasteFetch, mode });
    if (!urls) return undefined;
    const choice = await ask(front, pastedUrlConfirmSpec(urls));
    return choice === 'abort' ? 'abort' : pastedUrlAnswer(choice);
  };

  // Which mode /implement hands the plan to (#561). Asked only from plan mode, where the old answer
  // was always agent; elsewhere /implement stays in (or maps from) the current mode as before.
  const decideImplementMode = async (
    prompt: string,
    front: InputFrontEnd,
  ): Promise<ImplementMode | 'abort' | undefined> => {
    if (snapshot.mode !== 'plan' || !isImplementCommand(prompt)) return undefined;
    front.beforeImplementQuestion?.();
    const choice = await ask(front, implementModeConfirmSpec());
    return choice === 'abort' ? 'abort' : IMPLEMENT_MODES[choice];
  };

  // Every question a line can raise before it is sent, in one order whether it runs now or is
  // queued. Before the expansions, so no fetch precedes the question.
  const askSubmitAnswers = async (
    line: string,
    front: InputFrontEnd,
    carried: SubmitAnswers = {},
  ): Promise<SubmitAnswers | 'abort'> => {
    // A shell command, not a prompt: a link or a skill's words in it are its arguments.
    if (isShellShortcut(line, snapshot.mode)) return {};
    // `/plan <text>` (#1437) and `/worktree <name> <prompt>` (#1425) are asked about their text,
    // in the mode it will run in, before the switch or the worktree is made.
    const modeLine = modePromptOf(line);
    const prompt = modeLine?.prompt ?? worktreePromptOf(line) ?? line;
    const mode = modeLine?.mode ?? snapshot.mode;
    const skill =
      carried.skill !== undefined ? carried.skill : await decideSkillRoute(prompt, mode, front);
    if (skill === 'abort') return 'abort';
    const fetchUrls =
      carried.fetchUrls !== undefined
        ? carried.fetchUrls
        : await decidePastedUrls(prompt, mode, front);
    if (fetchUrls === 'abort') return 'abort';
    const implementMode = carried.implementMode ?? (await decideImplementMode(line, front));
    if (implementMode === 'abort') return 'abort';
    return {
      ...(skill !== undefined ? { skill } : {}),
      ...(fetchUrls !== undefined ? { fetchUrls } : {}),
      ...(implementMode !== undefined ? { implementMode } : {}),
    };
  };

  // The prompt half of a mode command (`/plan <text>`, #1437), sent once the switch is made. A
  // skill command as the text runs the skill there (`/plan /issue 14`); anything else expands like
  // a typed prompt. The typed line is the turn's bubble, so nothing is printed twice.
  const submitModePrompt = async (
    prompt: string,
    raw: string,
    front: CommandFrontEnd,
  ): Promise<void> => {
    if (prompt.startsWith('/')) {
      const { name, args } = parseCommand(prompt);
      const skillCommand = COMMANDS.some(c => c.name === name)
        ? null
        : resolveSkillCommand(name, args, {
            skills: session?.bundle.skills ?? [],
            mode: snapshot.mode,
            pastes: front.pastes,
          });
      if (skillCommand) {
        const echo: Message = { role: 'user', content: raw, meta: true };
        await runTurnCommand(skillCommand, raw, echo, front.turn);
        return;
      }
    }
    await controller.submitPrompt(
      prompt,
      {
        answers: front.promptAnswers ?? {},
        display: raw,
        images: front.images ?? [],
        pastes: front.pastes,
        onStage: front.onStage ?? (() => {}),
        onBuilt: front.onImagesTaken,
        // The whole command goes back in the box, not only its text.
        onCancelled: () => front.onCancelled?.(raw),
      },
      front.turn,
    );
  };

  // `/worktree <name> [prompt]` (#1425): a worktree beside the repo on a new branch, and the
  // session moved into it, with no model call and no approval prompt — the user typed it. The git
  // half is agent/worktree.ts; the rest is what `/cd` does, then the prompt if there was one.
  const runWorktree = async (
    args: string,
    raw: string,
    echo: Message,
    front: CommandFrontEnd,
  ): Promise<void> => {
    const parsed = parseWorktreeArgs(args);
    if ('error' in parsed) {
      append(echo, { role: 'system', content: parsed.error });
      return;
    }
    const s = session;
    if (!s) return;
    const { name } = parsed;
    // Shell mode has no model to send a prompt to, so the text is reported below, not run.
    const prompt = modeTakesPrompt(snapshot.mode) ? parsed.prompt : '';
    const unsent = parsed.prompt !== '' && prompt === '';
    const old = s.bundle.cwd;
    // With a prompt the typed line is that turn's own bubble, so it is not echoed here too —
    // `/plan <text>`'s rule (#1437). Without one the echo is the only row the command leaves.
    // Any path that sends no prompt puts it back (`echoIfSending`), or the line would vanish.
    const early: Message[] = prompt ? [] : [echo];
    const echoIfSending = (): Message[] => (prompt ? [echo] : []);
    set({
      status: 'busy',
      messages: [
        ...snapshot.messages,
        ...early,
        { role: 'system', content: `Making worktree ${name}…` },
      ],
    });
    const running = new AbortController();
    aborter = running;
    const done = (): void => {
      if (aborter === running) aborter = null;
      set({ status: 'idle' });
    };
    const outcome = await makeWorktree(old, name, running.signal);
    if (outcome.kind === 'stop') {
      // git's own error is in the lines: stay put, and send no prompt.
      append(
        ...echoIfSending(),
        ...outcome.lines.map(line => ({ role: 'system' as const, ...line })),
      );
      done();
      return;
    }
    append(...outcome.lines.map(line => ({ role: 'system' as const, ...line })), {
      role: 'system',
      content: `Re-indexing ${outcome.path}…`,
    });
    try {
      const bundle = await bootstrap(outcome.path, s.bundle.repoMapBudget);
      if (running.signal.aborted) {
        append(...echoIfSending(), {
          role: 'system',
          content: `Cancelled. The worktree is at ${outcome.path}, and the session stayed in ${old}.`,
        });
        done();
        return;
      }
      s.updateBundle(() => bundle);
      cwdPlace = { cwd: bundle.cwd, place: await repoPlace(bundle.cwd) };
      openedElsewhere = null;
    } catch (e) {
      // Made, but not moved into: say where it is, so nothing is silently left behind.
      append(...echoIfSending(), {
        role: 'system',
        tone: 'warn',
        content: `The worktree is at ${outcome.path}, but the session could not move there: ${(e as Error).message}`,
      });
      done();
      return;
    }
    append(
      { role: 'system', content: `cwd is now ${outcome.path}` },
      // The receipt ends with the exact way back.
      { role: 'system', content: outcome.back },
    );
    // Another project's branch, maybe another PR.
    if (opts.pollPr) void checkPr();
    done();
    if (unsent) {
      append({
        role: 'system',
        tone: 'warn',
        content: `Shell mode has no model, so the text after ${name} was not run. Type it at the shell prompt.`,
      });
    }
    if (!prompt) return;
    // The skill was accepted against the old checkout's copy. One the new checkout would not match
    // is not applied, and sending the prompt without it is not what the user agreed to.
    const accepted = front.promptAnswers?.skill;
    if (accepted && matchSkill(prompt, s.bundle.skills)?.skill.name !== accepted) {
      append(echo, {
        role: 'system',
        tone: 'warn',
        content: `Skill /${accepted} does not apply in the new worktree (${outcome.path}) — a project skill that was never committed is not there. The prompt was not sent.`,
      });
      return;
    }
    // Looked up after the move, so a skill is the new checkout's copy: a project skill that was
    // never committed is not there, and says so rather than going to the model as text.
    if (prompt.startsWith('/')) {
      const { name: cmd } = parseCommand(prompt);
      const known =
        COMMANDS.some(c => c.name === cmd) || s.bundle.skills.some(skill => skill.name === cmd);
      if (!known) {
        append(echo, {
          role: 'system',
          tone: 'warn',
          content: `No skill /${cmd} in the new worktree (${outcome.path}) — a project skill that was never committed is not there. The prompt was not sent.`,
        });
        return;
      }
    }
    await submitModePrompt(prompt, raw, front);
  };

  // Consecutive repeats are one entry, as in a shell. Bounded by count and by size, since one line
  // can be a megabyte and every web tab is sent the whole list when it connects.
  const recordHistory = (...lines: string[]): void => {
    const next = [...snapshot.history];
    for (const line of lines) if (next[next.length - 1] !== line) next.push(line);
    if (next.length === snapshot.history.length) return;
    let chars = next.reduce((n, l) => n + l.length, 0);
    while (next.length > 1 && (next.length > MAX_HISTORY_ENTRIES || chars > MAX_HISTORY_CHARS)) {
      chars -= next.shift()!.length;
    }
    set({ history: next });
  };

  const submit = async (
    input: string,
    front: InputFrontEnd,
    carried?: SubmitAnswers,
  ): Promise<void> => {
    if (stopped) return;
    const trimmed = input.trim();
    // /save runs immediately even while a turn is in flight (#226): the point of saving mid-run is
    // to snapshot the conversation the moment something looks off and hand it to another agent,
    // without aborting the turn to get there. It only reads the scrollback and the counts, nothing
    // the loop is writing to. /bg runs immediately for the same reason (#1520): a turn held for a
    // background task is exactly when the user wants it, and queued behind that turn it would be
    // read after the turn had already stopped the task itself. Every other command still waits: the
    // rest either change what the running turn is doing (mode, model, cwd) or reset it. Before boot
    // there is nothing to save.
    const held = snapshot.status !== 'idle' || snapshot.preparing;
    if (session && held && (isSaveCommand(input) || isBackgroundStopCommand(input))) {
      front.onTaken(trimmed);
      recordHistory(trimmed);
      await runCommand(trimmed, front);
      return;
    }
    const refusal = shellShortcutRefusal(trimmed, snapshot.mode, front.images);
    if (refusal) {
      // Left in the box to fix. A replayed line has left it, so ↑ is the way back to that one.
      if (carried) recordHistory(trimmed);
      append({ role: 'system', content: refusal, tone: 'warn' });
      return;
    }
    // Held while a turn runs, another line is being prepared or the session boots, and replayed
    // through here once idle; the receipt records what was queued.
    if (!session || held) {
      const answers = await askSubmitAnswers(trimmed, front, carried);
      if (answers === 'abort') return;
      const msg = queuedMessage(trimmed, front.images, answers);
      if (!msg) return;
      front.onImagesTaken?.();
      controller.enqueue(msg);
      // The queued list is now the source of truth for it.
      front.onTaken();
      return;
    }
    set({ preparing: true });
    try {
      await runLine(trimmed, front, carried);
    } finally {
      set({ preparing: false });
    }
  };

  const runLine = async (
    trimmed: string,
    front: InputFrontEnd,
    carried?: SubmitAnswers,
  ): Promise<void> => {
    // Unconditional: commands and shell lines land here too. Frees the server slot for the real
    // request (the engine keeps already-processed KV on disconnect, so a cut warm still pays off).
    warmer.cancel('submit');
    // Before the box clears: the dialog sits over the input, and the prompt it is asking about
    // should still be visible underneath.
    const answers = await askSubmitAnswers(trimmed, front, carried);
    if (answers === 'abort' || stopped) return;
    const { skill: route, fetchUrls, implementMode } = answers;
    front.onTaken(trimmed || undefined);
    if (trimmed) recordHistory(trimmed);
    if (!trimmed) return;
    if (trimmed.startsWith('/')) {
      await runCommand(trimmed, {
        ...front,
        implementMode,
        promptAnswers: { skill: route, fetchUrls },
      });
      return;
    }
    if (snapshot.mode === 'shell') {
      await controller.runShell(expandPastes(trimmed, front.pastes), front.shell);
      return;
    }
    if (isShellShortcut(trimmed, snapshot.mode)) {
      const command = expandPastes(shellShortcutCommand(trimmed), front.pastes);
      await controller.runShell(command, front.shell, trimmed);
      return;
    }
    await controller.submitPrompt(
      trimmed,
      {
        answers: { skill: route, fetchUrls },
        images: front.images,
        pastes: front.pastes,
        onStage: front.onStage,
        onBuilt: front.onImagesTaken,
        onCancelled: front.onCancelled,
      },
      front.turn,
    );
  };

  // Every slash command that is not a built-in, as the suggestion list and the hint lookup read
  // them: a skill, or an MCP tool (#265) — to the user both are a slash command that is not a mode.
  // The MCP tool's hint comes from its schema (#1439), so what the list offers and what the input
  // box draws are the same string.
  const slashCommands = (): SkillEntry[] => [
    ...(session?.bundle.skills ?? []),
    ...(session?.mcp.commands ?? []).map(c => {
      const hint = mcpArgumentHint(c);
      return {
        name: c.name,
        description: `MCP ${c.server}${c.description ? ` · ${c.description}` : ''}`,
        ...(hint ? { argumentHint: hint.text, needsArgument: hint.needsArgument } : {}),
      };
    }),
  ];

  const controller: Controller = {
    getSnapshot: () => snapshot,
    subscribe: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get live() {
      // Every read is the turn as it stands: the pending chunks are joined here, never held back
      // for a frame (a loop break's frozen copy, a front end's own repaint — none of them is on the
      // display's tick, and none may see text that has already arrived missing).
      foldLiveText();
      return live.pending && pendingHidden() ? { ...live, pending: null } : live;
    },
    subscribeLive: listener => {
      liveListeners.add(listener);
      return () => {
        liveListeners.delete(listener);
      };
    },
    get runningCall() {
      return live.pending;
    },
    get messages() {
      return snapshot.messages;
    },
    get mode() {
      return snapshot.mode;
    },
    get status() {
      return snapshot.status;
    },
    setStatus,
    enqueue: message =>
      set({
        queue: [...snapshot.queue, message],
        messages: [
          ...snapshot.messages,
          {
            role: 'system',
            // `[Queued]` is the receipt's label — noticeLead tints the bracketed tag run in the
            // info color and leaves the queued text muted.
            content: queueReceipt(message),
            tone: 'info',
            emphasis: 'lead',
          },
        ],
      }),
    takeQueued: blockers => {
      // A replay under an approval or a confirm could open a second dialog over it. A question
      // only exists while a turn runs, which already holds the queue.
      const drainable = canDrain({
        idle: snapshot.status === 'idle',
        replaying: snapshot.replaying,
        preparing: snapshot.preparing,
        dialogOpen: snapshot.approval !== null || snapshot.confirm !== null,
        ...blockers,
      });
      const taken = drainable ? takeNext(snapshot.queue) : null;
      if (!taken) return null;
      set({ queue: taken.rest, replaying: true });
      return taken.next;
    },
    replayDone: () => {
      if (snapshot.replaying) set({ replaying: false });
    },
    get approval() {
      return snapshot.approval;
    },
    get question() {
      return snapshot.question;
    },
    get confirm() {
      return snapshot.confirm;
    },
    requestApproval,
    answerApproval: (answer, { always = false, via = 'unknown' } = {}) => {
      const resolve = resolveApproval;
      if (!resolve) return;
      resolveApproval = null;
      if (snapshot.approval) {
        // Before the toggle below, so the line names the mode the dialog opened under.
        const waitedMs = Date.now() - approvalOpenedAt;
        logApproval(snapshot.approval, answer, via, { always, waitedMs });
      }
      set({
        approval: null,
        approvals: counted(answer === true),
        ...(always ? { sessionAutoApprove: true } : {}),
      });
      resolve(answer);
    },
    get autoApprove() {
      return autoApprove();
    },
    get unattended() {
      return unattended();
    },
    toggleCommand: (name, args) => {
      const cfg = config();
      return resolveToggleCommand(name, args, {
        autoApprove: autoApprove(),
        autoApproveForced: cfg ? autoApproveForced(cfg) : false,
        configAutoApprove: cfg?.autoApprove,
        unattended: unattended(),
        anon: isAnon(),
      });
    },
    setToggle: async (toggle, on, echo) => {
      let identity: { names: number; emails: number } | undefined;
      if (toggle === 'approvals') {
        if (on !== snapshot.sessionAutoApprove) set({ sessionAutoApprove: on });
      } else if (toggle === 'unattended') {
        if (on !== snapshot.sessionUnattended) set({ sessionUnattended: on });
      } else if (on) {
        // Not gated on REIKA_ANON: the env var is the starting state, and this is for the user
        // about to record who did not set it.
        const found = await enableAnon(session?.bundle.cwd ?? process.cwd());
        identity = { names: found.names.length, emails: found.emails.length };
      } else {
        clearIdentity();
      }
      append(...(echo ? [echo] : []), {
        role: 'system',
        content: toggleReceipt(toggle, on, identity),
      });
    },
    takeUnattendedDeclines: () => {
      const taken = unattendedDeclines;
      unattendedDeclines = [];
      return taken;
    },
    openQuestion,
    answerQuestion: answer => {
      const resolve = resolveQuestion;
      if (!resolve) return;
      resolveQuestion = null;
      set({ question: null });
      resolve(answer);
    },
    openConfirm,
    answerConfirm: choice => {
      const resolve = resolveConfirm;
      if (!resolve) return;
      resolveConfirm = null;
      set({ confirm: null });
      resolve(choice);
      waitingConfirms.shift()?.();
    },
    append,
    replace: messages => set({ messages }),
    setMode,
    transition: (mode, trailing = []) => {
      const changed = mode !== snapshot.mode;
      const from = modeSide(snapshot.mode);
      const to = modeSide(mode);
      if (from === to) {
        set({
          mode,
          ...(trailing.length > 0 ? { messages: [...snapshot.messages, ...trailing] } : {}),
        });
      } else {
        stashed[from] = snapshot.messages;
        // The trailing banner and echo are UI-only, so the model history comes back bare.
        session?.switchSide(to);
        set({ messages: [...(stashed[to] ?? []), ...trailing], mode });
      }
      if (changed) modeChanged();
    },
    get session() {
      return session;
    },
    boot,
    attachSession,
    pickModel: (typed, echo) => {
      const cfg = config();
      if (!session || !cfg) return;
      const key = typed.trim().toLowerCase();
      if (cfg.profiles[key]) return switchModel(key, echo, true);
      // A config model can lack a profile of its own only in the single-model case, where its
      // switch target is 'default', as `buildModelTargets` maps it.
      if (cfg.models.some(m => m.toLowerCase() === key)) return switchModel('default', echo, true);
      // A name not in the config still switches (#96): trying a model that is up on the current
      // server should not need a .env edit. It becomes an ad-hoc profile on the active profile's
      // connection, keyed lowercase like every profile, with the model string as typed.
      const inherit = cfg.profiles[session.profile] ?? cfg.profiles.default;
      session.addProfile(key, inheritProfile(inherit, typed.trim()));
      switchModel(key, echo, true);
    },
    modelTargets: () => {
      const cfg = config();
      return session && cfg ? buildModelTargets(cfg, session.profile) : [];
    },
    get modelPinned() {
      return modelPinned;
    },
    readImage: (bytes, origin, signal) =>
      readImageAttachment(bytes, session?.config ?? null, origin, signal),
    imageReadLabel: () => imageReadLabel(session?.config ?? null),
    expandAnswer: async (text, opts) =>
      session ? expandTypedAnswer(text, { config: session.config, ...opts }) : null,
    warm: text => {
      if (!session || snapshot.status !== 'idle' || snapshot.preparing) return;
      if (snapshot.mode === 'shell' || !isWarmableInput(text)) return;
      const m = snapshot.mode;
      warmer.onEdge({
        // The model history, so the warm reproduces the prefix round 0 will actually send —
        // including any span already folded by a previous turn's compaction.
        history: session.history,
        bundle: session.bundle,
        config: session.config,
        // runTurn's own mapping, so the warm cannot build a different prefix than the submit.
        // Vibe's first internal turn is a plan turn without the refinement line (turnRefines, #46).
        tools: turnTools(m, session.lists),
        promptMode: turnPromptMode(m),
        minimalPrompt: isMinimalPrompt(m),
        grindPrompt: isGrindPrompt(m),
        basicPrompt: isBasicPrompt(m),
        allowRefine: turnRefines(m),
        calibration: session.calibration ?? 1,
      });
    },
    commandHints: () => commandHints(slashCommands()),
    completions: text => {
      if (!session) return null;
      return computeSuggestions(
        text,
        session.bundle.fileIndex,
        // MCP commands complete like skills (#265): to the user both are a slash command that is
        // not a mode. Built-ins win a name clash; an MCP name carries a colon, so none clashes.
        slashCommands(),
        controller.modelTargets(),
      );
    },
    get conversation() {
      return conversation;
    },
    get startedAt() {
      return startedAt;
    },
    newConversation: echo => {
      conversation++;
      stashed = {};
      heldShellRuns = [];
      openedElsewhere = null;
      startedAt = Date.now();
      // A new conversation gets a new file.
      stopSaveTimer();
      handBack();
      sessionPath = null;
      saveHold = null;
      set({
        messages: echo
          ? [
              echo,
              { role: 'system', content: 'New session — conversation, tokens, and mode reset.' },
            ]
          : [],
        approvals: { approved: 0, declined: 0 },
        sessionAutoApprove: null,
        ...freshMeasurements(),
        // The tok/s chip goes with the token counts it sits next to (#204).
        decodeRate: undefined,
      });
      // The model stays: it is the user's choice, not the conversation's, and a launch reopens it too.
      session?.reset();
      session?.switchSide('agent');
      // A picked model becomes the session's own, unpinned so the mode map applies over it again.
      // Set before the mode moves, since the mode's model is applied over `ownProfile`.
      if (modelPinned && session) ownProfile = session.profile;
      modelPinned = false;
      setMode('agent');
      applyModeModel();
      setLive(emptyLive());
    },
    resumeSession: async (from, onLoading) => {
      // Claimed before the read (#1444): claimed after it, an owner that saved its last turn and
      // exited in between would leave this process holding the file with that turn missing. A
      // file in this folder's own history dir is the common case and is known synchronously.
      const localFile = dirname(from.path) === projectDir();
      let claim = localFile ? claimForResume(from.path, true) : null;
      const giveBack = (): void => {
        if (claim?.kind === 'held' && sessionLock !== from.path) releaseSession(from.path);
      };
      // Set before the first await: `handBack` on a freshly abandoned conversation gives the same
      // file's marker back unless this resume is already known to be reading it (#1444).
      resumingPath = from.path;
      try {
        const header = await readSessionHeader(from.path);
        // A /save header holds the redacted `~/…` form.
        const savedCwd = typeof header?.cwd === 'string' ? expandHome(header.cwd) : '';
        const lastCwd = isAbsolute(savedCwd) ? savedCwd : undefined;
        const currentCwd = session?.bundle.cwd;
        let targetCwd = currentCwd ?? '';
        let goneFrom: string | undefined;
        // Only a folder that still exists can be gone to (#1426). A deleted one opens here with a
        // line saying so, and ctrl-c at the question cancels the resume entirely.
        if (session && currentCwd && lastCwd && lastCwd !== currentCwd) {
          if (await isDirectory(lastCwd)) {
            const choice = await controller.openConfirm(
              resumeFolderConfirmSpec({ title: from.title, last: lastCwd, current: currentCwd }),
            );
            if (choice === 'abort') {
              giveBack();
              return null;
            }
            if (choice === RESUME_GO) targetCwd = lastCwd;
          } else {
            goneFrom = lastCwd;
          }
        }
        onLoading?.();
        const targetPlace = session ? await repoPlace(targetCwd) : null;
        // A session continues in its own file when it is this folder's, or another worktree's of
        // the same repo and place in the checkout (#1426); a copy, the root's /save, or another
        // project starts a new file at its next save.
        let keepFile =
          (localFile && targetCwd === currentCwd) ||
          (targetCwd !== '' && dirname(from.path) === projectHistoryDir(targetCwd, historyRoot));
        if (!keepFile && targetPlace && inProjectsDir(from.path)) {
          const filePlace = await sessionPlaceOf(header ?? {});
          keepFile =
            filePlace !== null &&
            filePlace.repo === targetPlace.repo &&
            filePlace.rel === targetPlace.rel;
        }
        if (keepFile && claim === null) claim = claimForResume(from.path, true);
        // A file this process claimed as the current folder's, whose header sent the resume
        // elsewhere and did not belong there, starts fresh instead: hand the marker back.
        if (!keepFile && claim) {
          giveBack();
          claim = null;
        }
        const sides = await loadSession(from.path);
        // Save whatever this session had before it is replaced: before any move, so the old
        // conversation stays in the folder it was written in.
        await controller.saveNow();
        if (session && currentCwd && targetCwd !== currentCwd) {
          const bundle = await bootstrap(targetCwd, session.bundle.repoMapBudget);
          session.updateBundle(() => bundle);
          cwdPlace = { cwd: bundle.cwd, place: await repoPlace(bundle.cwd) };
          openedElsewhere = null;
          if (opts.pollPr) void checkPr();
        }
        return controller.loadConversation(sides, from, claim, { keepFile, lastCwd, goneFrom });
      } catch (e) {
        giveBack();
        throw e;
      } finally {
        resumingPath = null;
      }
    },
    loadConversation: (sides, from, claim, resume) => {
      conversation++;
      setLive(emptyLive());
      stashed = {};
      session?.reset();
      // A project session carries on in its own file. A manual save from the root is left as it
      // was, and the continuation gets a project file of its own at its next save.
      stopSaveTimer();
      handBack();
      // A project session carries on in its own file only if no other Reika is writing it (#1444):
      // each save rewrites the whole file, so two of them on one session lose each other's turns.
      // Finding a live owner's marker is not a refusal — the history loads in full and the next
      // new turn opens a file of its own, which is better than turning the user away from a
      // session that is all there. With auto-save off nothing is written, so nothing to guard.
      const own = resume?.keepFile ?? dirname(from.path) === projectDir();
      const resolvedClaim = claim === undefined ? claimForResume(from.path, own) : claim;
      const copy = resolvedClaim?.kind === 'copy';
      sessionPath = own && !copy ? from.path : null;
      sessionLock = resolvedClaim?.kind === 'held' ? from.path : null;
      if (sessionPath) logSessionFile(sessionPath);
      if (resolvedClaim?.kind === 'copy') {
        debugLog(
          `[reika:debug] session copy-of=${basename(from.path)} held-by=${resolvedClaim.pid ?? 'unknown'}`,
        );
      }
      const turnsOf = (side: Side): number => countRealTurns(sides[side] ?? []);
      saveHold = SIDES.reduce((n, side) => n + turnsOf(side), 0);
      // Emptied first so a line the mode change prints below can be told from the old scrollback.
      // The decode rate stays: the model is the same one unless the mode change below brings another.
      set({ messages: [], ...freshMeasurements() });
      // A session with only one side opens on that side (#875): when the mode's own side holds no
      // turns and exactly one other does, the mode moves there — leaving chat or basic goes to
      // agent, not the saved session's last mode, which could be plan or shell. With turns on two
      // other sides the mode stays where the user is and the receipt names both.
      const mine = modeSide(snapshot.mode);
      const filled = SIDES.filter(side => turnsOf(side) > 0);
      const switchedTo: Mode | null =
        turnsOf(mine) === 0 && filled.length === 1 && filled[0] !== mine
          ? SIDE_MODES[filled[0]]
          : null;
      if (switchedTo) {
        session?.switchSide(modeSide(switchedTo));
        setMode(switchedTo);
      }
      const onScreen = modeSide(snapshot.mode);
      stashed = {};
      const histories: Partial<Record<Side, Message[]>> = {};
      for (const side of SIDES) {
        histories[side] = modelHistoryFromScrollback(sides[side] ?? []);
        if (side !== onScreen) stashed[side] = sides[side] ?? [];
      }
      session?.loadHistory(histories);
      const active = sides[onScreen] ?? [];
      // ↑ reaches what was typed in the session being continued, after this launch's own lines.
      recordHistory(...typedLines(active));
      const openedIn = session?.bundle.cwd;
      openedElsewhere =
        resume?.lastCwd && openedIn && resume.lastCwd !== openedIn
          ? { from: resume.lastCwd, to: openedIn }
          : null;
      const others = SIDES.filter(side => side !== onScreen && (sides[side]?.length ?? 0) > 0);
      const otherNote =
        others.length > 0
          ? ` (+ ${others.map(side => `${sides[side].length} on the ${side} side`).join(', ')})`
          : '';
      const goneNote: Message[] =
        resume?.goneFrom && openedIn
          ? [
              {
                role: 'system',
                tone: 'warn',
                content: `The folder this session was saved in is gone (${resume.goneFrom}), so it opened in ${openedIn}.`,
              },
            ]
          : [];
      // About this process rather than the conversation, so it is not written into the copy: a
      // copy reopened later would be reading a line that stopped being true when this one exited.
      const copyNote: Message[] = copy
        ? [
            {
              role: 'system',
              tone: 'warn',
              skipAutosave: true,
              content:
                'Another Reika has this session open, so this one continues in a copy — the history is all here apart from a turn it is running right now, and new turns are saved to a new file of their own.',
            },
          ]
        : [];
      return [
        ...active,
        {
          role: 'system',
          content: `Resumed "${from.title ?? 'untitled'}" — ${active.length} ${onScreen} messages${otherNote}${switchedTo ? `, switched to ${switchedTo} mode,` : ''} from ${from.path}`,
        },
        ...goneNote,
        ...copyNote,
        // What the mode change printed: the model it brought, which belongs under the receipt.
        ...snapshot.messages,
      ];
    },
    sides: bothSides,
    offScreen: () => {
      const onScreen = modeSide(snapshot.mode);
      return SIDES.filter(side => side !== onScreen)
        .map(side => ({ side, turns: countRealTurns(stashed[side] ?? []) }))
        .filter(o => o.turns > 0);
    },
    get sessionPath() {
      return sessionPath;
    },
    saveNow,
    changeDirectory: async (target, echo) => {
      const path = target.trim();
      if (!path) {
        append(echo, { role: 'system', content: 'Usage: /cd <path>' });
        return;
      }
      if (!session) return;
      const expanded = expandHome(path);
      const cwd = isAbsolute(expanded) ? expanded : resolve(session.bundle.cwd, expanded);
      set({
        status: 'busy',
        messages: [...snapshot.messages, echo, { role: 'system', content: `Re-indexing ${cwd}…` }],
      });
      try {
        const bundle = await bootstrap(cwd, session.bundle.repoMapBudget);
        session.updateBundle(() => bundle);
        cwdPlace = { cwd: bundle.cwd, place: await repoPlace(bundle.cwd) };
        openedElsewhere = null;
        append({ role: 'system', content: `cwd is now ${cwd}` });
        // Another project's branch, maybe another PR.
        if (opts.pollPr) void checkPr();
      } catch (e) {
        append({ role: 'system', content: `cd failed: ${(e as Error).message}` });
      } finally {
        set({ status: 'idle' });
      }
    },
    saveTranscript: async (raw, echo) => {
      if (!session) return;
      // The round still streaming is not a message yet, so the receipt says where a mid-turn save
      // stops, or the transcript reads as one that ends without a reply.
      const midTurn = snapshot.status === 'busy';
      const msgs = snapshot.messages;
      if (msgs.length === 0) {
        append(echo, { role: 'system', content: 'Nothing to save yet.' });
        return;
      }
      try {
        const { jsonlPath, txtPath } = await writeTranscript(
          historyRoot,
          msgs,
          saveHeader(transcriptMeta(session, msgs, midTurn), msgs),
          { redact: !raw },
        );
        append(echo, {
          role: 'system',
          content: `saved ${msgs.length} messages${raw ? ' (raw, unredacted)' : ''}${midTurn ? ' — mid-turn, up to the last completed round; the turn continues' : ''} → ${jsonlPath}\n(+ ${txtPath})`,
        });
      } catch (e) {
        append(echo, { role: 'error', content: `save failed: ${(e as Error).message}` });
      }
    },
    resumeList: async args => {
      const dir = projectDir();
      if (!session || !dir) return { reply: 'config not loaded' };
      if (snapshot.status === 'busy') {
        return { reply: 'Cannot resume while busy. Wait or ctrl-c to abort.' };
      }
      const target = args.trim().toLowerCase();
      if (target !== '' && target !== 'all' && target !== 'root') {
        return {
          reply:
            'Usage: /resume (this project; chats only in chat mode, basics only in basic mode), /resume all, or /resume root (manual /save files).',
        };
      }
      // A project file saved before the header counted chat or basic turns is not listed as one;
      // /resume all still has it. In chat or basic mode the list is that mode's side only (#875,
      // #1474).
      const onlySide =
        target !== ''
          ? null
          : snapshot.mode === 'chat'
            ? 'chat'
            : snapshot.mode === 'basic'
              ? 'basic'
              : null;
      const label = onlySide === 'chat' ? 'chats' : onlySide === 'basic' ? 'basics' : '';
      const ofSide = (e: SessionEntry): boolean => (onlySide === 'chat' ? !!e.chat : !!e.basic);
      let entries: SessionEntry[] = [];
      let heading = 'saved with /save';
      if (target !== 'root') {
        // The session in progress is not something to resume into. The whole repo's sessions are
        // offered from any worktree (#1426), or just this folder's outside a git repo.
        entries = (await listProjectSessions(session.bundle.cwd, historyRoot)).filter(
          e => e.path !== sessionPath,
        );
        if (onlySide) entries = entries.filter(ofSide);
        heading = onlySide ? `${label} in this project` : 'this project';
      }
      // In chat or basic mode the fallback is the manual saves that hold that side (#882).
      if (entries.length === 0) {
        entries = await listSessions(historyRoot, true);
        if (onlySide) entries = entries.filter(ofSide);
        if (target !== 'root' && entries.length > 0)
          heading = onlySide
            ? `no ${label} for this project — saved with /save`
            : 'none for this project — saved with /save';
      }
      if (entries.length > 0) return { entries, heading };
      if (onlySide) {
        return {
          reply: `No saved ${label} for this project. /resume all lists every session.`,
        };
      }
      return {
        reply:
          target === 'root'
            ? `No saved sessions in ${historyRoot}.`
            : session.getSnapshot().config.autosave
              ? 'No saved sessions for this project yet.'
              : 'No saved sessions for this project (auto-save is off: REIKA_AUTOSAVE=0).',
      };
    },
    sessionList: async scope => {
      // A turn ending schedules a save and tells the front ends in the same tick, so a list asked
      // for on that news (the web drawer) would read the directory before the write landed.
      await saveChain;
      if (scope === 'root') return session ? listSessions(historyRoot, true) : [];
      return session ? listProjectSessions(session.bundle.cwd, historyRoot) : [];
    },
    runTurn,
    submitPrompt: async (text, input, front) => {
      const s = session;
      const cfg = config();
      if (!s || !cfg || submitting) return;
      submitting = true;
      const expanding = new AbortController();
      expander = expanding;
      let modelText: string;
      let built: SubmitInput | null;
      try {
        const building = buildSubmitInput(text, {
          cwd: s.bundle.cwd,
          mode: snapshot.mode,
          skills: s.bundle.skills,
          config: resolveProfile(cfg, s.profile),
          skillRoute: input.answers.skill,
          skillHints: hintedSkills,
          fetchUrls: input.answers.fetchUrls,
          images: input.images,
          pastes: input.pastes,
          offline: s.offline,
          // A cancelled expansion can still be finishing a step; its label is no longer true.
          onStage: stage => {
            if (expanding.signal.aborted) return;
            if (snapshot.sending === null) set({ sending: input.display ?? text });
            input.onStage(stage);
          },
          signal: expanding.signal,
        });
        built = await unlessAborted(building, expanding.signal);
        if (!built) {
          if (stopped) return;
          append({ role: 'system', content: 'Cancelled. The prompt was not sent.', tone: 'info' });
          input.onCancelled?.(text);
          return;
        }
        // Clipboard attachments are consumed by the turn that sends them: the marker stays visible
        // in the bubble, but recalling that text from history later must not silently re-attach an
        // image the user has moved on from.
        input.onBuilt?.();
        modelText = built.modelText;
        // Chat's and basic's histories are their own, and chat's tools could not act on a run
        // anyway (basic has none at all): held for the agent side.
        if (heldShellRuns.length > 0 && snapshot.mode !== 'chat' && snapshot.mode !== 'basic') {
          const budget = shellRunBudget(s.config.contextWindow);
          modelText = `${buildShellRunsBlock(heldShellRuns, budget)}\n\n${modelText}`;
          heldShellRuns = [];
        }
      } finally {
        if (snapshot.sending !== null) set({ sending: null });
        input.onStage(null);
        expander = null;
        submitting = false;
      }
      await runTurn(
        modelText,
        {
          // Vibe runs the plan→implement chain (#45) inside the session.
          ...(snapshot.mode === 'vibe' ? { mode: 'vibe' as const } : {}),
          display: input.display ?? (built.display !== modelText ? built.display : undefined),
          nativeImages: built.nativeImages,
          skill: built.skill,
          declinedUrls: built.declinedUrls,
          notices: built.notices.map(n => ({ role: 'system' as const, ...n })),
        },
        front,
      );
    },
    runShell: async (command, front, typed) => {
      const s = session;
      if (!s || stopped) return;
      // Shell mode is "raw bash, no model": the echo and the `shell` message are UI-only. The model
      // sees the run through the held copy, attached to the next prompt.
      append({ role: 'user', content: typed ?? command, meta: true });
      setStatus('busy');
      setLive({ tool: null });
      front.onStart?.();
      // Same bounds and the same ctrl-c as a model-run command: the shell is the user's, but the
      // front end is blocked on it just the same.
      const running = new AbortController();
      aborter = running;
      try {
        const result = await execStream(command, {
          cwd: s.bundle.cwd,
          bashTimeoutMs: config()?.bashTimeoutMs,
          bashIdleMs: config()?.bashIdleMs,
          signal: running.signal,
          // Shell output streams through the tool block under the empty name.
          onProgress: chunk => {
            liveToolProgress(chunk, '');
            front.onProgress?.(chunk);
          },
        });
        // The streamed block goes before its committed copy lands (#985).
        setLive({ tool: null });
        append({ role: 'shell', command, output: result.payload ?? '' });
        heldShellRuns = holdShellRun(
          heldShellRuns,
          await captureShellRun(command, result.exitCode ?? null, result.payload ?? ''),
        );
      } catch (e) {
        append({ role: 'error', content: (e as Error).message });
      } finally {
        if (live.tool) setLive({ tool: null });
        front.onEnd?.();
        aborter = null;
        setStatus('idle');
      }
    },
    // `/filesystem:read_file {"path":"src/index.ts"}`. No approval prompt: the user typed it, the
    // rule shell mode runs under. The result is a command and its output, and the user reading the
    // tool, not the model calling it.
    runMcpCommand: async (raw, command, args) => {
      const s = session;
      if (!s || stopped) return;
      const parsed = parseMcpArgs(command, args);
      if ('error' in parsed) {
        append({ role: 'system', content: parsed.error, tone: 'warn' });
        return;
      }
      setStatus('busy');
      const running = new AbortController();
      aborter = running;
      try {
        const result = await invokeMcpTool(
          s.mcp.call,
          `${command.server}:${command.tool}`,
          command.server,
          command.tool,
          parsed.args,
          { signal: running.signal },
        );
        const output = [result.summary, result.payload].filter(Boolean).join('\n');
        append({ role: 'shell', command: raw, output });
      } finally {
        aborter = null;
        setStatus('idle');
      }
    },
    keepDraft: line => {
      const trimmed = line.trim();
      if (trimmed) recordHistory(trimmed);
    },
    abort: () => {
      if (expander && !expander.signal.aborted) {
        expander.abort();
        return true;
      }
      if (snapshot.status !== 'busy' || !aborter) return false;
      aborter.abort();
      return true;
    },
    stopBackgroundTasks: args => stopBackgroundForUser(turnBackground, args),
    stop: () => {
      stopped = true;
      warmer.cancel('stop');
      controller.abort();
      // Nobody is left to answer, and a resume waiting on its folder question holds the exit.
      while (resolveConfirm) controller.answerConfirm('abort');
    },
    runCommand,
    submit,
  };
  return controller;
}
