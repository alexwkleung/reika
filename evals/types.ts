import type { ApprovalAnswer, ApprovalRequest, Message } from '../src/types.js';

export type EvalMode = 'agent' | 'plan' | 'minimal' | 'grind';

export type Fixture = {
  name: string;
  setup: Record<string, string>;
  // Files that are not text (an image a fixture's task depends on), written byte for byte beside
  // `setup`. Kept apart so `setup` stays the UTF-8 map the end-state dump reads back.
  setupBinary?: Record<string, Uint8Array>;
  prompt: string;
  // A second prompt submitted into the SAME session once the first turn ends, with the same mode and
  // tools. Plan refinement (#46) is a two-turn behavior — the second prompt is what makes that turn a
  // revision of the plan the first one wrote — so without this it is unreachable from a fixture. The
  // assert sees the whole conversation, both turns included.
  followUp?: string;
  // Runs between the first turn and `followUp`, in the eval cwd: a change to the tree the model did
  // not make and was not told about, like an editor or formatter writing mid-session.
  beforeFollowUp?: (cwd: string) => Promise<void>;
  timeoutMs?: number;
  // Which tool set the turn gets. 'plan' is planTools() — read/list/grep/glob and the web tools
  // (#290), no bash — the configuration plan mode ships, and the only one where a capped result has
  // no pipe to aggregate its way around. Defaults to the full set.
  //
  // NOTE this is the tool set ONLY; it does not put the turn in plan mode. Use `mode` for that.
  tools?: 'default' | 'plan';
  // Which prompt mode the turn runs in. 'plan' gets the plan system prompt, the stall/ceiling
  // force-write, and the `planFinal` stamp on its closing message — none of which `tools: 'plan'`
  // brings with it. Anything asserting on plan-mode behavior needs this, not just the tool set.
  // Defaults to 'agent'. 'minimal' and 'grind' run their own prompt and tool list; `--mode=<m>` on
  // the command line overrides this for every selected fixture, which is how one task is compared
  // across modes.
  mode?: EvalMode;
  // Commit the setup files into a fresh git repo before the turn, for fixtures that grade whether
  // the model reviewed its own `git diff`.
  gitInit?: boolean;
  // Files written into a fresh global skills dir (REIKA_SKILLS_DIR) outside the eval cwd, keyed
  // relative to it. A skill under `.reika/skills` is inside the project, where `find .` turns it up
  // with no help; a migrated skill usually lives in the global dir, where nothing in the project
  // leads to it.
  globalSkills?: Record<string, string>;
  // Files written into a fresh HOME outside the eval cwd, keyed relative to it, and HOME pointed at
  // it for the turn only (config still loads from the real one). For a fixture about what a model
  // finds under `~/.config/reika`: without it the model's `ls ~` lands on the developer's real
  // history, so the result depends on whose machine ran it and real transcripts reach the run file.
  // An mtime (ISO-8601) is set on the file, since a model sorting with `ls -t` would otherwise see
  // every file written in the same instant.
  home?: Record<string, string | { content: string; mtime: string }>;
  // A command taken off PATH for the turn, for a fixture about a host that lacks it. Everything
  // beside it in the same directory stays reachable.
  hideCommand?: string;
  // Answers the approval gate, for a fixture about what a model does with an answer. A factory, so
  // each run gets a fresh approver and per-run state (which call it already declined) cannot leak
  // between runs. Without it the runner passes no approver and every gate is skipped, as `bypass`.
  approver?: () => (req: ApprovalRequest) => ApprovalAnswer;
  assert: (ctx: AssertCtx) => AssertResult | Promise<AssertResult>;
};

export type AssertCtx = {
  cwd: string;
  messages: Message[];
  elapsedMs: number;
  toolCallCount: number;
  // The fake HOME, when the fixture brought one.
  home?: string;
};

export type AssertResult = { pass: true; note?: string } | { pass: false; reason: string };
