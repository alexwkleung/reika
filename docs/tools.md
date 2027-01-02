# Tools

[← README](../README.md)

The agent has these tools. Optional ones register only when their config is present:

| Tool                    | What                                                                                                                                                     | Approval?                                                | Optional?                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------- |
| `read`                  | Read lines from a file (line-ranged, default 300 lines); a PDF reads as its text, an image as its OCR text (or a description, with `REIKA_VISION_MODEL`) | no                                                       | —                                                                     |
| `list`                  | List files in a directory (depth-limited)                                                                                                                | no                                                       | —                                                                     |
| `grep`                  | Regex over file contents (cap 100 matches); uses `rg` when installed, built-in JS otherwise                                                              | no                                                       | —                                                                     |
| `glob`                  | Find files by path pattern (e.g. `**/*.ts`); no content reading (cap 200 paths)                                                                          | no                                                       | —                                                                     |
| `edit`                  | Strict find-and-replace of one exact match; fails if none or several                                                                                     | yes                                                      | —                                                                     |
| `write`                 | Create a new file; refuses to overwrite                                                                                                                  | yes                                                      | —                                                                     |
| `bash`                  | Run a shell command (streamed output, danger-pattern warnings)                                                                                           | yes                                                      | —                                                                     |
| `background_task`       | Run a shell command in the background; its output arrives when it finishes                                                                               | yes (same gate as `bash`)                                | agent and grind mode (`REIKA_BACKGROUND_TASK=0` drops it)             |
| `stop_background_task`  | Stop a running background task by its id (from the running-tasks ledger): killed, not failed, so its result never arrives                                | no (it only kills a task the model was allowed to start) | agent and grind mode, only beside `background_task`                   |
| `subagent`              | Spawn an isolated subagent for focused exploration (a parallel variant on a hosted subagent endpoint)                                                    | no (its own tools may)                                   | —                                                                     |
| `search`                | Web search (returns title + URL + snippet, up to 8)                                                                                                      | no                                                       | Chrome on macOS (auto), or `REIKA_CDP_SEARCH=1` / `REIKA_SEARXNG_URL` |
| `fetch_url`             | Fetch a URL: a page's main content as markdown, a raw text file as is, a PDF's text                                                                      | only a new URL carrying data                             | always registered while online                                        |
| `mcp__<server>__<tool>` | A tool offered by a configured MCP server (one row per tool; see below)                                                                                  | yes                                                      | `REIKA_MCP_SERVERS`                                                   |
| `ask_user`              | Ask you a multiple-choice question mid-turn and wait for the answer                                                                                      | no (it _is_ the prompt)                                  | `REIKA_ASK=0` removes it                                              |

`grep` prefers `ripgrep` (`rg`) when it is on `PATH`: same arguments, line format, match caps and
spill file as the built-in JavaScript search, which still runs patterns with no exact `rg` equivalent
(lookaround, backreferences), searches that meet an unreadable path, and include filters that do not
map cleanly. `REIKA_GREP_ENGINE=js` or `rg` forces one engine (see
[configuration](configuration.md)).

`edit` has an experimental positional form, off by default (`REIKA_EDIT_POSITION=1`, see
[configuration](configuration.md)): instead of `old_string` it takes `insert_after` or
`insert_before` (text from the one line to insert beside) or `start_line`/`end_line` written
`N:hash` from `read`'s gutter, which then carries a short hash per line. A range whose hashes no
longer match is refused with the current lines shown, and a range replace returns the lines it
removed.

