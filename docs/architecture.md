# Architecture and caveats

[← README](../README.md)

## How a turn is put together

**Bootstrap once.** The repo map, file index, project summary, `AGENTS.md` and cwd are built once at
startup and held stable for the session, which is what lets the engine's prompt-prefix cache survive
turn after turn. `/cd` and `/worktree` are the only things that re-run bootstrap.

**Repo map.** One line per source file, naming the definitions it exports, ranked so the files the rest of
the repo depends on most are the first to fit inside `REIKA_REPO_MAP_BUDGET`. It is regex-per-language
rather than a parser, and covers TypeScript/JavaScript (exports), Python, Go, Rust, Java/C#, Kotlin,
Swift, C/C++/Objective-C, Ruby, PHP, Lua, shell, Dart, Scala, Elixir, Zig, OpenSCAD, SQL and
Terraform. A Vue, Svelte or Astro component is read through its `<script>` blocks, Astro's frontmatter
included, and named by its file.

**Payload aging.** A tool result carries a `summary` and a `payload`. With a known context window,
payloads stay in the request until it nears the limit. Then the oldest are shed together in one
event, so requests stay append-only and the engine's prefix cache holds between events. With no known window,
only the newest contiguous block of results sends its payload. [Context
management](context.md) covers the budgets and what survives.

**One system-prompt builder**, parameterized per mode, so no mode's prompt drifts from another's.
**One abort signal per turn** — one combined controller per round, so an auto-abort is
distinguishable — is shared by streaming, approval and subagents. Everything speaks
OpenAI-compatible HTTP, so local engines and hosted APIs take the same path.

## Context and indexing

- **Startup crawls are bounded**, breadth-first: the repo map reads at most 3,000 source files across
  4,000 directories, the file index keeps 10,000 paths, and nested `.gitignore` discovery stops at
  2,000 directories. A tree past those caps, such as a home directory or a large monorepo, still starts
  in about a second, but with a shallow-first map rather than a complete one. Run Reika from the
  project root for full coverage.
