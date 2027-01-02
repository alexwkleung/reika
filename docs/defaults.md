# How defaults are decided

[← README](../README.md)

Most of Reika's behavior beyond the basic agent loop started as an experiment behind an environment
flag. This page says how one of those becomes a default, and for each default, what kind of evidence
it rests on. Some were measured, some were turned on because the downside is small and bounded, and
a few are still waiting on a run. They are labeled that way so a default is never mistaken for a
proven result.

[Findings](findings.md) tells the stories behind the measurements. This page is the ledger.

## The path a feature takes

1. **It usually ships off, behind a flag.** Nothing about the default changes until there is a reason to. A few shipped on, with the `=0` arm in the same PR, and their rows say what that rested on.
2. **It logs when it fires.** Most experiments write a `REIKA_DEBUG` line when it acts, so a run can
   show whether the feature did anything at all. Without that line, a null result can't be told apart
   from a feature that never ran.
3. **It is replayed, where it can be.** A change to a classifier, a threshold or what gets shed from
   context can be run against saved sessions with no model at all. That prices it before a model run
   is spent on it.
4. **It is compared against a baseline over 3+ runs per arm.** A quantized model given byte-identical
   input has produced 52, 16 and 6 tool calls, so one run says a mechanism exists and nothing about a
   rate. That is the bar; the rows below say where a default went on short of it.
5. **It ends in one of three places:** on by default with `REIKA_*=0` kept as the baseline arm, left
   off, or removed.

Building the feature is step one. It isn't done until the last step has an answer.

## What counts as evidence

Each default below is labeled with the kind of evidence behind it.

- **Measured.** An A/B, a replay over saved sessions, or eval fixtures run repeatedly. The sample
  sizes are small (a local model is slow), and the entry says how small.
- **Judged on risk.** Turned on without a measured win, because its worst case is small, bounded,
  and visible. These are the ones most worth re-checking.
- **Unmeasured.** No run has answered the question yet. Experiments in this state stay off.

A row adds to its label where that changes how much it is worth — `Measured, small n.`,
`Measured null`, `Measured, against`, `Measurement only` — or uses **Design.**, for a choice that
rests on the argument in its cell rather than on a run.

A measured null can still be on by default when it costs nothing and has no measured downside (payload
dedup). A feature can also be measured to work while its value turns out smaller than expected (spill
avoids a re-run more often than it answers an unanswerable question). In both cases the entry says so.

## On by default

Each of these can be turned off for a run by setting its flag to `0`, which is also how its baseline
arm is run. Safety defaults (the sandbox, the approval gate, the typecheck gate) are design decisions
rather than experiments, and are covered in [Tools](tools.md) and [Configuration](configuration.md).

