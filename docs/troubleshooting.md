# Troubleshooting

[← README](../README.md)

Common problems, by what you see on screen. If yours isn't here, [turn on the debug
log](#getting-a-log) and [open an issue](https://github.com/alexwkleung/reika/issues).

## Starting up

### No model is set

`REIKA_MODEL is required` means Reika doesn't know which model to ask for; there is no default. Set
`REIKA_MODEL` in your shell or in `~/.config/reika/.env`. See [Point Reika at it](getting-started.md#point-reika-at-it).

### `Nothing is listening at …` or `Could not reach the model server at …`

The message names the address Reika tried and the reason it failed.

- **Nothing is listening.** Check that the server is running and that the port matches.
  `REIKA_BASE_URL` defaults to `http://localhost:9931/v1`, llama-server's port since llama.cpp v0.7.0.
  Older versions and the Docker image use 8080.
- **The host name does not resolve.** Check the spelling in `REIKA_BASE_URL`, which should end in the
  part before `/chat/completions`, usually `/v1`.

To test a local server without Reika, run `curl <your base URL>/models`.

### `Ignored … from ./.env`

A project's `.env` belongs to whatever repo you opened, so Reika doesn't take endpoints, keys,
approvals, sandbox, MCP, search or other settings that widen what Reika may do from it. Move the named
keys to your shell or `~/.config/reika/.env`. [Configuration](configuration.md#configuration) has the
full list.

### `No context window known for …`

Neither the server nor the models.dev catalog reported a window. Without one, Reika can't compact the
conversation, and a long session can run past the model's real limit. Set `REIKA_CONTEXT_WINDOW` to the
size the server was started with. This is the usual case on
[Ollama](platforms.md#running-on-a-weak-machine), where the number to use is `num_ctx`.

### `Context budget is very small`

Little room is left for the conversation after the system prompt and the room held back for the reply.
Start the server with a larger window, lower `REIKA_MIN_GEN_TOKENS` if you set it, or use
[minimal mode](usage.md#minimal), which leaves the repo map and project context out.

## The model

### Nothing happens for a long time

A local server sends nothing while it reads the prompt, and on a slow machine that can take minutes. By
default Reika waits as long as it takes. On llama.cpp the busy line shows how far along it is. Esc (from
an empty input box) or ctrl-c stops the turn. If every round is slow, not only the first, see [what a
context trim costs](context.md#what-happens-as-the-window-fills).

A hosted provider that answers with a rate limit is waited out, with a countdown on the busy line.

A hosted provider can also stop sending part-way through a reply, then send the rest at once. After a
second of quiet the busy line starts counting how long it has waited with `Waiting 1s for the API`
(`Waiting 3s…` as it carries on) until more arrives. Once 15 seconds pass with nothing arriving, not
even a keep-alive, it changes to `Connection may be lost — no data for 15s`, counting up
(`…no data for 45s`), or `Offline — no data for 15s` when the machine has no network interface up.
Reika cannot tell a slow API from a dead connection, so it only relabels the wait and never stops on
silence alone.

If the connection drops part-way through a reply, Reika asks for that reply again once and says so. If
the second try fails too, the turn ends with the reason. Finished steps and file edits are kept, so
once you are back online you can send `continue`.

A server or proxy that closes the stream cleanly part-way through a reply is the same case with no
error to show for it: the reply stops after its last chunk, with no `finish_reason` and no
`data: [DONE]`. Reika treats that as the connection dropping and asks once, once that server has
ended a reply properly (with either of those) at least once this session. A server that sends neither
on healthy replies is not asked again — asking would cost two replies for every one — and says
`Reply ended with no finish signal — it may be cut off.` instead, once per server and model. If the
second try stops short too, Reika keeps its text with that same line, unless it was part-way through
a tool call, which ends the turn.

### Tool calls appear as text, or the model says it will act and doesn't

The server is probably not using the model's own tool-calling template. On llama.cpp, start it with
`--jinja`. Reika reads the common text formats as a fallback, but the native template is far more
reliable. See [Tool calling](architecture.md#tool-calling).

### `read paused — make the edit with what you have, or call ask_user and say what is missing`

The model kept reading the same thing without making progress, so Reika paused reading for a few rounds.
With `ask_user` turned off (`REIKA_ASK=0`) the line ends "or say what is missing" instead.
You don't need to do anything: it lifts by itself, or as soon as an edit to an existing file lands. If
it keeps happening, the task is probably too big for the window. [Limitations](limitations.md#a-small-model-on-a-big-task)
lists what helps, starting with plan mode and smaller tasks.

### `I couldn't converge` or `I kept repeating the same step`

Reika stopped the turn because the model was going in circles. Edits already made are saved. Narrow the
request, name the files involved, or try again: a small model can fail a prompt once and finish it on
the next run.

### `Response cut off at the token limit`

The reply ran out of room, and Reika continues or retries it by itself. If you see it often, check
whether `REIKA_MAX_TOKENS` is set too low. On a small window with a thinking model, a higher
`REIKA_MIN_GEN_TOKENS` (6144, say) holds back more room from the first round.

### The model forgot something it read earlier

`Context trimmed` in the scrollback means older tool output was dropped to make room. The model is told
which results are gone and can run them again. [Context management](context.md) explains what is kept.

## Commands and the sandbox

On macOS, the model's shell commands run in a sandbox unless they were flagged as risky and you approved
them. On Linux and Windows (WSL) there is no sandbox, so none of this section applies except the last
entry.

### A command fails with a DNS, connection or login error

Most sandboxed commands have no network, and tools report that as a bad host name or a missing login.
Reika tells the model when it sees this. If the command really needs the network, run it yourself with
`! <command>`, which isn't sandboxed. Localhost and `git`, `gh`, `glab` and `hf` commands that only read
keep the network.

The same applies in a checkout with no `node_modules`, such as a new worktree: pnpm installs what is
missing before `pnpm run` or `pnpm exec`, and that install has no network. Let the model run
`pnpm install --frozen-lockfile` as its own command, which asks you first, or run it yourself.

### `Operation not permitted`, or `The sandbox refused a write`

The command wrote outside the project, temp and cache directories. If the project needs that path, add
it to [`REIKA_SANDBOX_WRITE_PATHS`](configuration.md#approvals-sandbox-and-command-bounds).

Some things stay refused even then:

- **Git metadata.** `git init`, `git clone` and anything that changes a repo's config or hooks. Run
  those yourself.
- **`ps` and `top`**, which macOS doesn't allow inside a sandbox.

`REIKA_SANDBOX=0` turns the sandbox off for the session.

### `Bash timeout: … (no output for 300s, killed)`

A command that prints nothing for five minutes is treated as hung, as a dev server or a prompt waiting
for input would be. If yours is only quiet, raise `REIKA_BASH_IDLE_MS`. The limit on total time is
`REIKA_BASH_TIMEOUT_MS`, 30 minutes by default.

## Web, images and PDFs

### The model has no `search` tool

Search needs a provider. On macOS that is Chrome, found automatically; elsewhere set
`REIKA_CDP_SEARCH=1` or `REIKA_SEARXNG_URL`. `/search <query>` says which setting is missing. If Reika
started with no network, both web tools are off until you restart it.

### SearXNG answers `403`, or every engine was unavailable

Both are fixed in the instance's `settings.yml`, not in Reika: a `403` usually means `json` is missing
from `search.formats`, and blocked engines need a proxy under `outgoing.proxies`.
[Setting up SearXNG](configuration.md#setting-up-searxng) has both.

### A browser window opens and asks for a bot check

The search engine wants to know a person is there. Complete the check in that window, and the search
usually carries on by itself.

### An image or PDF can't be read

What works depends on the platform. On Linux, install `tesseract` for images and `pdftotext`
(`poppler-utils`) for PDFs. [Platforms](platforms.md#what-differs-by-platform) has the table.

### `reika web` says the link is no good

Each link works once, within ten minutes, for one tab. Press Enter in the terminal for a new one.

## The terminal

### Flicker, odd symbols or wrong colors

[Terminals](platforms.md#terminals) covers each: `REIKA_SYNC_OUTPUT=0` if a terminal handles
synchronized drawing badly, `REIKA_BASIC_GLYPHS=1` for a font without the symbols, and `FORCE_COLOR=1`
when colors come out wrong over ssh.

## Getting a log

Start Reika with `REIKA_DEBUG=1 reika` and reproduce the problem. The log is at
`~/.config/reika/logs/latest.log`, and
[`reika debug`](usage.md#watching-a-session) reads it to you in plain words. `/save` writes the conversation to `~/.config/reika/history/`, with
secrets it recognizes redacted (`/save --raw` keeps them).

If a command ran and you don't remember approving it, look for the `approval` lines in the log. Each
says whether the action was flagged (`warnings=`), and how it was settled: `via=enter` or `via=y` is a
key pressed at the prompt, with how long the prompt was open, and `via=auto` means it ran without
asking. `REIKA_AUTO_APPROVE=bypass` has no prompt, so it writes no such lines.

In an issue, include `reika --version`, the model and its quant, the server or provider, and the
context window. Read both files before attaching them: they quote your prompts, file paths and
commands, and the debug log is not redacted.
