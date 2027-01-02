# Web front end

[← README](../README.md)

`reika web` serves the same agent to a browser tab on this machine. It runs the same session as the
terminal UI, with the same modes, tools, approvals, context handling and auto-save, just drawn in a
browser. It is **experimental**.

![Reika's web front end in its own window: the history pane, a diff from an edit, and the input box](web.png)

## Start it

```sh
cd your-project && reika web
```

Reika prints a link. Open it in a browser on the same machine. The link works once, within ten
minutes, and signs in that one tab. Press Enter in the terminal for a fresh link, for a second tab
or after the first one expires. ctrl-c stops the server, saving the conversation first.

```sh
reika web --window
```

This opens the page in an app window instead, with no tabs or address bar (and on macOS, its own Dock
icon). It uses whichever of Chrome, Edge, Brave or Chromium it finds first; `REIKA_CHROME_PATH`
points it at another. Without any of those it opens a tab in your default browser and says so.

- **Closing the window stops Reika**, the same way ctrl-c does. A reload does not, and if you also
  opened a tab from the terminal's Enter link, Reika keeps running until that tab closes too.
- **The window has its own browser profile**, under `~/.config/reika/window/`, so it never touches
  your everyday browser's tabs or sign-ins.
- **If the window shows an error** or never signs in, the terminal prints a fresh link after about
  20 seconds.

`--port <n>` picks the port. By default it takes a free one. The
[launch flags](usage.md#launch-flags) work here too: `reika web --mode plan`,
and `reika web -c` opens on the project's latest session.

## The page

- **The transcript** draws the turn as the terminal does: tool calls and their results, diffs,
  command output, Thinking blocks (the end of the thought in view, the rest behind the `· N lines`
  toggle), the plan checklist, and the busy line with its spinner and the turn's elapsed time. The
  pages a turn fetched are listed under its answer as links.
- **The input box** works like the terminal's: `/` for commands and `@` for files, both with
  completion, and ↑ and ↓ for the lines you sent. Shift+Enter, or a line ending in `\`, starts a new
  line instead of sending. A large paste is parked behind a marker, as in the terminal. While a turn
  runs, Enter queues the line, and Esc in an empty box stops the turn. A line starting with `!`, as in
  `! git status`, runs that one [shell command](usage.md#shell) and stays in the current mode, in any
  mode but chat and basic.
- **Images** go in by pasting (⌘V or Ctrl+V) or dropping a PNG, JPEG, WebP or GIF of up to 32 MB
  on the box, up to 8 per message. Each one lands as an `[Image N]` marker in the text with a chip
  under it, and is read straight away, the same way the terminal reads a pasted image: described by
  your vision model or system OCR, or sent as-is to a model that can see (see
  [Images](configuration.md#images)). The chip shows how many characters came out, or why the
  image could not be read. Click its thumbnail to see the image full size, or × to remove it.
  Enter waits until every image is read. Once sent, a line under your prompt says what was read from
  each image.
  An image can also go into your answer to a question, the note on a picked option, or the reason
  you give when declining an approval, the same way.
- **Two pills in the input box** switch the mode and the model. They are disabled while a prompt runs or
  waits, since switching then would change what the waiting line was typed for. The project
  folder's name sits beside Send, with its full path on hover; on a narrow screen it gives way to
  the pills.
- **Typing goes to the input box** even when you last clicked in the conversation, and Esc there
  stops the turn when the box is empty. An unsent message survives a reload of the tab, without its
  images. The browser keeps it in the tab's session storage, which goes when the tab closes.
- **The status line** follows the terminal's order: the mode and approvals, then the model and its
  decode speed, then how full the context is and the cache share, then the token counts and the
  branch's PR. While a background task runs, a `1 background task` chip sits there too.
- **Approvals and questions** open as a card above the input. A number key moves to that option and
  Enter answers, so a stray key never answers for you. One that opens while you are typing waits for
  a one-second pause before it takes your keys. On an approval, `y` and `n` move to Approve and
  Decline, as they do on a yes/no question asked before sending. The arrow keys and the pointer also
  step through the options. An approval can take a reason to send with Decline. A question can take
  your own answer instead of an option, or a note to send with the option you pick. Esc cancels a
  model or session picker, or a question asked before sending. On an approval or a question from the
  model, Esc stops the turn and declines or drops it, as the stop button does. While an approval or
  a question waits, the tab's title says so.
- **History** lists this project's saved sessions, newest first, with a filter and a switch for
  your `/save` transcripts. Opening one replaces the conversation in place, as `/resume` does, and
  New conversation is `/new`. Both wait until no prompt is running. On a wide window, history is a
  collapsible pane beside the chat; on a narrow one it opens over the page.

A ` ```mermaid ` block holding a flowchart or a sequence diagram is drawn as a picture once the block
is complete, with a **Show source** button under it. Any other kind of Mermaid diagram, or one with a
syntax error, stays a code block. The terminal [draws most of them as text](usage.md#diagrams-in-replies).

Math is typeset by the browser. The [delimiters and the subset](usage.md#math-in-replies) are the
terminal's.

## Not yet

- **More than one session per server.** The page drives one conversation, and opening a saved one
  replaces it rather than opening a second.
- **Joining a terminal session.** A browser tab cannot attach to a `reika` already running in a
  terminal. Each `reika web` is its own session.

## Security

The page can do whatever the agent can, so the server is locked down to this machine and this
link:

- It listens on `127.0.0.1` only, and refuses any request whose `Host` is not `127.0.0.1:<port>` or
  `localhost:<port>`, or whose `Origin`, when present, does not match one of those, which stops
  another site or a DNS-rebinding trick from reaching it. The one exception is the top-level page
  load `--window`'s private redirect file makes, which the browser labels cross-site; the page does
  nothing without the one-time code in its fragment, and frames and every other request keep the
  strict rule.
- The link carries a one-time code in the part of the URL a browser never sends (after the `#`). A
  tab trades it for a token that only that tab keeps (in session storage), and every later request
  carries the token. There are no cookies.
- `--window` never puts the link on a command line, where other users on the machine could read it
  from the process list. The browser opens a private redirect file instead, deleted as soon as the
  code is used.
- An image is uploaded as its raw bytes with the same token, and the server checks that the bytes
  match the image type they claim to be. What was read from it stays on the server; the thumbnail is
  drawn from the browser's own copy of the file.
- Everything the page sends goes through the same approval gate and shell sandbox as the terminal.

## Configuration

| Key                   | Default | What                                                                               |
| --------------------- | ------- | ---------------------------------------------------------------------------------- |
| `REIKA_CHROME_PATH`   | _unset_ | The browser `--window` opens (and web search drives), instead of searching for one |
| `REIKA_WORKING_WORDS` | `1`     | `0` shows "Working…" on the busy line instead of rotating verbs                    |
| `REIKA_PR_BADGE`      | `1`     | `0` drops the branch's pull request from the status line, and stops the `gh` calls |

Everything else is shared with the terminal; see [Configuration](configuration.md).