| Feature                               | Baseline arm                     | Evidence                                                                                                                                                                                                                                                                                                                                                   | Issue            |
| ------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Checking callers after a change       | `REIKA_CALLER_CHECK=0`           | **Measured.** On two caller fixtures an API model went from 4 of 10 to 10 of 10, with no added calls on fixtures without callers. A local 27B searched for callers in 2 of 3 runs against 0 of 3, but stopped at an alias.                                                                                                                                 | #556             |
| Append-only requests                  | `REIKA_PREFIX_STABLE=0`          | **Measured.** On a 27B, one edit mid-context reprocessed 8,453 tokens (7.9 min); an append reprocessed 25 (3.5 s). Active only when a context window is known.                                                                                                                                                                                             | #69, #181        |
| Keeping earlier reasoning visible     | `REIKA_PRESERVE_THINKING=0`      | **Measured.** Some thinking templates drop the model's earlier reasoning behind a harness note. Where the switch to keep it is missing or ignored, moving the note onto the last tool result cut restating and ignored pauses sharply.                                                                                                                     | #798, #827       |
| Findings note before a fold           | `REIKA_COMPACTION_REPORT=0`      | **Motivated by one measurement.** In a subagent A/B, the path forced to write its findings answered 7 of 7; the path that wasn't re-read the same files after each of five folds and never answered. The note applies that to the parent; the flag itself has no recorded A/B.                                                                             | #280, #335       |
| Starting the note for the model       | `REIKA_NOTE_PREFILL=0`           | **Measured, small n.** On llama.cpp a started note was continued 3 of 3 times. Refusing the call alone got 0 of 2. Local engines only.                                                                                                                                                                                                                     | #806             |
| Dropped-output notice                 | `REIKA_DROPPED_LEDGER=0`         | **Measured, small n.** `/review` A/B, 3 runs off and 2 on, graded from transcripts. The baseline rebuilt a dropped diff from memory; the notice arm re-fetched it. The feared re-fetch loop never showed.                                                                                                                                                  | #227             |
| Reasoning-loop detection              | `REIKA_REASONING_LOOP=0`         | **Detector measured, action judged.** Healthy rounds peak at 0.2–0.3 similarity, locked loops sit at 1.00, and a 38-round productive turn never fired it. The fallback for models with no thinking channel is the least measured part.                                                                                                                     | #507             |
| Keeping tools listed when paused      | `REIKA_WITHDRAW_KEEP_TOOLS=0`    | **Measured.** 3 runs per arm on one model: engine prefill per round down by a third, refused calls per pause down rather than up.                                                                                                                                                                                                                          | #867             |
| Cutting a repeating thought           | `REIKA_VERBATIM_ABORT=0`         | **Thresholds measured, abort judged.** The repetition curve was fitted against 84 real reasoning blocks.                                                                                                                                                                                                                                                   |                  |
| Cutting a repeating reply             | `REIKA_CONTENT_SPIN=0`           | **Measured by replay.** Every saved reply was replayed through the gate, and a labelled corpus runs in CI.                                                                                                                                                                                                                                                 | #944, #949       |
| Resuming a cut-off thought            | `REIKA_CONTINUE=0`               | **Mechanism observed, gate measured.** One run cut a block just after it solved the problem, then re-ran the same three fetches. The gate reuses the measured repetition curve.                                                                                                                                                                            | #284             |
| Carrying the cut thought as thinking  | `REIKA_CONTINUE_TAIL_IN=content` | **Measured.** qwen4-35b-a3b on llama.cpp: a replay of 11 carry points × 10 samples per arm took thinking leaked into the reply from 11 to 1, and whole runs (3 per arm) from 2 to 0. Only where the engine shows earlier reasoning behind a user message.                                                                                                  |
| A steered retry before stopping       | `REIKA_CONVERGE_RETRY=0`         | **One manual finding.** A steered third attempt converged in about 500 reasoning tokens where two unsteered ones spiraled. Worst case is unchanged: the same stop follows.                                                                                                                                                                                 |                  |
| Biasing away from a loop's words      | `REIKA_LOGIT_RECOVERY=0`         | **Judged on risk.** One mild, one-shot bias on a loop-recovery round: in agent mode the last round before the stop, in plan mode the forced plan write. A failed nudge ends where it would have anyway. llama.cpp only; no measured win.                                                                                                                   |                  |
| Read before edit                      | `REIKA_READ_FIRST=0`             | **Judged on risk.** The worst case is one extra round per file per turn. Each bounce logs whether the edit would have landed, which is how it is graded in real use.                                                                                                                                                                                       | #72              |
| Skip the read when the edit proves it | `REIKA_READ_FIRST_EXACT=0`       | **Measured.** 3 runs per arm on two models: the forced read never caught the case it was meant to guard.                                                                                                                                                                                                                                                   | #932             |
| Plan handoff digest                   | `REIKA_PLAN_HANDOFF=0`           | **Judged on risk.** Does nothing without a written plan; its worst case is an ordinary compaction's.                                                                                                                                                                                                                                                       |                  |
| Checking a plan's references          | `REIKA_PLAN_VERIFY=0`            | **Judged on risk, no recorded measurement.** Under-flags by design, and goes quiet when nearly everything is missing, since a note flagging everything says nothing.                                                                                                                                                                                       |                  |
| Plan ledger and done-gate             | `REIKA_PLAN_ALIGN=0`             | **Judged on risk, no recorded measurement.** Bounces a turn once, then marks what is left as reviewed rather than bouncing again. The checklist itself is always on; the flag gates what the model is shown.                                                                                                                                               | #68, #71         |
| Subagent hint under pressure          | `REIKA_SUBAGENT_PRESSURE=0`      | **Judged on cost, not a win.** Uptake was 0 of 1: the model saw the hint and chose to read the files itself.                                                                                                                                                                                                                                               | #343             |
| Parallel subagents on an API          | `REIKA_PARALLEL_SUBAGENTS=0`     | **Judged on a few hand-run sessions, not an A/B.** Time saved was not the test. Two subagents cannot change the same file, and a local endpoint still runs them one after another.                                                                                                                                                                         | #1140            |
| Read-only bash in plan mode           | `REIKA_PLAN_BASH=0`              | **Design.** A classifier, rather than the tool's absence, carries plan mode's guarantee.                                                                                                                                                                                                                                                                   | #109             |
| Collapsing repeated output            | `REIKA_DEDUP_PAYLOADS=0`         | **Measured null.** No gain on multi-file turns and no downside found. It only reaches setups without append-only requests.                                                                                                                                                                                                                                 |                  |
| Stubbing old call arguments           | `REIKA_AGE_ARGS=0`               | **Judged on risk; replay measured.** Old arguments were 20–27% of what a fold could not shed. A 35B A/B pointed the same way with folds in single digits, so not a significant result.                                                                                                                                                                     | #1126            |
| Saving cut-off tool output            | `REIKA_SPILL=0`                  | **Measured.** Eval fixtures, 3 runs each on one model. Bash: 5 of 6 runs read the saved file, and the baseline re-ran or recomputed, so it buys a re-run avoided. Glob 3 of 3; grep about 1 in 3, since the model can narrow the query instead.                                                                                                            | #136, #139, #144 |
| Background shell commands             | `REIKA_BACKGROUND_TASK=0`        | **Measured, narrow.** qwen4 used it 3/4 when told the suite is slow, 0/3 when not, and 4/6 with auto also on; inkling 0/3, shell-first. The slow-`bash` footer measured null (0/3 on, 0/3 off).                                                                                                                                                            | #1174            |
| Background slow `bash` runs           | `REIKA_BACKGROUND_AUTO=0`        | **Measured.** 3 runs per model: both moved the run 3/3 and passed 3/3, and no model reported a result before it arrived, the risk it was measured on. Not a time saving (qwen4 191s against 176s off, inkling 238s against 267s off).                                                                                                                      | #1174            |
| Commit-message hygiene                | `REIKA_COMMIT_TRAILERS=0`        | **Unmeasured, judged on cost.** One prompt line in agent and grind, ~70 tokens. It names the trailers models copy out of a repo's own log (`Co-Authored-By:`, `Signed-off-by:`, `Generated with …`), which the harness cannot see to catch later.                                                                                                          |                  |
| Context-pressure notice               | `REIKA_CONTEXT_NOTICE=0`         | **Unmeasured, judged on cost.** A replay over 1,368 saved logs puts the lost-track columns at the shed rather than below it, so the line before it is unproven until it is run against a baseline; the band (60%) is a guess until then. It is one standing line in the request tail, agent and grind turns, and its bytes change only on a band crossing. | #1358            |