- **Nothing re-indexes itself.** The file index, the repo map, `list`, `glob` and `grep` skip
  ignored paths (see [Tools](tools.md#gitignore-is-respected)), but a file changed outside Reika stays
  invisible until `/cd .` re-indexes. (A `/worktree <name>` re-indexes the new checkout the same way.)

## Approvals

Approvals default to `safe`: ordinary edits and commands run on their own, while commands matching a
danger pattern (`rm -rf`, `rm -f`, a force push, `git reset --hard` / `checkout --` / `stash drop`, any
package install or uninstall, `npx`, `curl`/`wget`, `pkill`/`killall`, and similar) and any write
outside the project still prompt. It is yolo mode with a seatbelt, and everything it lets through is
recoverable from git. `/approvals off` (or `REIKA_AUTO_APPROVE=off`) confirms every action. For no
prompts at all, `reika --yolo` (or `REIKA_AUTO_APPROVE=bypass`) runs dangerous commands without asking.

## Subagents

A subagent buys **context, not speed**: its reads arrive in the parent as one report instead of N
payloads, at the cost of the server re-prefilling the parent's context when the subagent returns. On a
hosted endpoint, several subagents from one round also run at the same time, which can buy some speed
too. They can edit files, one subagent per file, but not run tests or builds.
`REIKA_PARALLEL_SUBAGENTS=0` turns that off (see [Configuration](configuration.md)).

Quality depends on the model, and three rules keep a weak one useful:

- It always returns something: its last budgeted round is a forced report.
- The report ends with a note naming any file the task listed that it never read, so the parent can
  hand the remainder to a second subagent rather than reading it.
- A turn dispatches at most 4 subagent rounds, up to 8 subagents per round. An aged report keeps its
  head (the chain of what it did) rather than collapsing to a byte count like an ordinary payload.

## Terminal

Cmd+←/→ depends on terminal configuration; Ctrl+A/E always works. The full key list is in
[Keys](usage.md#keys).

## Images

Ctrl-v pastes an image (see [Platforms](platforms.md#what-differs-by-platform) for what reads the clipboard) and `@shot.png` / dropped paths / web
uploads attach images through local text recognition, so they work with any model, text-only
included. On macOS and Windows that uses `@napi-rs/system-ocr`; on Linux it uses the local
`tesseract` CLI when installed (streaming image bytes over stdin/stdout with no temp files), and
reports OCR unavailable with install guidance when `tesseract` is absent. It extracts _text_, so a
screenshot of a stack trace or an error dialog works well and a UI mockup does not.

A PDF in your project works too: `read` returns its text, and `@report.pdf` attaches it. The text
comes from `pdftotext` when it is installed, or PDFKit on macOS. Charts and figures are not in it.

With `REIKA_VISION_MODEL` set on macOS, `read` also describes them. It finds the pages in the lines it
returned that have a chart, diagram or picture, sends each of those pages to the vision model as an
image, and puts the descriptions after the text, labelled by page. One read describes up to 3 new
pages and names the rest, with the `offset` that gets them. A page is described once per session, and a
turn describes at most `REIKA_PDF_VISION_PAGES` (30). On a local model a page can take a minute or more.
`@report.pdf` does the same for the first 3 such pages it attaches, and so does a PDF from a web link:
`fetch_url`, and a link you pasted. There the descriptions come after the text the result shows, and
only pages within that text count; pages left out name the saved PDF and the `offset` of a `read`
on it. A repeat fetch of the same URL is served from the saved text and describes the pages it did
not before. A hosted vision model sees a fetched PDF's pages only when you chose the link — your
prompt asked to read it, or you confirmed the fetch in the dialog — and a `read` of the saved PDF
follows the same rule; a link the model fetched itself, or one only fetched because of headless
`REIKA_PASTE_FETCH=apply`, goes only to a vision model on your machine or network. In a scan, only
pages with a figure caption are described.

The same recognizer reads a scanned PDF, whether `fetch_url` downloaded it or it is on your disk
(macOS only, since the pages are rendered with PDFKit). It takes 20 pages at a time, and `read`
recognizes the next ones as the model reads on; `@` attaches the first 20. The text always comes from
your machine, never from the vision model.

It also reads an image file the model opens with `read`, when no vision model is set. The result is
labelled as recognized text, and an image with no text in it is still refused.

Two ways to do better than OCR:

- **`REIKA_VISION_MODEL`** routes the image through a vision model, which transcribes the text first
  and then describes what is shown. The description is attached the same way, so the main model still
  never sees pixels and a UI mockup becomes usable. `REIKA_VISION_BASE_URL` and `REIKA_VISION_API_KEY`
  fall back to the main server. System OCR still reads the same image alongside it, and any text it
  finds is attached under the description as a second reading, since a vision model can slip a
  character copying a hash or a path (`REIKA_VISION_OCR=0` sends the description alone). The same
  reader backs `read` on an image file, so a screenshot the model finds mid-turn is described too,
  not only one you attach.
- **`REIKA_VISION=native`** skips the reading step entirely for a model that can see: the pasted bytes
  are sent as an OpenAI multimodal image part, for the turn they were pasted in. It is per-profile too
  (`REIKA_<NAME>_VISION`), so a text-only default can stay on `describe` while `/model <vl>` switches
  one session over and back.

Two things to know about native: the image is sent once, and history keeps a short "not transcribed"
note where the description would go, so the model can ask you to re-paste but cannot look again later.
`@file.png` mentions still go through the reader, since only the clipboard path carries bytes. And
image tokens are invisible to the context budget, so each image is charged a fixed allowance when the
prompt is sized.

## Tool calling

Tool calling is most reliable when the model is served with its **native function-calling chat
template**. Without one, models emit tool calls as text. Reika parses the common dialects as a
best-effort fallback (`<tool_call>{json}</tool_call>`, Hermes `<function=…>`, pythonic `fn(k=v)`, and
calls leaked into the reasoning channel), but these are there to catch the malformed, looping and
leaked calls the native path avoids in the first place. If a local model misbehaves on tool use, first check that your server
(llama.cpp, Ollama, vLLM, MLX) loads a tools-enabled template for it.
