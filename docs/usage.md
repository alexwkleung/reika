# Modes, headless and commands

[← README](../README.md)

## Modes

`Shift+Tab` cycles through them, or switch directly with a slash command. The next session opens in
the mode and model you ended the last one in (see
[Last session state](configuration.md#last-session-state)).

| Mode      | What it does                                                                 | Pick it when                                                                                   |
| --------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `agent`   | The default: the model reads, edits, and runs commands                       | Most tasks, on any model                                                                       |
| `plan`    | Read-only exploration that ends in a written plan; `/implement` runs it      | You want to agree on the approach before anything changes: unfamiliar code, multi-file changes |
| `minimal` | Shell only, with no repo map or project context loaded upfront               | The context window is small and you want as much of it as possible left for the task           |
| `vibe`    | Plans first, then implements the plan, on every prompt                       | You want to watch a model take a task end to end on its own; not the mode for best quality     |
| `grind`   | Agent turns run a fixed, careful procedure: define done, test, review        | A harder change where checking the work is worth about 3× the time; a larger window helps      |
| `chat`    | Conversation with a separate history; reads files, no changes                | A question that doesn't need the repo                                                          |
| `basic`   | Plain conversation: no tools at all, and a separate history                  | A small model, or one with weak tool calling, that should just talk                            |
| `shell`   | Your input runs as a shell command, and the output joins the agent's context | You want to run something yourself and have the model see the result                           |

Each mode also shows a tag in the status bar while it is active.

### Agent

The default. Your input goes to the model, and the model can call tools.

### Plan

Read-only exploration. The model gets only `read`/`list`/`grep`/`glob`, `ask_user` (unless
`REIKA_ASK=0`), a read-only `bash` (unless `REIKA_PLAN_BASH=0`), and the
web tools (`fetch_url` when online, plus `search` when a provider is configured). With no `edit` or
`write`, it can't change anything. It explores, then writes a numbered, file-specific plan.

History is **shared** with agent mode, so the flow is: `/plan`, the model writes the plan, then
`/implement` (or `/agent` and a prompt) carries it out with the plan already in context. `/implement`
asks which mode should carry it out: agent (preselected, so Enter alone is enough), minimal or grind.
The session stays in that mode afterwards.

Text after a mode command is that mode's first prompt, so `/plan add a dark mode` switches and starts
the plan in one line, and the same goes for `/agent`, `/minimal`, `/vibe`, `/grind`, `/chat` and `/basic`. The
text expands like a typed prompt (`@` files, pasted text, images, pasted links), and `/plan <text>`
while already in plan mode just sends it. A skill works there too: `/plan /issue 14` runs the skill in
plan mode. `/shell` is the exception: it takes no prompt, and says so
rather than dropping the text (use `!<command>` to run one line from any other mode).

A turn that writes a plan ends with `Plan ready — /implement to execute it, or switch to /agent,
/minimal or /grind and start.` in the scrollback, with the first words tinted so it stands out as the
next step. The line only appears when it's useful: a plan turn that ends in prose without steps
doesn't get one, and neither does vibe's plan phase, which Reika implements on its own.

`reika --mode plan`, `REIKA_DEFAULT_MODE=plan` (or the legacy `REIKA_PLAN_EXPERIMENT=1`) start the session in plan mode.
`/agent` returns.

#### Refining a plan

The plan doesn't have to be right the first time. Another message in plan mode, such as "use the other
approach" or "also cover the settings screen", runs as a _refinement turn_: Reika tells the model that
the plan above is the current one, to keep the steps that still hold, change what the new message asks
for, and rewrite the whole plan.

- A message that only asks about the plan ("why step 3?") is answered without re-emitting it, and the
  plan stays live as written.
- A message that is plainly a different task, leaving the plan above behind, is planned from scratch.
  The model is told to do this only when the message has nothing to do with the plan, so anything
  ambiguous is treated as a revision.
- The rewritten plan is a new plan message, so the checklist, the handoff to agent mode and
  `/implement` all use the newest one. The older plan is replaced, and the handoff summary folds it
  away.
- When a model stalls and Reika has to make it write the plan, that step keeps the previous plan and
  the latest message, so a model that stalls mid-refinement can't quietly rebuild the plan from the
  original request.

Otherwise it works like any plan turn. Exploration stops under the same rules (when rounds stop
turning up anything new, or at the round limit), so a refinement that only needs "check one file,
adjust one step" costs one or two rounds rather than a fresh exploration. If the revised plan comes back
with exactly the steps it had before, a `warn` line in the scrollback says so (unless the message was a
question), so a request that didn't land doesn't pass for a successful revision. Vibe never refines: a
later vibe prompt is a new task, and its plan phase starts fresh.

#### Plan checklist

While a written plan is being implemented, the UI shows its numbered steps as a live checklist. Steps
are checked off from what Reika sees happen, never from the model's own claim of progress. There are
three signals:

- a successful `edit`/`write`, or a `bash` command that changed the file, to a file the step names,
  by the main agent or by a subagent that finished;
- a step-quoted code snippet appearing in the lines an edit changed, so a plan that names the wrong
  file still checks off when the model edits the right one (the receipt says so);
- a successful (exit-0) `bash` run containing the step's quoted command, so "run typecheck/tests" steps
  complete. `npm run lint` does not match `npm run lint:fix`, and a run that pipes the command
  (`pnpm run check | tail -40`) does not count unless it sets `pipefail`, since the pipe's exit
  status is the last command's.

An edit that only removes lines, or a deleted file, counts only for a step that asks for something
to go away (remove, delete, move, rename, inline…).

Progress is worked out from history each turn, so it carries across turns. When older context is
compacted, the plan and the request after it are kept as long as a step is still open. Steps with none of these
signals are shown but can't be checked off automatically.

**Plan alignment** (on by default; `REIKA_PLAN_ALIGN=0` turns it off) shows the checklist to the model
too. It goes into the system prompt every round of an implementing turn, so the plan can't drop out of
context, and a turn that tries to finish with checkable steps still open is sent back once, with the
unfinished steps quoted. If it finishes anyway, the leftovers are marked waived (`~`): decided once,
and not raised again on later turns.

#### Read-first edits

On by default; `REIKA_READ_FIRST=0` turns it off. When the model edits a file whose contents aren't in
its context (it never read it, through `read` or a one-file `cat`/`sed -n`/`head`, or the read has
since dropped out), the first such `edit` is held back once and the model is told to read the file and
redo the edit from its real contents. Reading first beats working out why an `old_string` didn't match
after the fact. A file is sent back at most once per turn, and the redone edit always runs. An edit
skips the read when its `old_string` is at least 24 characters and matches the file exactly once,
since that text can't be a guess.

#### Read-only bash

On by default; `REIKA_PLAN_BASH=0` removes it. Plan (and vibe) mode gets a `bash` for the kind of
looking around that takes a pipeline, which `read`/`grep`/`glob`/`list` can't do: `grep … | head`,
`find`, `wc -l`. A strict allowlist decides what runs:

- Only listed inspection commands and pipelines of them run, plus a fixed set of GitHub reads
  (`gh pr view|list|diff|checks|status`, `gh issue view|list|status`,
  `gh repo|run|workflow|release view|list`, `gh label list`,
  `gh search issues|prs|repos|code|commits`, and `gh api` as a GET that isn't `graphql`), so a plan
  can be based on the issue or PR it answers.
  A `timeout N` in front of a command is allowed, and the command after it is what gets checked.
- `pr checkout`, clones, downloads, `--web` and `--watch` stay out.
- Redirection, command substitution, `awk`, any `sed` other than a range print
  (`sed -n '120,180p' file`) and anything unlisted are refused, with the rule and the way out stated
  in the result.

It runs without an approval prompt, since the allowlist has already shown the command can't change
anything, and plan mode's other four tools read any path without asking anyway. The ordinary `bash` in
agent mode prompts as usual. The plan prompt follows the setting, so with `=0` it tells the model
commands are unavailable.

#### Web lookups

Plan (and vibe) mode also gets `search` (when a search provider is configured) and `fetch_url`, so a
plan can draw on things the repo can't answer: a library's docs, an API's shape, an issue the request
links to. Both only read, so plan mode still can't change anything, and `fetch_url` still asks before
opening a URL that carries data, as in agent mode. Offline, neither is available (see
[Tools](tools.md)).

The plan prompt only mentions them when they're available, and the running list of what the model has
examined includes its searches and URLs alongside files and commands, so a model that looked something
up isn't told it has examined nothing. With `REIKA_URL_GROUNDING=1`, the check when a plan is written
is a backstop: a URL the plan names without having fetched it still gets verified.

### Vibe

`/vibe` plans and then implements on every prompt. Each prompt first runs as a plan-mode turn
(read-only tools, same stopping rules), and if it ends with a written plan, the plan is carried out
right away as a normal agent turn, with no `/implement` needed. If the plan phase is aborted (ctrl-c)
or ends without a plan, it stops there and nothing else runs.

Approvals work as usual: the implement phase prompts for edits and commands exactly like agent mode,
so `REIKA_AUTO_APPROVE` and `/approvals` are still the only things that change what runs on its own.
It's probably not the mode for the best results; it's there to watch a local model take a task end to
end by itself. `REIKA_DEFAULT_MODE=vibe` starts the session in it.

### Minimal

`/minimal` runs agent turns without the upfront context (no repo map, project summary or `AGENTS.md`
in the system prompt), with `bash` as the only work tool, plus `ask_user`.

### Grind

`/grind` runs agent turns whose prompt is a fixed seven-step procedure instead of the usual agent
rules: pin down what "done" means, look before acting, name two approaches and pick one, make the
smallest change, prove it by running the tests and an edge-case check of its own, review `git diff` and
the callers, and report what was and wasn't verified. These are the steps a strong model takes without
being asked, written down for one that might not.

- It's slower than agent mode (about 3× on the measured fixtures), and it's the one mode that reliably
  reviews its own diff and says what it left unverified. It's meant for harder changes where that care
  is worth the time.
- Tools are `bash`, `read` and `edit`, plus `ask_user`, `background_task` (with its `stop_background_task`)
  and the web tools under the same conditions as agent mode (`fetch_url` when online, `search` with a
  provider). A slow suite or build can be moved to the background rather than blocking the round.
  Project context stays in.
- The loop detectors work as in agent mode. The prompt asks the model to verify by running commands
  rather than by thinking it over again, which keeps it clear of them.
- `REIKA_DEFAULT_MODE=grind` launches in it. Compare modes with
  `pnpm run eval grind-chunk --mode=grind` (and `--mode=agent`, `--mode=minimal`), 3+ runs each.

### Chat

`/chat` is plain conversation with the model, with a short prompt and no project context loaded. It can
look things up but not change anything: `read`, `list`, `grep` and `glob` for your files, plus
`fetch_url` and, when a provider is configured, `search` (neither when offline). There is no shell.
Ask it about a folder of notes or papers and it finds the files itself; a long web page or PDF it
fetched can be read past the first part. Its history is kept separate from agent mode, so switching
back and forth leaves each side's history as it was.

### Basic

`/basic` is plain conversation: no tools at all, one line of system prompt, and a history of its own
(separate from chat as well as from agent). The request carries the conversation and nothing else, so
it is the mode for a small model, for one with weak or no tool calling, and as a base for
conversation-only modes. `@`-mentioned files, pasted images and large pastes still expand, because
you asked for them; a pasted link is left as typed rather than fetched, since the mode makes no web
request. `/compact` is refused here as it is in chat (use `/new`), and the prompt is fixed for now.

### Shell

`/shell` runs your input as bash directly, with no model and no approval, and streams the output to the
scrollback.

To run a single command without leaving the mode you're in, start the line with `!`, as in
`! git status`. The prompt changes to `$` while you type it. It works in every mode but chat and basic, and it
is the same as a line in shell mode: no model, no approval, and no terminal input, so an editor or a
password prompt won't work. While a turn runs, it waits in the queue like any other line.

The model sees what you ran along with your next prompt, from any mode but chat or basic: each command, its
exit status, and the end of its output. That's up to 4KB per run on a large context window and about
1KB on a 16k one, with room for two runs in total, newest first, so an older run may come through as
just its command line. Output that gets cut is saved to a temp file the model can read. `/new` drops
runs that haven't been sent yet.

## Web front end

`reika web` serves the same session to a browser tab on this machine, and `reika web --window` opens
it in an app window. It's experimental; see [Web front end](web.md).

## Math in replies

LaTeX in a reply is drawn as math: Unicode on one line in the terminal (`∑ᵢ₌₁ⁿ xᵢ²`,
`(−b ± √(b² − 4ac))/(2a)`), a typeset formula on the web page.

- **Delimiters:** `\(…\)` and `$…$` in a line of text, `\[…\]` and `$$…$$` for a formula of its own,
  and a ` ```math ` block. A ` ```latex ` or ` ```tex ` block stays code.
- **Single `$` signs** are usually prices or shell variables in a coding session, so they count as math
  only when it is clear: `$x^2$` and `$n$` are drawn, `$5 and $10` and `$HOME:$PATH` are not.
- **Covered:** Greek letters and common symbols, sub- and superscripts, `\frac`, `\sqrt`, `\binom`,
  sums, integrals and limits, named functions, accents, `\text`, `\mathbb`, `\mathcal`, `\mathbf`,
  matrices, `cases` and `aligned`.
- A formula that uses anything else is shown exactly as the model wrote it. `/copy` always copies the
  LaTeX.

## Diagrams in replies

A ` ```mermaid ` block holding a flowchart or a sequence diagram is drawn with box characters in
the terminal once the block is complete:

```text
     ┌──────┐
     │ Read │
     └───┬──┘
         │
         ▼
   ┌──────────┐
   < Changed? >
   └─────┬────┘
    ┌────┴────┐
   yes       no
    ▼         ▼
┌──────┐  ╭──────╮
│ Edit │  │ Stop │
└──────┘  ╰──────╯
```

- **Flowcharts** are drawn with their loops and merging branches routed around the boxes. One with a
  subgraph, or with so many links that one finds no way through, is shown as its source.
- **Sequence diagrams** are drawn with their notes, numbers and `loop`/`alt`/`par` blocks. One with a
  named `box`, or a participant created or destroyed part-way, is shown as its source.
- **Width.** Labels wrap to fit the pane, and a flowchart may be turned from across to down. A diagram
  that still does not fit is shown as its source.

Other diagram types stay code blocks, as does a diagram in a Thinking block. The
[web page](web.md) draws every flowchart and sequence diagram as a picture. The terminal
does not show the source of a drawn diagram; `/copy` copies the reply with it.

## Watching a session

`reika debug` follows a running session's debug log from a second terminal and says in plain words how
each round went. The session has to be started with `REIKA_DEBUG=1`, which is what writes the log.

```sh
REIKA_DEBUG=1 reika      # in one terminal
reika debug              # in another; asks which session if several are running
reika debug --list       # recent sessions, running ones marked
reika debug 0888d8       # one session by its id, running or finished
reika debug --raw        # the log's own lines
```

```text
turn 1 · agent mode · lfm2.5-24b-a2b
r7   ✓ cache 86% reused · 8s prefill · context 19k of 20k · wrote 51 at 35 tok/s
r7   ↳ Read src/config.ts (shell)
r8   · context nearly full: trimmed 10 old results
r8   ! cache lost (old results were trimmed): re-reading 10k tokens, about 32s
r8   · cache 20% reused · 28s prefill · context 13k of 20k · wrote 486 at 34 tok/s
```

`r8` is the round. `✓` is a round with nothing wrong, `!` is worth knowing, `✗` means something was cut,
paused, stopped or failed, `·` is neutral, and `↳` is a tool call. "Context 19k of 20k" counts up to the
point where Reika starts trimming, which is below the model's window. A server that doesn't report its
cache or prefill time gets a line without them. A subagent's rounds are indented under its parent's.

It only reads the log, so it can't slow down or change the session, and ctrl-c stops the watching, not
the session. A log written to `REIKA_DEBUG_FILE` isn't listed. `--raw` leaves out the per-frame
`stream-frame` lines, `--list` shows the 15 most recent sessions plus every running one, and with no
session running it exits 1 and names the last one to follow.

## Web search and pages without the model

Two commands do what the `search` and `fetch_url` tools do, with no model, no turn and no
`REIKA_MODEL` needed. They're for scripts, other harnesses, and for checking that search works or
clearing a bot check without spending a turn on it.

```sh
reika search "cargo audit advisory"        # numbered title, URL and snippet for each result
reika fetch https://doc.rust-lang.org/std/ # the page's readable text, and nothing else
```

Results go to stdout and everything else — notices, errors, the bot check — goes to stderr, so
`reika search … > results.txt` is safe. `--json` prints the same thing for a script: `{ "query",
"results": [{ "title", "url", "snippet" }] }` for a search, `{ "url", "content" }` for a page.

| Exit status | Meaning                                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`         | the results, or the page's text                                                                                                             |
| `1`         | nothing there: the engine answered and nothing matched, or the page has no readable text                                                    |
| `2`         | bad arguments                                                                                                                               |
| `3`         | blocked or refused: a bot check nobody cleared, no browser, every engine refused; a page that isn't text (a PDF, say), or a private address |
| `4`         | the search or the fetch itself failed: network down, SearXNG not answering, an HTTP error, no search provider configured                    |

A refused search is never exit `1`: a script that retries with a reworded query against a bot check
would retry against a wall ([#236](https://github.com/alexwkleung/reika/issues/236)).

**Bot checks work as they do in a session.** The browser window opens on the check, the search waits
up to two minutes for someone to solve it, and then the same search finishes. `--no-wait` is for an
unattended run: the window still opens on the check, and the command fails with exit `3` at once.
One solve persists for that profile, so the next run is served.

**A private address needs `--allow-private`.** `reika fetch http://localhost:3000/` is refused by
default, and so is a public name that resolves to a private or loopback address, or a redirect onto
one: a typed URL is a person's request, but an agent's `reika fetch` can as easily carry its prompt,
a search result or its own invention. `--allow-private` says a human meant it.

**A page is printed whole, up to 5MB.** Past that you get its start only, with a note on stderr.

**What it doesn't do.** It isn't `fetch_url`: no saved copy of the page, no per-turn budget, no
untrusted-content header, no PDF text and no OCR — a PDF is refused with its type named. Both
commands pick a search provider and apply the host rules exactly as the tools do, so
`REIKA_SEARXNG_URL` and `REIKA_CDP_SEARCH` decide what runs (and a SearXNG instance shadowed by
Chrome is named on stderr). For the same reason a one-shot `reika search` drives the same Chrome as
a session, which opens with the command and closes when it exits — back-to-back calls each start it
again. It stays open if it was already running, or while a bot check is unsolved
([#1457](https://github.com/alexwkleung/reika/issues/1457)). The profile is on disk, so the cookies
and the solved checks survive.

Neither command is a way around the sandbox: `reika` is not one of the commands a model's shell keeps
the network for, so a sandboxed `bash` call running either one is denied the network. Both also ask for
approval first, as `curl` does, and an approved one runs outside the sandbox.

## Launch flags

Shortcuts for settings you'd pick per launch. These work with `reika`, `reika -p` and `reika web`
(after the word `web`), apply to that launch only, and beat the matching environment variable, which
still works on its own.

| Flag                 | Same as                                                                                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--yolo`, `--bypass` | `REIKA_AUTO_APPROVE=bypass`: nothing asks. The sandbox stays on, so on macOS installs, `git push` and other commands that need the network still fail |
| `--no-sandbox`       | `REIKA_SANDBOX=0`: shell commands run unsandboxed. `reika --yolo --no-sandbox` leaves nothing between the model and your machine                      |
| `--mode <mode>`      | `REIKA_DEFAULT_MODE=<mode>`: `agent`, `plan`, `vibe`, `minimal`, `grind`, `chat` or `basic`                                                           |
| `--profile <name>`   | No variable. Opens on that profile and stays on it across mode switches, like a `/model` pick, but the next launch doesn't remember it                |

### Reopening a session

```sh
reika -c                  # or --continue: this project's latest session
reika --resume            # or -r: pick from this project's sessions
reika --resume 8d90ed     # that exact session
```

When you exit, the last line printed is the command that reopens the session you were in
(`Resume this session: reika --resume 8d90ed`), so two terminals in one project don't get mixed up. It
isn't printed when nothing was saved (an empty session, or
`REIKA_AUTOSAVE=0`). The id is the end of the session's file name; if two share one, Reika lists both and
takes the full name.

These behave like `/resume`: the history comes back, and the mode and model are the ones a launch would
open on, so `--mode` and `--profile` combine with them. A session that holds only a chat (or only a basic
conversation) opens in that mode, and one with no chat opens in agent mode if you were in chat. `reika web` takes `-c` and
`--resume <id>` (its History pane is the list), and `-p` takes neither. If the session was last open in
another folder that still exists, Reika asks whether to go to that folder or stay in the current one
(ctrl-c cancels the resume); a folder that has been deleted opens the session where you are, with a
line saying so.

Opening a session that another Reika already has open is fine: this one continues in a copy, which
loads the history (all of it apart from a turn the other one is running right now), saves its turns
to a file of its own, and says so in the scrollback. Before, both wrote to the one file and the last to
save lost the other's turns.

## Headless mode

`reika -p "<prompt>"` runs one turn with no TUI and prints the reply to stdout. It's for scripts,
other harnesses, and letting an agent run Reika itself against a model server. The config and the turn
are the same as in the TUI (the loop, tools, compaction and skills), so a headless run is a faithful
stand-in when debugging.

```sh
reika -p "summarize what this repo does"
echo "explain src/agent/loop.ts" | reika -p          # prompt from stdin
reika -p --mode plan "how would you add X"           # agent (default) | plan | vibe | minimal | grind | chat | basic
reika -p --profile kimi "review this diff"           # run on a named profile
reika -p --json "count the tests" | jq '.[-1].content'   # every message the turn appended
reika -p --stream "explain the build"                # print the reply as it is generated
reika -p --json --stream "..." | jq -c .role         # one message per line (NDJSON) as each lands
reika -p --save "..."                                # write the transcript like /save
reika -p -i "..."                                    # ask approvals and questions on the terminal
reika -p "/verify the input box"                     # run a skill, with the rest as guidance
pnpm run dev -p "..."                                # from a checkout: pnpm forwards -p itself (npm: npm run dev -- -p); banner on stderr
```

- **Approvals** follow `REIKA_AUTO_APPROVE`, with no prompt to fall back on: `bypass` runs everything,
  `safe` (the default) runs ordinary edits and commands and _declines_ anything flagged as dangerous,
  and `off` declines every edit and command (the model is told). Set it explicitly for a run that must
  not write. `ask_user` is never offered.
- **Interactive** (`-i`, `--interactive`): the dialogs the TUI would open are asked on the terminal
  instead of declined. That covers approvals (approve, decline, always for this run, or decline with
  what to do instead), `ask_user` questions (the tool is then offered to the model), and the skill and
  pasted-link confirms. Each is a numbered menu, and Enter takes the marked default, the same row the
  TUI starts on. The menus go to the terminal itself, so stdin can still carry the prompt and stderr
  can go to a log. A run with no terminal (cron, CI) exits with an error instead of waiting for one.
- **stdout is the reply only.** Notices the TUI would put in the scrollback (a fold, a declined
  command, a skill match) go to stderr, and `REIKA_DEBUG=1` still writes the log file.
- **Streaming** (`--stream`): by default nothing prints until the turn ends. With `--stream`, the reply
  text goes to stdout as the model writes it, from every round, so text written before a tool call
  shows too, separated by a blank line. Each tool call's summary goes to stderr
  (`reika: ↳ Read src/a.ts`). Reasoning, a subagent's own rounds and the compaction note stay off
  stdout. With `--json`, each message prints as its own JSON line once it's final: the same objects
  `--json` alone prints as one array at the end. A model with no native tool-call template writes its
  tool calls as text, and that text can show up in the stream; the TUI hides it once the round is done,
  but a pipe can't take it back.
- **Exit status:** 0 on a reply, 1 on an error or a turn that ended without one, 2 when Reika stopped
  the turn itself (a model stuck in a loop, or the round limit), and 130 when interrupted (ctrl-c aborts
  the turn cleanly). A stopped turn prints nothing to stdout. What happened goes to stderr, and `--json`
  marks that message with `harnessStop`.
- **Run summary:** a line on stderr at the end names the model, tokens, time and saved session, the
  same numbers the TUI shows in its status bar.
- **Profiles** (`--profile <name>`): the run uses that profile, ahead of a launch `REIKA_MODEL` and of
  the mode's own model in `REIKA_MODE_MODELS`. Names match case-insensitively. An unknown name prints
  a notice on stderr listing the defined profiles, and the run uses the profile it would have used
  without the flag. A failed turn names the profile and base URL it was on.
- **Auto-save**: a run is saved alongside the TUI's sessions, so `/resume` lists it with them and the
  TUI can pick up where the run left off. `REIKA_AUTOSAVE=0` turns it off. `--save` still writes its
  own `/save`-style transcript as well.
- It's one turn per process, though `--mode vibe` still runs both its plan and implement phases.

### Unattended sessions

For a TUI session left to run on its own (a long turn grinding while you do something else, or
overnight), `REIKA_UNATTENDED=1 reika` gives the TUI the same approval rule as headless: anything that
would prompt is declined, the model is told nobody was there to approve, and `ask_user` isn't offered,
so the turn never stalls on a dialog. The status bar shows `unattended` while it's on.

Back at the keyboard, `/unattended off` puts the prompts back so you can have the model run what it was
declined, and `/unattended on` does the reverse for a session you started attended and are now leaving.
Each turn that declined something ends with a `Declined while unattended` list, built from the declines
themselves, and the model is told to name any judgment call it made alone in its final reply.

How far the model gets on its own depends on the model and the context window. Reika only guarantees
it won't sit waiting for you.

## Keys

In the terminal. The web page has its own, listed in [Web front end](web.md).

| Key                | What                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| Enter              | Send. While a turn runs, the line is queued and sent when it ends.                                        |
| Ctrl+J             | New line. Shift+Enter does the same where the terminal sends it, as does a trailing `\`.                  |
| ↑ / ↓              | Move between the lines of the box; past the first or last line, the lines you sent.                       |
| Esc                | Stop the running turn, from an empty box.                                                                 |
| Ctrl+C             | Stop the running turn; on a typed line, clear it (↑ brings it back); twice on an empty box, exit.         |
| Shift+Tab          | Cycle the mode (agent → plan → minimal → vibe → grind → chat → basic → shell); ignored while a turn runs. |
| Ctrl+V / Alt+V     | Paste an image: its text is read out and attached. Alt+V in Windows Terminal, which keeps Ctrl+V.         |
| Ctrl+A / Ctrl+E    | Start / end of the line.                                                                                  |
| Ctrl+← / Ctrl+→    | Jump to the start / end of the line.                                                                      |
| Ctrl+B / Ctrl+F    | Back / forward one character.                                                                             |
| Alt+← / Alt+→      | Back / forward one word (Alt+B / Alt+F too).                                                              |
| Ctrl+W / Alt+D     | Delete the word before / after the cursor.                                                                |
| Ctrl+U / Ctrl+K    | Delete to the start / end of the current line (at the line edge, the line break too).                     |
| Ctrl+D / Fn+Delete | Delete the character under the cursor.                                                                    |

## Slash commands

Type `/` in the input to see suggestions. A command that takes an argument shows it there, and dimmed in
the input box (terminal and web page) after you type a space: `<path>` is required, `[name]` is optional. An MCP command's
hint comes from the tool's schema: `<query>` when it takes one string field, `{"owner": …, "repo": …}` when it takes JSON
(the required fields alone, or `<json>` / `[json]`, when the whole schema is too wide for the row). The hint goes away once you
type, and is never sent. A command with a second argument hints it after the next space: `/worktree 1418 ` shows `[prompt]`. Highlights:

| Command                                                                                                                                             | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/help`                                                                                                                                             | List all commands                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `/new` / `/clear`                                                                                                                                   | Reset conversation, tokens, mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/cd <path>`                                                                                                                                        | Change cwd (re-indexes repo map). Tilde works.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `/worktree <name> [prompt]`                                                                                                                         | Make a worktree `../<repo>-<name>` on a new branch `<name>` from the remote's default branch, then move the session into it, as `/cd` does (no model call; a slash in the name is a dash in the folder). It runs `git fetch` first and uses the last fetched copy when that fails; ctrl-c cancels. A prompt after the name is sent from the new worktree, and may be a skill command (`/worktree 1418 /issue 1418`). An existing worktree with that branch is switched to; a branch or folder alone is refused, naming what is in the way. Shell mode does not send the prompt, and a submodule, bare repository or separate git dir is refused. The receipt names the base and its commit, says what was left in the old checkout, and ends with the `/cd` back |
| `/shell` / `/chat [prompt]` / `/basic [prompt]` / `/plan [prompt]` / `/vibe [prompt]` / `/minimal [prompt]` / `/grind [prompt]` / `/agent [prompt]` | Switch modes (shell / chat / basic / plan / vibe / minimal / grind / back to agent). A prompt after the name is sent as that mode's first message; `/shell` takes none and says so                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `/implement [guidance]`                                                                                                                             | Execute the plan above (optional guidance). From plan mode, pick agent, minimal or grind (agent preselected) and the session switches to it; in agent, minimal or grind it runs in the mode you are in, and chat, basic and shell refuse it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/compact`                                                                                                                                          | Compact older context now, without a prompt: the model writes a compaction note, then older turns fold into the recap it feeds. Folds number across manual and automatic compaction alike. Refused in chat, basic and shell mode; in vibe it runs as one agent turn.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `/model [name]`                                                                                                                                     | Pick a model or profile (bare command opens the picker; a name switches directly, even to a model not in your config)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `/cwd` / `/tokens`                                                                                                                                  | Show the working directory / this session's token usage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `/approvals [on\|off]`                                                                                                                              | Show or toggle session auto-approve (bare command opens the on/off/cancel picker). An explicit `REIKA_AUTO_APPROVE=safe` or `bypass` still wins: the bare command then shows that forced setting instead of a picker, and `on`/`off` says the toggle has no effect.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `/unattended [on\|off]`                                                                                                                             | Show or toggle unattended (bare command opens the on/off/cancel picker): anything that would prompt is declined and listed at turn end, and questions go unanswered. `REIKA_UNATTENDED=1` sets the starting state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `/anon [on\|off]`                                                                                                                                   | Show or toggle anonymized display (bare command opens the on/off/cancel picker): hides your name, email and account slugs in the scrollback and saved transcripts. `REIKA_ANON=1` sets the starting state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `/stats`                                                                                                                                            | Full session summary (duration, turns, tools, files modified, approvals)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `/copy [n\|code]`                                                                                                                                   | Copy the last reply to the clipboard as the markdown the model wrote, without the frame, markers and wrap breaks a terminal selection picks up. `/copy 2` copies the reply before it, `/copy code` the last code block. Uses `pbcopy`, `wl-copy`, `xclip`/`xsel` or PowerShell, and the terminal's own clipboard (OSC 52) over SSH or when none is found.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `/save [--raw]`                                                                                                                                     | Save the full conversation to `~/.config/reika/history` (`.jsonl` + `.txt`). Secrets are redacted; `--raw` keeps them verbatim.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `/bg [id]`                                                                                                                                          | Stop the background tasks the running turn is waiting on (or only the one with that id), without ending the turn: the tasks are killed (their results never arrive), the turn carries on and ends with the model's own reply. Works mid-turn like `/save`, and says so when nothing is running                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `/resume [all\|root]`                                                                                                                               | Resume a saved session of this project — each session auto-saves as it runs. In chat mode the list holds only chats, and in basic mode only basics, each falling back to the `/save` files made in that mode; `all` lists every session, and every list tags a session holding a chat with `chat` and one holding a basic conversation with `basic`. A session that holds only a chat opens in chat mode, and one with no chat opened from chat mode opens in agent mode. `root` lists the `/save` files                                                                                                                                                                                                                                                         |
| `/mcp`                                                                                                                                              | List the MCP servers this session started and every tool they offer, as the `/<server>:<tool>` commands below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `/<server>:<tool> [args]`                                                                                                                           | Call an MCP tool yourself, without a model turn: JSON arguments (`/gh:search {"q":"x"}`), or the bare string when the tool takes exactly one. Output lands as a shell-style block and never enters the conversation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `/skills`                                                                                                                                           | List available skills (loaded from skill dirs at startup)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `/search <query>`                                                                                                                                   | Search the web for the query: the model runs one `search` and answers from the results. Needs a provider (Chrome, found automatically on macOS, or `REIKA_SEARXNG_URL`; `REIKA_CDP_SEARCH=1` elsewhere); without one it says which setting is missing. Refused in shell, minimal and basic mode, and in vibe it runs as one agent turn                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `/exit` / `/quit`                                                                                                                                   | Exit (prints session summary first)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `! <command>`                                                                                                                                       | Run one shell command and stay in the current mode, in any mode but chat and basic. See [Shell](#shell).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `@<path>`                                                                                                                                           | Outside shell mode, inlines a file as context (a PDF as its text), up to 50,000 bytes; the rest is cut, with a note to the model saying how much. A binary file (a zip, a database) is left out, and a line says so. Tab autocomplete from the file index.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## Session transcripts

A saved transcript is titled with the first prompt you typed (`title` on the JSONL meta line,
`# title:` at the top of the `.txt`), so a directory of saves reads as a list of sessions rather than
timestamps. It also records the modes: each turn is labeled with the mode it ran in (`You [plan]:`,
and `mode` on the JSONL record), and the header has the mode at save time plus the whole sequence, as
in `# modes: agent (turns 1-3) → plan (turn 4) → agent (turn 5)`. A vibe turn is recorded as `vibe`,
not as the plan and agent phases it runs internally. So a transcript shows how the work was done, not
just what was said.

Which model produced which turn is recorded the same way (`model` on each JSONL prompt, `modelRuns`
on the header, `# models: qwen3.8-27b (turns 1-6) → kimi-k3 (turns 7-9)` in the `.txt`), so a
session that switched models with `/model` says which turns each one answered — the header's single
`model` is only the one at save time, and both header lines are marked `(at save)`.

`/save` also works while a turn is running. It saves everything up to the last completed round and the
turn carries on, so you can capture a run that looks off and hand the file to another agent without
aborting first. A transcript saved this way is marked (`midTurn` on the JSONL meta line,
`# state: mid-turn` in the `.txt`).

`/bg` works the same way (#1520): it stops the background tasks the running turn is waiting on, and
the turn carries on. `/bg 2` stops only task 2, the number its launch row shows; an id that is not
running stops nothing and lists what is. A turn held for a background task is otherwise bounded only by `bash`'s own
limits — the 30-minute ceiling, and a 5-minute idle timer that re-arms on every chunk, so a watcher
or a dev server with a heartbeat never goes idle. Ctrl-c was the only lever, and it ends the turn
and every task with it. The busy label says `/bg` while the wait lasts, and each stopped task leaves
a receipt in the scrollback (`Background task 1 stopped by you: …`). The model is not given a round
about it: the user stopped waiting, and a round after that would be spent on work they cancelled.

The header also records the session's numbers at save time (turn count, session tokens sent and
received, current context against the window, and how much of the last prompt came from cache), so a
shared transcript carries them without a screenshot of the footer:

```
# turns:    7
# tokens:   1.3M↑ 34k↓ (session total, 900k from cache)
# ctx:      45k/128k (40% of 113k)
# cache:    89% of the last prompt (40k)
```

Anything that wasn't reported is left out rather than written as zero: a provider that reports no cache
hits gets no cache line at all, and a context size recorded before the first reply arrives is marked
`(estimated)`. The same numbers are in the JSONL meta record under `usage`.