## Off by default

| Feature                        | Turn on with                 | Why it is off                                                                                                                                                                                                                    | Issue        |
| ------------------------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| Checking URLs the model writes | `REIKA_URL_GROUNDING=1`      | **Measured, against.** In one user's saved sessions, every link it flagged as dead was a false alarm.                                                                                                                            |              |
| Routing traces to a subagent   | `REIKA_SUBAGENT_NUDGE=1`     | **Measured, against.** 0 of 2 uptake as first written; reworded, it fired too eagerly and lost its A/B to the findings note.                                                                                                     | #273, #335   |
| Thinking-first resume nudge    | `REIKA_CONTINUE_NUDGE=think` | **Measured, no gain.** With the cut thought carried as thinking, it measured the same as the current wording.                                                                                                                    | #1214, #1216 |
| Prefilling while you type      | `REIKA_WARM=1`               | **Unmeasured.** Expected to help a slow local engine; a small needless cost on a paid API.                                                                                                                                       | #81          |
| Editing by line position       | `REIKA_EDIT_POSITION=1`      | **Measured, no gain in success.** 3–4 runs per arm on two models at 32k: it moved inkling-2-mini's edits from the shell into the edit tool, but how often a run succeeded stayed within noise. deepseek-v4.1-flash was unharmed. | #1132        |
| Planning mid-turn              | `REIKA_TRIGGERED_PLAN=1`     | **Measured, small n.** inkling-2-mini at 32k made a lasting change in 6 of 6 runs with it and 2 of 3 without. Waiting on more runs without it, and on a stronger model.                                                          | #1136, #1155 |
| Engine logprobs                | `REIKA_ENTROPY=1`            | **Measurement only.** Nothing reads the numbers yet; they are being observed before anything is built on them.                                                                                                                   | #134         |
| Spill size log                 | `REIKA_SPILL_STATS=1`        | **Measurement only.** Records how often and how big over-cap tool output is in real use, sizes only.                                                                                                                             |              |

## Removed or never built

The coherence anchor was measured and removed, and recall tools were rejected without a bench. Both
are in [Findings → What didn't work](findings.md#what-didnt-work).

## How these were measured

- **Every default in the tables above leaves a baseline arm behind.** `REIKA_*=0` turns the feature off, so the
  same fixture can be run with and without it and the two runs compared.
- **Runs validate their own arms.** Each session logs the flags it ran under. `evals/readtrace-report.ts`
  stops on an arm whose build never emitted the feature's debug line, meaning the flag was read by
  nothing, and labels two arms with identical flag lines a variance baseline rather than a result.
- **Multiple runs, always.** A local quantized model is not deterministic, so a single run says very
  little; the fixtures are run three or more times per arm. Some fixtures are kept _because_ they fail,
  for what the failure documents.
- **The instrument has to be able to see the thing.** For some findings the debug log was blind — the
  dropped-payload A/B was only visible in the transcripts — and for others the log is the only place the
  number exists at all: `prefix-cache reprocess=<tok> est=<s> rate=<tok/s>`, `read-trace`,
  `reasoning-loop`, `verbatim-abort … reason=length|ratio … ceil=`, and an `entropy` line per round.
- **Report scripts over impressions.** `evals/prefixcost-report.ts` prices prefill per event;
  `readtrace-report.ts` diffs two debug logs, and the other `*-report.ts` and `*-replay.ts` scripts in
  `evals/` count or replay what saved sessions did.

## Keeping this page current

A pull request that changes a default, adds an experiment flag or removes one updates its row here in
the same PR, with the evidence it was decided on. [`AGENTS.md`](../AGENTS.md) holds the full rule for
each feature; [Building on Reika](building-on-reika.md#instrument-before-you-intervene) has the
instrumentation habits for anyone applying this to their own harness.
