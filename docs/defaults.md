# How defaults are decided

[← README](../README.md)

Most of Reika's behavior beyond the basic agent loop started as an experiment behind an environment
flag. This page says how one of those becomes a default, and for each default, what kind of evidence
it rests on. Some were measured, some were turned on because the downside is small and bounded, and
a few are still waiting on a run. They are labeled that way so a default is never mistaken for a
proven result.

[Findings](findings.md) tells the stories behind the measurements. This page is the ledger.

## The path a feature takes

1. **It ships off, behind a flag.** Nothing about the default changes until there is a reason to.
2. **It logs when it fires.** Each experiment writes a `REIKA_DEBUG` line when it acts, so a run can
   show whether the feature did anything at all. Without that line, a null result can't be told apart
   from a feature that never ran.
3. **It is replayed, where it can be.** A change to a classifier, a threshold or what gets shed from
   context can be run against saved sessions with no model at all. That prices it before a model run
   is spent on it.
4. **It is compared against a baseline over 3+ runs per arm.** A quantized model given byte-identical
   input has produced 52, 16 and 6 tool calls, so one run says a mechanism exists and nothing about a
   rate.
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

A measured null can still be on by default when it costs nothing and has no measured downside (payload
dedup). A feature can also be measured to work while its value turns out smaller than expected (spill
avoids a re-run more often than it answers an unanswerable question). In both cases the entry says so.

## On by default

Each of these can be turned off for a run by setting its flag to `0`, which is also how its baseline
arm is run. Safety defaults (the sandbox, the approval gate, the typecheck gate) are design decisions
rather than experiments, and are covered in [Tools](tools.md) and [Configuration](configuration.md).

| Feature                               | Baseline arm                  | Evidence                                                                                                                                                                                                                               | Issue      |
| ------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Append-only requests                  | `REIKA_PREFIX_STABLE=0`       | **Measured.** On a 27B, one edit mid-context reprocessed 8,453 tokens (7.9 min); an append reprocessed 25 (3.5 s).                                                                                                                     | #69, #181  |
| Findings note before a fold           | `REIKA_COMPACTION_REPORT=0`   | **Measured, once.** On one comparison, the arm that wrote down its findings answered 7 of 7; the other re-read the same files after every fold and never answered.                                                                     | #280       |
| Starting the note for the model       | `REIKA_NOTE_PREFILL=0`        | **Measured, small n.** On llama.cpp a started note was continued 3 of 3 times. Refusing the call alone got 0 of 2.                                                                                                                     | #280       |
| Dropped-output notice                 | `REIKA_DROPPED_LEDGER=0`      | **Measured, small n.** `/review` A/B, 3 runs off and 2 on, graded from transcripts. The baseline rebuilt a dropped diff from memory; the notice arm re-fetched it. The feared re-fetch loop never showed.                              | #227       |
| Reasoning-loop detection              | `REIKA_REASONING_LOOP=0`      | **Detector measured, action judged.** Healthy rounds peak at 0.2–0.3 similarity, locked loops sit at 1.00, and a 38-round productive turn never fired it. The fallback for models with no thinking channel is the least measured part. | #507       |
| Keeping tools listed when paused      | `REIKA_WITHDRAW_KEEP_TOOLS=0` | **Measured.** 3 runs per arm on one model: engine prefill per round down by a third, refused calls per pause down rather than up.                                                                                                      | #867       |
| Cutting a repeating thought           | `REIKA_VERBATIM_ABORT=0`      | **Thresholds measured, abort judged.** The repetition curve was fitted against 84 real reasoning blocks.                                                                                                                               |            |
| Cutting a repeating reply             | `REIKA_CONTENT_SPIN=0`        | **Measured by replay.** Every saved reply was replayed through the gate, and a labelled corpus runs in CI.                                                                                                                             | #944, #949 |
| Resuming a cut-off thought            | `REIKA_CONTINUE=0`            | **Mechanism observed, gate measured.** One run cut a block just after it solved the problem and then re-fetched everything. The gate reuses the measured repetition curve.                                                             | #284       |
| A steered retry before stopping       | `REIKA_CONVERGE_RETRY=0`      | **One manual finding.** A steered third attempt converged in about 500 reasoning tokens where two unsteered ones spiraled. Worst case is unchanged: the same stop follows.                                                             |            |
| Biasing away from a loop's words      | `REIKA_LOGIT_RECOVERY=0`      | **Judged on risk.** It runs only on the last round before an honest stop, so a failure ends where it would have anyway.                                                                                                                |            |
| Read before edit                      | `REIKA_READ_FIRST=0`          | **Judged on risk.** The worst case is one extra round per file per turn. Each bounce logs whether the edit would have landed, which is how it is graded in real use.                                                                   | #72        |
| Skip the read when the edit proves it | `REIKA_READ_FIRST_EXACT=0`    | **Measured.** 3 runs per arm on two models: the forced read never caught the case it was meant to guard.                                                                                                                               | #932       |
| Plan handoff digest                   | `REIKA_PLAN_HANDOFF=0`        | **Judged on risk.** Does nothing without a written plan; its worst case is an ordinary compaction's.                                                                                                                                   |            |
| Checking a plan's references          | `REIKA_PLAN_VERIFY=0`         | **Judged on risk.** Under-flags by design, and goes quiet when nearly everything is missing, since a note flagging everything says nothing.                                                                                            |            |
| Plan checklist and done-gate          | `REIKA_PLAN_ALIGN=0`          | **Judged on risk.** Bounces a turn once, then marks what is left as reviewed rather than bouncing again.                                                                                                                               | #68, #71   |
| Subagent hint under pressure          | `REIKA_SUBAGENT_PRESSURE=0`   | **Judged on cost, not a win.** Uptake was 0 of 1: the model saw the hint and chose to read the files itself.                                                                                                                           | #343       |
| Read-only bash in plan mode           | `REIKA_PLAN_BASH=0`           | **Design.** A classifier, rather than the tool's absence, carries plan mode's guarantee.                                                                                                                                               | #109       |
| Collapsing repeated output            | `REIKA_DEDUP_PAYLOADS=0`      | **Measured null.** No gain on multi-file turns and no downside found. It only reaches setups without append-only requests.                                                                                                             |            |
| Stubbing old call arguments           | `REIKA_AGE_ARGS=0`            | **Replay measured, A/B directional.** Old arguments were 20–27% of what a fold could not shed. A 35B A/B pointed the same way, but not significantly.                                                                                  | #1126      |
| Saving cut-off tool output            | `REIKA_SPILL=0`               | **Measured.** Eval fixtures, 3 runs each: 5 of 6 runs with it on read the saved file. The baseline recomputed the answer instead, so what it buys is a re-run avoided.                                                                 | #139, #144 |

