---
name: verify
description: Build/launch/drive recipe for verifying reika changes end-to-end against a mock OpenAI-compatible SSE server — the Ink TUI over a pty, and the `reika web` page in headless Chrome.
---

# Verifying reika end-to-end

The TUI and the web page are driven differently; the web page is at the end
([Driving the web page](#driving-the-web-page)). A change under `src/web/client/` never
reaches the TUI, so drive the page for it instead.

reika is an Ink TUI — it needs a real pty. `script(1)` fails with "Raw mode is not
supported"; use `expect`. No build step needed for verification: run straight from source
with tsx.

## Launch

```sh
# From ANY cwd (point cwd at a small temp project so bootstrap is instant).
# --tsconfig is REQUIRED when cwd is outside the repo: tsx resolves tsconfig from cwd,
# and without it JSX compiles classic → "ReferenceError: React is not defined".
# Run the shim itself, not through `node`: pnpm's .bin/tsx is a shell script, and
# `node .bin/tsx` dies with "SyntaxError: Invalid or unexpected token".
/path/to/reika/node_modules/.bin/tsx \
  --tsconfig /path/to/reika/tsconfig.json /path/to/reika/src/cli.tsx
```

Env for a hermetic run: `REIKA_MODEL=test REIKA_BASE_URL=http://127.0.0.1:<port>/v1
REIKA_DEBUG=1 REIKA_DEBUG_FILE=<scratch>/debug.log` (+ whatever flag is under test).
Debug output MUST go to the file, never stderr (corrupts the Ink frame). Note shell env
overrides `.env`; a global `~/.config/reika/.env` may still supply e.g. REIKA_CONTEXT_WINDOW.

## Mock server

A ~60-line node http server on `/v1/chat/completions` returning SSE
(`data: {choices:[{delta:...}]}`, a usage frame with `prompt_tokens_details.cached_tokens`,
then `data: [DONE]`) is enough for full turns. Log one JSON line per request
(max_tokens, roles, last content) — that log is the primary evidence. Gotchas:

- Detect client aborts with `res.on('close')` + `!res.writableEnded`; `req.on('close')`
  fires on request-body completion in modern Node, not on disconnect.
- Delay the stream ~400ms so in-flight cancellation paths are observable.
- **Dispatch on the request body, never on a request counter.** `REIKA_WARM` sends a real
  prefix-warming request on the FIRST KEYSTROKE (`agent/warm.ts`, `maxTokens: 1`), so an
  Nth-request mock hands the warm probe the response meant for turn 1. Symptom: the
  assistant's final text renders but the tool call never does, and the log shows two
  same-size requests. Key off the body instead — `max_tokens <= 4` is the warm probe, a
  `tool` role in `messages` is the post-tool follow-up:

  ```js
  const warm = (req.max_tokens ?? 999) <= 4;
  const kind = warm ? 'warm' : req.messages.some(m => m.role === 'tool') ? 'final' : 'toolcall';
  ```

  Answer the warm probe with a bare `finish_reason: 'stop'`. This also makes the mock
  robust to retries the client makes on its own (e.g. the logprobs-unsupported retry in
  `provider/client.ts`, which re-sends the same request without the logprobs fields).

## Driving with expect

- Size the pty before `spawn`: `set stty_init "rows 40 cols 100"`. Unsized, the app sees
  `rows=0 cols=0`, and Ink takes every frame as viewport-tall and full-repaints it
  (`clearTerminal`) — which reads as a rendering bug that no real terminal has. A `stty`
  after `spawn` sizes expect's own tty, not the app's.
- `set send_slow {1 .12}` and `send -s` — coalesced chunks read as paste and eat the `\r`.
- Wait for the footer text `"attach files"` before the first keystroke (bootstrap gate),
  then drain a few seconds more.
- expect only reads pty output during `expect` commands. Between every send, wait with a
  timed never-match drain: `expect -timeout 2 -re "ZZZ_NEVER_MATCH_ZZZ" {} timeout {}` —
  it reads continuously for the full window. `expect -timeout 1 -re {.+}` returns
  instantly on buffered frames (no wall time passes), and bare `sleep` reads nothing;
  either way pty backpressure blocks the app and the next send coalesces into a paste
  chunk whose `\r` becomes an inserted newline instead of a submit.
- Ctrl+C with a non-empty input clears the input; twice while empty arms+confirms exit.
- Shell snippets mid-drive (a `ps` snapshot, a file check) go in a script run with
  `system sh <file>`: Tcl evaluates `[...]` inline, so a `[0-9]` in a quoted `system`
  string runs as a command, errors, and the drive exits 1 with nothing written.
- Pane evidence: `log_file`, then strip ANSI with
  `perl -pe 's/\e\[[0-9;?]*[a-zA-Z]//g; s/\r/\n/g'`.
- Match phrases must be unique to the target output — the status bar ("shift+tab") and
  suggestion descriptions sit in every frame; `Commands:` is a good /help marker.
- When input lands wrong, don't theorize: temporarily `debugLog` `(input, key.return,
value)` at the top of Input's `useInput` to see how each chunk was parsed.

- Confirm the keystrokes landed before submitting: `expect -timeout 10 "<the text you
typed>"` after the `send -s`, then send `"\r"` on its own. A submit that silently did
  not happen looks exactly like a model that did not answer.

## Flows worth driving

Type-a-prompt → submit → assistant reply renders and status returns idle; slash command;
Ctrl+C mid-turn abort. Status bar shows ctx/cache gauges — cache % is fed by
`cached_tokens` from the mock.

**A tool call end to end** (what proves a tool's own rendering, e.g. the `bash` command
chip): run with `REIKA_AUTO_APPROVE=bypass` so no approval modal blocks the turn, have the
mock answer the `toolcall` case with a `tool_calls` delta plus `finish_reason: 'tool_calls'`,
and pick a command whose output is self-evident in the frame (`seq 1 20000` — the last line
is the assertion). Expect the mock log to show three requests: `warm`, `toolcall`, `final`.

## Real Chrome for search and CDP checks

Real Chrome is available for these too: launch it with
`--headless=new --no-sandbox --user-data-dir=<temp dir>` (its own sandbox cannot start inside
reika's), and try it before reporting that there is no browser.

## Driving the web page

`src/web/client/`'s render tests run in jsdom, which has no layout: they check what is drawn,
never where it lands (a status chip that reads off-centre passed every test). Drive the real
page in headless Chrome for anything visual or end-to-end. Two files beside this one do it:
`mock-server.mjs` (the mock above as a script: one `bash` call, then a reply ending
`DRIVE_OK`) and `drive-web.mjs` (CDP over Node's global `WebSocket`, no dependency).

```sh
R=/path/to/reika; V=$R/.agents/skills/verify; S=<scratch>
pnpm --dir $R run build:web            # the server serves dist/web/; from source it needs this
node $V/mock-server.mjs 8799 $S/req.jsonl &
cd <small temp project> && REIKA_MODEL=test REIKA_BASE_URL=http://127.0.0.1:8799/v1 \
  REIKA_API_KEY=x REIKA_CONTEXT_WINDOW=32000 REIKA_AUTO_APPROVE=off REIKA_AUTOSAVE=0 \
  REIKA_DEBUG=1 REIKA_DEBUG_FILE=$S/debug.log \
  $R/node_modules/.bin/tsx --tsconfig $R/tsconfig.json $R/src/cli.tsx web </dev/null > $S/web.out 2>&1 &
LINK=$(grep -o 'http://127[^ ]*#code=[^ ]*' $S/web.out)   # poll until it appears
node $V/drive-web.mjs "$LINK" $S/shots ["prompt"]          # exits 1 with the page's text
```

It signs in, sends the prompt, clicks Approve on an approval if one opens, waits for `DRIVE_OK`
and screenshots `1-signed-in`, `2-approval` (only under `off`), `3-reply-desktop` and
`4-reply-phone` (390px, with a `WARN` line on horizontal scroll). Read the screenshots; the
script only proves the flow ran. Extend it with `evaluate`/`waitFor` for the flow under test.

- **The link works once, for 10 minutes.** Enter prints a new one only when stdin is a TTY
  (`cli.tsx`), so backgrounded, restart `reika web` for a fresh link. A spent link still draws
  the page and the input box, with a banner; the driver waits for `.status-strip`, which
  appears only once a session arrived, and fails on the banner.
- **Set `REIKA_CONTEXT_WINDOW`**, or the status strip has no meter. `REIKA_AUTO_APPROVE`
  picks the strip's tag (`safe` → `auto approve`) and whether the approval dialog opens
  (`off`).
- **The page is dark-only** (`color-scheme: dark`); emulating a light scheme changes nothing.
- **`max_tokens: 1` requests are not only the warm probe**: on a fresh endpoint the note-slot
  probe (`provider/noteslot.ts`) sends four, carrying `tool` messages, before the first turn.
  `mock-server.mjs` checks `max_tokens` first, so they read as `warm`. The verdict is cached
  for a week, so later runs skip them.
- A CSS-only question can skip the server: copy the rules into a static `.html` and
  `chrome --headless --screenshot=out.png --window-size=… file://…`. Use `zoom` on `body` to
  see a pixel-level offset; `getBoundingClientRect` shows boxes, not where glyphs sit.
- ctrl-c (SIGINT) to `reika web` shuts it down cleanly; kill the mock separately.
- Don't re-test the server's Host/Origin/token rules here; `server.test.ts` covers them.