`read` on a `.png`, `.jpg`, `.gif` or `.webp` returns what is in the image rather than its bytes. With
`REIKA_VISION_MODEL` set, that is the vision model's description, with any text system OCR finds added under it.
Without one, it is the text system OCR finds, run on your machine and labelled as recognized text; an
image with no text in it, or one OCR can't read, is refused with the reason. A PDF returns its text
layer, from `pdftotext` when it is installed or PDFKit on macOS; a scanned PDF goes through system OCR
on macOS, 20 pages at a time. Charts and figures are not in that text; with `REIKA_VISION_MODEL` set on
macOS, `read` adds the vision model's description of the ones on the pages it returned (see
[Images](architecture.md#images)). `fetch_url` and a pasted link to a PDF do the same for up to 3
of the pages the result shows, and a later `read` of the saved PDF continues from there. See
[Platforms](platforms.md#what-differs-by-platform) for what each needs off macOS.

## Approvals

An approval prompt shows a unified diff (or, for `bash`, the command), with **Approve / Decline /
Always (this session) / Decline, and say what to do instead** selectable by `↑↓` + `Enter` or by the
direct `y`/`n` shortcuts. The last row turns the input box into a field for your reason: `Enter`
sends it, an empty one sends nothing, and `ctrl-c` goes back to the options. The model gets the reason
as a message from you right after the decline, so it has your next instruction rather than a bare
"declined", and it can be a question ("why that file?") as well as a different command. If the
model should stop rather than try something else, say so: "tell me the script" reads to a small model
as run-then-tell, where "don't run anything, just tell me the script" does not.

Two tools ask about more than the obvious:

- **`fetch_url`** asks before one kind of fetch: a URL that carries data (any query string, or a key- or
  hash-shaped path segment or host name) and that appears in nothing you or a tool gave the model. That
  is the shape of a model, steered by text on a page it read, sending something out in the URL. Links
  from your prompt, search results, fetched pages and files go through without asking, and so do plain
  URLs like docs pages. The prompt still appears under `REIKA_AUTO_APPROVE=safe`; under `bypass` the
  fetch is refused, and in an unattended session it is declined.
- **`bash`** applies the same idea to `git` and `gh`. A `git clone`, `fetch`, `pull`, `push`,
  `ls-remote`, `remote`, `submodule` or `archive` (or `gh api`, `gh repo clone`) pointed at a host that no link from you or a tool mentioned
  asks first, and so does adding data to a known host's URL. In plan mode that command is refused
  instead.

**`ask_user`** renders the same way: `↑↓` + `Enter` picks an option, and `Tab` picks one _and_ adds a
note in your own words. The last row is always there for typing your own answer when none of the
options fits. The model gets up to five questions per turn, and none after you dismiss one. Once you
pick an option it cannot ask that question again. An answer you typed yourself may leave the question
open ("can you search for it?"), so there it may ask about what is left. Each answer is pinned into
context afterwards so it isn't forgotten later in the same turn. Small models can and do frame a
question around a misreading, so the options are not a summary of the request; that last row is the
way out. `Ctrl-C` backs out of the answer field and puts the list back, so an answer started by
mistake costs a keystroke rather than the question; from the list itself it drops the question.

## The web tools

A search lists the addresses it returned under its row, one per line, the same list the model
chooses from. A long address keeps its host and is cut short with `…`; in `reika web` the full
address and title are in the tooltip.

Both have a model-free counterpart on the command line: `reika search "<query>"` and
`reika fetch <url>` run the same provider choice and host policy for a script or another agent, and
are the quickest way to see whether search works or to clear a bot check without a turn (see
[usage](usage.md#web-search-and-pages-without-the-model)).

Offline, neither web tool registers: if no interface has a routable address at startup, `search` and
`fetch_url` are left out for the session (a scrollback line says so; restart once you are back online).
If the network drops mid-session, the first `fetch_url` that finds no route pauses both tools for the
rest of that turn rather than letting the model retry against nothing.

They are registered in **plan** and **grind** mode as well as agent and chat, under the same
conditions. Basic mode has no tools at all, so it never gets them. A plan or a change sometimes turns on something the repo cannot settle (a library's docs,
an API's shape, an issue the request links to), and fetching or searching is only a read, so plan
mode's "cannot change anything" guarantee still holds. In grind the alternative is `curl`, which asks on every call
under `safe` and has no network under `bypass` or unattended. Minimal mode stays bash-only. Each mode's
prompt mentions them only when they are actually available. Plan (and vibe) mode also gets its
read-only `bash` unless `REIKA_PLAN_BASH=0`; see [Read-only bash](usage.md#read-only-bash).

## MCP servers

With `REIKA_MCP_SERVERS` set, Reika starts each configured MCP server as a child process and speaks MCP's
stdio transport to it (JSON-RPC 2.0, newline-framed). Both protocol eras work. Reika probes with
`server/discover` and speaks `2026-07-28` to a server that answers it; for one that does not, it falls
back to the `initialize` handshake (`2025-11-25`, accepting any revision back to `2024-11-05`). `/mcp`
shows which one each server ended up on. After that it uses `tools/list` and `tools/call`.

A server inherits only `HOME`, `PATH`, `SHELL`, `TERM`, `USER`, `LOGNAME`, `TMPDIR` and the locale from
Reika's environment (on native Windows, a fixed set of Windows variables instead), never its API
keys, so anything else it needs goes in its entry's `env`.

Every tool a server offers is added to the **agent** tool list as `mcp__<server>__<tool>` and advertised
with the server's own description and JSON Schema, so the model calls it like any other tool. What comes
back is text: image, audio and binary-resource blocks are replaced by a one-line marker, since this
pipeline has no reader for them.

The same tools are exposed as slash commands, `/<server>:<tool>`, so you can call one yourself without
spending a turn: `/gh:search {"q":"reika"}` for a multi-argument tool, or
`/filesystem:read_file src/index.ts` when the tool takes exactly one argument. The output is printed as a
shell-style block and never enters the conversation. `/mcp` lists the servers, their tools and those
command spellings.

Two things are deliberate:

- **Agent mode only.** Reika can't see inside an MCP tool, so it can't prove the tool doesn't write
  files. Plan mode (which must not change the repo), chat (which can only read), basic (which has no tools)
  and minimal and grind (a fixed set of tools) therefore never get one.
- **Stdio only.** Remote HTTP/SSE servers are a different trust and auth question and are not supported.

**Approval.** An MCP call the **model** makes goes through the same approval gate as everything else,
with no danger warnings attached, since Reika cannot classify a tool it has never seen. That means `safe` (the
default) runs it, `off` prompts, and `bypass` runs it with nobody to ask. An unattended session records
the decline like any other. An MCP server runs outside the sandbox and outside Reika's egress checks, so
for a server whose tools post, push or send data out, add `"approve": "always"` to its entry: every call
from it then prompts even under `safe`, is refused under `bypass`, and is declined when unattended.

```json
{
  "mcpServers": { "slack": { "command": "npx", "args": ["-y", "slack-mcp"], "approve": "always" } }
}
```

The `/<server>:<tool>` command you type yourself is the exception. Like shell mode, it never asks for
approval: nothing prompts you for a command you just wrote.

**Failure.** A server that fails to start, or answers with an error, is reported at startup and skipped;
a call that fails costs one round, not the turn. A server that exits mid-session is started again on
its next call. The call it died during fails and is not retried, since it may already have acted.
After three restarts Reika gives up on it. Its tools stay in the model's tool list, because that list
is fixed at session start, so `/mcp` says the server is gone and later calls fail with its exit status
instead of failing silently. If a restarted server comes back with a different tool list, that is
reported the same way a `list_changed` announcement is, and the session keeps the list it started
with.

**Size and shutdown.** A result over 64K characters reaches the model cut to that size, the same cap
`bash` and `fetch_url` use, with the rest saved to a spill file it can page with `read`. When Reika
exits, each server's stdin is closed and it gets two seconds to exit on its own before it is signaled.

## `.gitignore` is respected

The file index, the repo map, `list`, `glob` and `grep` all skip paths matched by your project's
`.gitignore` (plus `.git/info/exclude`, which worktrees share, and any nested `.gitignore` files, scoped to their own directory
as git does). Hardcoded skip dirs (`node_modules`, `dist`, `build`, `target`, `coverage`, `out`) and
every dot-directory apply on top, so even projects without a `.gitignore` get sensible exclusions. A `glob` pattern that names
one of those directories (`.github/**/*.yml`, `dist/**`) looks inside it, the same as setting `path`
to it, and a `grep` or `glob` that finds nothing lists the skipped directories it did not enter.

A git worktree of the project kept inside it (`worktrees/feat/`) is skipped too, since it holds a
second copy of every file. Set `path` to it to search it. One added while Reika is running is
skipped from the next start or `/cd`. Submodules are searched as usual.