## Off by default

| Feature                        | Turn on with             | Why it is off                                                                                                                | Issue        |
| ------------------------------ | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------ |
| Checking URLs the model writes | `REIKA_URL_GROUNDING=1`  | **Measured, against.** In the saved sessions where it ran, every link it flagged as dead was a false alarm.                  |              |
| Routing traces to a subagent   | `REIKA_SUBAGENT_NUDGE=1` | **Measured, against.** 0 of 2 uptake as first written; reworded, it fired too eagerly and lost its A/B to the findings note. | #273, #335   |
| Prefilling while you type      | `REIKA_WARM=1`           | **Setup-dependent.** Helps a slow local engine, costs a token per prompt on a paid API.                                      | #81          |
| Editing by line position       | `REIKA_EDIT_POSITION=1`  | **Unmeasured.** Waiting on 3+ runs per arm on two models.                                                                    | #1132        |
| Planning mid-turn              | `REIKA_TRIGGERED_PLAN=1` | **Unmeasured.** Waiting on 3+ runs per arm on two models.                                                                    | #1136, #1155 |
| Engine logprobs                | `REIKA_ENTROPY=1`        | **Measurement only.** Nothing reads the numbers yet; they are being observed before anything is built on them.               | #134         |

## Removed or never built

The coherence anchor was measured and removed, routing to a subagent by forecast lost its A/B, and
recall tools were rejected without a bench. All three are in
[Findings → What didn't work](findings.md#what-didnt-work).

## How these were measured

- **Every default-on feature leaves a baseline arm behind.** `REIKA_*=0` turns the feature off, so the
  same fixture can be run with and without it and the two runs compared.
- **Runs validate their own arms.** Each session logs the flags it ran under, and the report scripts
  refuse to diff arms whose flag lines are identical — that is a variance baseline, not a result — or
  whose build never emitted the feature's debug line, meaning the flag was read by nothing.
- **Multiple runs, always.** A local quantized model is not deterministic, so a single run says very
  little; the fixtures are run three or more times per arm. Some fixtures are kept _because_ they fail,
  for what the failure documents.
- **The instrument has to be able to see the thing.** For some findings the debug log was blind — the
  dropped-payload A/B was only visible in the transcripts — and for others the log is the only place the
  number exists at all: `prefix-cache reprocess=<tok> est=<s> rate=<tok/s>`, `read-trace`,
  `reasoning-loop`, `verbatim-abort … reason=length|ratio … ceil=`, and an `entropy` line per round.
- **Report scripts over impressions.** `evals/prefixcost-report.ts` prices prefill per event;
  `readtrace-report.ts` and the other `*-report.ts` scripts diff two debug logs and print the
  difference.

## Keeping this page current

A pull request that changes a default, adds an experiment flag or removes one updates its row here in
the same PR, with the evidence it was decided on. [`AGENTS.md`](../AGENTS.md) holds the full rule for
each feature; [Building on Reika](building-on-reika.md#instrument-before-you-intervene) has the
instrumentation habits for anyone applying this to their own harness.
