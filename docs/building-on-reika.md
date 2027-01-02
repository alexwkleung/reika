# Building on Reika

[← README](../README.md)

This page is for people building their own coding harness who want to borrow from Reika, whether
that means code, design or measurements. It covers the parts that stand on their own, the parts that
only make sense under Reika's own conditions, and the decisions that were measured rather than
assumed. Reika is Apache-2.0, so lifting code is fine as long as you keep the license and
[NOTICE](../NOTICE).

The short version: **individual modules lift out easily, and the agent loop doesn't.** `src/` is
over 75k lines across about 300 files, one concept per file, so most subsystems are a file or two with
few local imports. The exception is [`src/agent/loop.ts`](../src/agent/loop.ts) (over 5,500 lines), where
context management, loop breaking, the plan gates and the provider latches all meet. Fork the
pieces, not the loop.

If what you want is a different front end rather than a different harness, you don't need to fork
anything. [`createController`](../src/controller.ts) holds everything a front end needs: the
conversation on screen, the approval gate, the open dialogs, the busy queue and the running turn's
live state, read through `subscribe`/`getSnapshot` and changed only through its methods. The
terminal UI and the [web front end](web.md) are both front ends over it, and neither keeps a copy
of that state.

## What lifts out whole

These modules depend on nothing model-specific. Each one solves a problem any harness that runs
shell commands, talks to a local engine or draws a terminal UI will run into.

This is a selection, not an inventory. Most of `src/` is one concept per file, so a file with few
local imports and a colocated test usually lifts out too; check its imports before you copy it.

### Shell safety

| Module                                            | What it does                                                                                                                                                                                      | Local imports                                      |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| [`tools/_heredoc.ts`](../src/tools/_heredoc.ts)   | A small shell lexer: which `<<` is an operator, where a heredoc body ends, which text is quoted. Reports what it cannot read exactly as uncertain so callers can fail closed                      | none                                               |
| [`tools/_carriers.ts`](../src/tools/_carriers.ts) | A table of command wrappers (`sudo`, `env`, `timeout`, `nice`, …): their value-taking flags, and whether they change what the command means                                                       | none                                               |
| [`tools/_readonly.ts`](../src/tools/_readonly.ts) | Two predicates: "provably read-only" (an allowlist that must under-allow) and "inspection escape" (catches a looping model reading through the shell). Why there are two is explained in the file | `_heredoc`, `_carriers`                            |
| [`tools/_danger.ts`](../src/tools/_danger.ts)     | Which bash commands need a human: destructive commands, publishing, package installs at any scope, network verbs in command position                                                              | the three above, `_markdown`, `_sandbox`           |
| [`tools/_sandbox.ts`](../src/tools/_sandbox.ts)   | A macOS Seatbelt profile generator plus a per-command network classifier, with no proxy layer                                                                                                     | `_heredoc`, `_readonly`, `_awk`, `_sandboxpaths`   |
| [`tools/_treediff.ts`](../src/tools/_treediff.ts) | Diffs for files a shell command changed, with git as the change detector instead of parsing the command                                                                                           | `_diff`, `_writetargets`, `_sandboxpaths`, `limit` |
| [`tools/_spill.ts`](../src/tools/_spill.ts)       | Writes a capped tool result in full to a session temp file, and gives the model a short path it can page with `read`                                                                              | none                                               |

### Network and engine

| Module                                                          | What it does                                                                                                                                                                                                                            | Local imports                                |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| [`tools/_hosts.ts`](../src/tools/_hosts.ts)                     | A private-address guard that runs at connect time, which closes DNS rebinding                                                                                                                                                           | `provider/dispatcher`                        |
| [`tools/_exfil.ts`](../src/tools/_exfil.ts)                     | Flags a URL the model built that carries data (a query string, a key-shaped path or host) and that appears in nothing the user or a tool gave it, so a fetch that may be leaking something asks first and an ordinary docs page doesn't | `_sandbox`, `_urls`, types                   |
| [`tools/_net.ts`](../src/tools/_net.ts)                         | Digs the socket error code out of undici's `fetch failed` chain, so "the network is down" can be told apart from "one host is bad"                                                                                                      | none                                         |
| [`mcp/`](../src/mcp/)                                           | A stdio MCP client that speaks both the pre- and post-`2026-07-28` protocol, plus a bridge that narrows server schemas to what providers accept                                                                                         | `debug`, `version`, `config` (client)        |
| [`provider/latches.ts`](../src/provider/latches.ts)             | Per-endpoint degrade latches, so one strict server's quirks don't follow you to the next                                                                                                                                                | none                                         |
| [`provider/dispatcher.ts`](../src/provider/dispatcher.ts)       | Lifts undici's 300s timeouts, which kill a turn mid-prefill, without adding a dependency                                                                                                                                                | `debug`                                      |
| [`provider/contextwindow.ts`](../src/provider/contextwindow.ts) | Asks the engine for its context window: llama.cpp's per-slot `n_ctx` or vLLM's `max_model_len`, never the trained length, which claims 131k on a server started with `-c 24576`                                                         | `version`                                    |
| [`provider/modellimits.ts`](../src/provider/modellimits.ts)     | Falls back to the models.dev catalog for a hosted endpoint's window and output cap, matched by base URL rather than by model id alone                                                                                                   | `templatekwargs`, `version`, `contextwindow` |
| [`search/_chrome.ts`](../src/search/_chrome.ts)                 | A dependency-free CDP client and browser host: discovery, a hidden launch, reattach                                                                                                                                                     | `debug`, `_sandbox`, `search/types`          |

### Context and repo

| Module                                                              | What it does                                                                                                                   | Local imports                        |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| [`context/repomap.ts`](../src/context/repomap.ts)                   | A repo map from the per-language regex table, with no parser dependency                                                        | `repomaplanguages`, `limit`, `_walk` |
| [`context/repomaplanguages.ts`](../src/context/repomaplanguages.ts) | The per-language regex table: which extensions it covers, what counts as a definition, what the file exposes                   | none                                 |
| [`context/gitignore.ts`](../src/context/gitignore.ts)               | Loads nested `.gitignore` files re-rooted to their own directory, plus `.git/info/exclude`, into one matcher                   | `gitdir`, `_walk`                    |
| [`tools/_deps.ts`](../src/tools/_deps.ts)                           | Checks the packages an edit imports against what is installed, so a hallucinated dependency surfaces at edit time (JS/TS only) | types only                           |
| [`check/typecheck.ts`](../src/check/typecheck.ts)                   | Runs `tsc --noEmit` before and after a turn's edits and reports only the errors the edits introduced; fails open               | `_sandbox`                           |

### Loop instrumentation

| Module                                                      | What it does                                                                                                                                                   | Local imports                  |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| [`agent/prefixtrace.ts`](../src/agent/prefixtrace.ts)       | Classifies why each request diverged from the previous one: append-only, trailing note, mid-history rewrite, tool list changed                                 | none                           |
| [`agent/prefillcost.ts`](../src/agent/prefillcost.ts)       | Prices each cache divergence in tokens reprocessed and seconds, from a prefill rate learned off time-to-first-token                                            | `decoderate` (types otherwise) |
| [`agent/decoderate.ts`](../src/agent/decoderate.ts)         | Decode tok/s: the engine's own timings where it reports them (llama.cpp), a derivation from the stream otherwise                                               | types only                     |
| [`agent/entropytrace.ts`](../src/agent/entropytrace.ts)     | Drift as numbers: per-round entropy (engine logprobs or the output's own) and smoothed KL against the previous and first round                                 | types only                     |
| [`agent/reasoningtrace.ts`](../src/agent/reasoningtrace.ts) | Detects rumination from 8-gram similarity across rounds and within one block                                                                                   | none                           |
| [`agent/readtrace.ts`](../src/agent/readtrace.ts)           | Detects read loops by coverage depth (how many times one line of an unchanged file was fetched) rather than by read count, so paging a big file is not flagged | types only                     |
| [`agent/continuation.ts`](../src/agent/continuation.ts)     | Resumes a thought cut off at the token limit instead of restarting it, gated on the block not being degenerate                                                 | `reasoningtrace`               |
| [`agent/contentspin.ts`](../src/agent/contentspin.ts)       | Cuts a reply whose visible output has started repeating itself, with a much stricter bar than for reasoning                                                    | `reasoningtrace`               |

### Terminal UI

| Module                                                      | What it does                                                                                                                                                                               | Local imports |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- |
| [`ui/syncframe.ts`](../src/ui/syncframe.ts)                 | Coalesces Ink's writes into one DEC 2026 synchronized frame, which stops flicker under memory pressure                                                                                     | `framedrops`  |
| [`display/livemarkdown.ts`](../src/display/livemarkdown.ts) | Closes the markup a streaming reply has opened but not finished, so bold, inline code and tables are styled from their first character instead of restyled when the closing marker arrives | none          |
| [`ui/termtext.ts`](../src/ui/termtext.ts)                   | Pads to the width a terminal actually draws, where `string-width` counts a text-presentation pictograph as two columns                                                                     | none          |
| [`ui/statuspack.ts`](../src/ui/statuspack.ts)               | Packs status chips into rows and holds the previous frame's breaks, so a ticking timer does not move the row count every second                                                            | none          |
| [`ocr/system.ts`](../src/ocr/system.ts)                     | Local OCR for images: the OS recognizer in a child process, so a fault in it cannot kill the UI, or the `tesseract` CLI on Linux                                                           | `tesseract`   |

One function worth taking on its own: `extractToolCallsFromContent` in
[`provider/client.ts`](../src/provider/client.ts) parses tool calls a model wrote as text
(`<tool_call>{json}`, Hermes `<function=…>`, pythonic `fn(k=v)`). The file around it is
Reika-specific; the function isn't.

Nearly every module has a colocated `*.test.ts` (`_carriers` and `latches` are covered through their
callers' tests). For the permission-boundary files (`_readonly`, `_danger`, `_sandbox`) the tests
are worth taking as well, since they enumerate the bypasses that were found.

## What lifts out as a design, not as code

These ideas are model-agnostic, but in Reika they're woven through the loop, so it's easier to
reimplement them than to extract them.

- **Requests stay append-only between shrink events.** Payloads stay live with frozen rendered
  bytes until the prompt crosses a threshold, then age in one batch. On a local engine, every
  mid-history rewrite re-processes the prompt from that byte onward, and hybrid/SWA models re-process
  all of it. One measured mid-context edit on a 27B cost 7.9 minutes, against 3.5 seconds for an
  append. Hosted prompt caching rewards the same discipline.
- **Ask for findings before a fold drops them.** Right before compaction, one extra tool-less round
  asks the model to write down what it has established, and the recap leads with that note. A recap
  that is only a ledger of reads loses everything the model concluded from them.
  See [Findings](findings.md#a-fold-should-ask-for-the-models-findings-before-it-drops-them).
- **Pin the opening tool result.** `/issue`-style flows fetch the task definition first, and
  oldest-first aging drops it first. After that, the model sees only a summary that reads like a
  result it already handled.
- **Make a dropped payload loud.** An aged result that serializes to its summary alone reads as
  "seen and handled", not as "gone". One ledger line per request says which results are gone and
  how to get them back.
- **Escalate loop breaking in stages: redirect, ledger, withdrawal, honest stop.** Withdrawal has to
  be enforced where calls are dispatched, not where tools are offered, because a model that calls
  tools in text routes around a tool that is merely missing from the list.
- **Push a background command's result; don't give the model a way to poll for it.** A status tool
  invites a small model to call it every round. Reika sends the output as one message at the next round
  boundary instead. A task can't outlive its turn: a model that finishes first is held until the
  results are in, since one that arrives a turn later is easy to mistake for an answer to the new
  request. And a slow command moves to the background once it has run for 30 seconds, rather than
  on the model's guess that it will be slow: with nothing in the prompt about slow commands, qwen4
  picked the background tool in 0 of 3 runs. The code is in
  [`agent/backgroundtasks.ts`](../src/agent/backgroundtasks.ts).
- **A local web front end is a remote control for a shell, so treat it as one.** Bind
  `127.0.0.1` only, and accept a request only when its `Host` is exactly `127.0.0.1:<port>` or
  `localhost:<port>` and its `Origin`, when present, matches; a DNS-rebinding page arrives naming
  its own host. Use no cookie, and no credential the browser attaches by itself: cookies on
  127.0.0.1 are shared across ports, and a model's sandboxed command can start its own server on
  one, which would then be handed the credential and could drive the agent from outside the
  sandbox. The page holds a bearer token and sets the header itself, and gets it by trading a
  single-use code carried in the link's fragment, which never reaches a request line or a
  `Referer`. Finally, deny the server's own port inside the sandbox, since reads are open and a
  command could otherwise read the token off the browser profile and approve its own actions. The
  full rule list, each with a test, is in [`web/server.ts`](../src/web/server.ts).

## What is tuning, and may not transfer

Every number below was fit to 8–35B models at Q2–Q4, on 16–32k windows, with some runs at 64k, from
a handful of model families. Treat them as starting points to re-measure, not as constants.

- **Detector thresholds**: crossSim 0.6 over a 2-round streak, the verbatim-abort curve (0.35 down
  to 0.25 between 16k and 28k chars), file overlap depth 4, the 0.7 aging watermark.
- **Compensations for weak models**: the read-first edit gate, plan grounding, the plan done-gate,
  the converge steer and logit recovery. On a frontier model most of these rarely fire. They cost
  little when idle, but they're a lot of code to carry for a model that doesn't need them.
- **Engine-specific pieces**: logit recovery needs llama.cpp's `/tokenize`, and the note-slot probe
  reads llama.cpp's own prompt-token counts.

The thing that does transfer is the method, below.

## Instrument before you intervene

Most of what Reika knows about small models came from logs and replays, not from reading
transcripts and guessing. The code for this is small; the habit is the part worth copying.

- **Log the mechanism, not just the outcome.** "The turn failed" says nothing about what to change.
  A line per round saying why the request diverged from the last one (`prefixtrace`), what that
  cost in prefill (`prefillcost`), or how similar this round's reasoning was to the last few
  (`reasoningtrace`) does. Write it to a file, never stderr, so it can't break a terminal UI.
- **Record the configuration in every log.** Each Reika debug log opens with a `flags` line listing
  the experiment variables that were set (values reduced to numbers or `set`, so no keys or paths
  leak). It's a few lines of code, and it caught an A/B whose two arms, named on/off by filename,
  turned out to be the same configuration.
- **Check the arms before reading the numbers.** A report script should refuse to compare an arm
  whose build never fired the feature, and call two identical configurations a variance baseline
  rather than a result. [`evals/readtrace-report.ts`](../evals/readtrace-report.ts) does both.
- **Replay saved sessions before spending a model run.** A change to a classifier or an aging rule
  can be run against everything users have already done: [`evals/danger-replay.ts`](../evals/danger-replay.ts)
  prints every bash command whose approval label moves, and [`evals/aging-replay.ts`](../evals/aging-replay.ts)
  priced a shed-order change as null with no model at all. The scripts are tied to Reika's session
  format, but the pattern isn't.
- **Repeat when the question is how often; instrument when it's why.** One run tells you a
  mechanism exists. It can't tell you a rate, because byte-identical inputs to a Q2 model have
  produced 52, 16 and 6 tool calls. Put each intervention behind a flag with a baseline arm and
  judge it over 3+ runs.
- **Make a failure say what happened instead.** An eval assertion that returns a bare `false`
  throws away an expensive, non-deterministic run. Say whether the model re-ran the command,
  routed around it, or answered from what it already had.

## Decisions measured, not assumed

Each of these cost a debugging session to learn. They apply to any harness, whatever its model.

### Forbid tool calls at the sampler, not by dropping the tools

To get a reply with no tool call (a summary round, a report at a budget cap), send
`tool_choice: 'none'` and keep the tool list. Chat templates render the tool list into the system
turn, so `tools: []` changes the prompt from its first bytes. Qwen3.8's template puts the tools
_before_ the system prompt: rendered with and without them, the two prompts shared 228 bytes. Reika's
compaction note round first shipped with `tools: []` and re-prefilled the entire request (7–11k
tokens on a 24k window, 6–9 minutes at 20 tok/s) right before the fold re-prefilled it again. Keeping
the tools leaves the rendered prompt byte-identical, and llama.cpp gates only the sampling grammar on
`tool_choice`. Send the tool list of the last request actually sent, too: a list that changed since
then is the same full re-prefill.

### Don't send a harness note in the user role on a thinking model

LFM2.5 and Qwen3.6 templates drop every `<think>` block before the newest user message. A
per-round harness note sent as a user message therefore hides all of the model's earlier reasoning
from it, and the model re-derives it: after the first context shed, it restated earlier analysis in
70–75% of rounds, against 3–17% once its reasoning was visible again. Send
`chat_template_kwargs: {preserve_thinking: true}` where the template honours it. Where it doesn't (an
engine that ignores the field, or a template with no switch), attach the note to the newest tool
result instead. With the kwarg suppressed, that took restating from 67% to 6–19%, and cut the calls
the model made to withdrawn tools from 79 to 7–14.

### A one-off instruction the model must obey goes in a user message

This looks like it contradicts the previous point, and the difference is what is at stake. When a
user declines an action and says why, a small model given the reason inside the tool result read it
as the environment refusing and reran the command: 0 of 3 runs complied with the reason in the
result, 0 of 3 with it reworded as "the user's own words", and 3 of 3 with it sent as a user message.
For a per-round note, hidden reasoning is the bigger cost. For a single instruction, authority is.

Both costs are a reason not to bend roles to fit an engine's cache. A model that can't roll its
memory back (a hybrid or recurrent model, or SWA without `--swa-full`) can only resume from a
checkpoint, and llama.cpp places those by role: at the start of the last user message, at earlier
user messages at least `--checkpoint-min-step` tokens apart (8192 by default), and just before the
end of the prompt. A divergence anywhere else re-prefills from the checkpoint before it. That makes
it tempting to send tool results as user messages, which would apply both costs above on every
round. An agent loop that keeps its requests append-only doesn't need it: each request extends the
state the engine already holds, and a trailing note sent in the user role starts exactly at the
last-user checkpoint. What falls between checkpoints is a context shed, which rewrites history
further back. Checkpoint spacing is the engine's setting to tune; the roles stay the model's.

### Search an engine whose links carry the real address, and check by count

On live results pages, Google and Bing launder every outbound link through a tracker
(`google.com/goto?url=…`, `bing.com/ck/a?…`): 0 of 53 and 0 of 46 visible links survived to a usable
URL, and `cite` is a display string, not a fallback. Brave did the same in November 2026: most of
its ranked results now link to `search.brave.com/go/v1#<token>`, with the destination nowhere on the
page. Reika searched Brave at the time, and a coding query came back as one result out of 93 links,
that one Brave's footer link to its security disclosure page.

DuckDuckGo's HTML version (`html.duckduckgo.com/html/`) still gives each result's address, in the
`uddg` parameter of its link, so it can be read without following the redirect. On the same day it
gave 8 relevant results with real titles for a coding, a current-events and a general query, where
Brave gave 1, 2 and 4.

Two things follow for any harness that reads a results page:

- **An engine that changes does not fail; it answers badly.** A page whose results are all wrapped
  links still has a footer, so the extractor returns one stray link and the search looks like it
  worked. Fall back to the next engine on too few usable results, not on errors, and skip links in
  the page's header, footer and navigation.
- **Test the filter against recorded pages.** Record each engine's links with the same collector the
  browser runs, and test the filter on them in CI. A redesign then fails a test instead of reaching
  the model as a search that found nothing.

### Use a persistent browser profile, not a fresh headless one

A fresh headless profile is the shape search engines CAPTCHA. A persistent `--user-data-dir` is the
anti-bot mechanism, and a bot check is something a human solves once: after one manual solve on
Brave, the profile has been served normally since. DuckDuckGo's check has not appeared in practice
yet (150 searches from a fresh profile, none challenged), so whether its solve persists is unknown.
Raise the window and wait for the human rather than retrying
with backoff, since the check does not clear on its own.

### Gate a sandbox's network-denial message on the output, not the command

A network denial never says "permission". Under a sandbox that denies the network, `curl` reports
`Could not resolve host` (and nothing at all under `-s`), `git push` says to check your access
rights, and `npm install` says to check your proxy config. Each points at a real but wrong repair,
which is how a model starts a spiral, so a denied command needs a note saying it was the sandbox.
Gating that note on the command's name fired on every red `npm test`, every failing `cargo test` and
`git diff --exit-code`'s exit 1, which taught the model to blame the sandbox for real failures.
Match the texts each client actually prints under denial instead.

### Lift undici's 300-second timeouts for local engines

A server that is prefilling sends zero bytes, which looks exactly like a hang. Node's `fetch` is
undici, whose 300-second header and body timeouts abort any turn whose prefill runs longer: about
6.5k prompt tokens at 23 tok/s on a 16 GB M2 is already over. Reika borrows the running undici's
`Agent` off its global symbol, so no new dependency, and defaults to no stream timeout at all, since
the user can cancel a server that really is hung.

The full record, with the A/B arms behind each default, is in [`AGENTS.md`](../AGENTS.md) and
[Findings](findings.md).
