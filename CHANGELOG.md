# Changelog

User-facing changes in each release: fixes, changed behavior or defaults, new or renamed config
keys, commands and tools. Reika is 0.x, so a minor version may change behavior and config.

## [Unreleased]

### Added

- Math in a reply is drawn as math: `\(…\)`, `\[…\]`, `$$…$$`, `$…$` and ` ```math ` blocks become
  Unicode in the terminal (`∑ᵢ₌₁ⁿ xᵢ²`) and typeset formulas on the web page. LaTeX outside the
  supported subset is shown as written, and so are prices and shell variables (#1509, #1513).
- `reika web` draws Mermaid flowcharts and sequence diagrams in a reply as pictures, with the source a
  click away. Other diagram types stay code blocks (#1514).
- The terminal draws Mermaid flowcharts and sequence diagrams as box-drawing text. One with a
  subgraph, or too wide for the pane, is shown as its source (#1526).
- Something small has a good deal more to say (#1544).
- A background task can now be stopped on its own, without ending the turn: `/bg` drops whichever
  tasks the running turn is waiting on, `/bg 2` only task 2 — and the busy label says so while the wait lasts — and the
  model can drop one it no longer needs with `stop_background_task`, naming the task id from the
  ledger. A stopped task is killed rather than failed, and its result never arrives (#1520, #1545).

### Fixed

- A background (or foreground) command that leaves its own process group — a `setsid` or
  double-forked grandchild — no longer hangs its promise forever: once the group has been killed,
  the call resolves instead of waiting for pipes only that escaped child still holds. Quitting
  reika now SIGKILLs a command group that ignores SIGTERM instead of leaving it running (#1520, #1545).
- `/resume` opens its picker at once instead of pausing after the command: the saved sessions are
  read together rather than one file at a time, and the date column is formatted once for the
  whole list (#1529).
- Opening a long conversation on the web page is quick and lands on its last message, in Safari
  too: only the newest rows are drawn, and older ones are added as you scroll up. The browser's own
  find (cmd-F) sees only the rows drawn so far (#1524).
- `fetch_url` on a PDF no longer drops work or misreports it: a scanned PDF whose OCR batch was
  cancelled or timed out keeps its progress and retries those pages from the saved PDF on the next
  fetch (a second timeout in a row gives it up); a batch longer than the tool cap says how much was shown and where the rest is; page images
  from a render that fails partway are deleted straight after; a PDF that could not be saved is not
  counted as a source of the final message; a file over 25MB the server did not declare as a PDF is
  called a file rather than a PDF; and a PDF with a `%PDF-` header a little into the file is read
  instead of refused, by `read` and an `@` mention too (#1515, #1518).
- A change that only deletes lines or files no longer checks off a plan step that opens with add,
  create, implement or support just because the step also says "undo" or "merge", and a file name
  such as `src/remove.ts` no longer makes a step read as a removal. Deleting an image or an empty
  file now counts as a deletion too (#1516, #1535).
- A scanned PDF is read again when `TMPDIR` is a folder of your own with the sandbox on (the macOS
  default): rendering a page staged its image in a temp folder the sandbox does not allow. `read`,
  an `@` mention and a figure description of a scan were affected too (#1521, #1533).
- A long command already running in the background is no longer started a second time because it
  was written another way: `npm test 2>&1 | tail -20`, `cd <project dir> && npm test` and
  `pnpm test` are all refused while `npm test` runs (`npx vitest run` and `npm test -- file` are
  not, since what they run is not the same) (#1519, #1534).
- The history drawer on the web page dates sessions older than a week by your local day. It used the
  UTC date, so an evening session could show the next day (#1540).
- A `<br>` on a line of its own in a reply or a thought is no longer printed as text, and `</br>` is
  read as a line break too, in the terminal and on the web page (#1542).
- Leaving `reika web` prints the `Resume this session: …` line in the same grey as the terminal UI's
  instead of plain text (#1543).

### Contributors

- @EnKoRevenge: a change that only deletes lines or files no longer checks off a plan step that adds
  something (#1535)

## [0.21.0] - 2026-12-30

This release is the end of year update for Reika. A handful of fixes and small QoL improvements.

Lots more to come in 2027 :)

### Added

- Basic mode (`/basic`, and in the Shift+Tab cycle between chat and shell): plain conversation with no
  tools at all — no tool definitions in the request — a fixed one-line system prompt, and a history of
  its own, separate from chat's as well as from agent's. `@`-mentions, pasted images and large pastes
  still expand; a pasted link is left as typed rather than fetched, since the mode makes no web
  request (#1474).
- A PDF from a web link now shows its charts and diagrams: with `REIKA_VISION_MODEL` set on macOS,
  `fetch_url` and a pasted link describe the figures on up to 3 of the pages in the text they return,
  after that text, and name the pages left out with the `read` call that gets them on the saved PDF. A
  repeat fetch of the same link describes the pages it has not yet. A hosted vision model sees a
  fetched PDF only when you chose the link — your prompt asked to read it, or you confirmed the fetch —
  and a `read` of that saved PDF follows the same rule; otherwise the result says why figures were left
  out (#1484).
- Chat mode can look through your files: `read`, `list`, `grep` and `glob`, still with no edits and no
  shell. It can also read a long web page or PDF past the first part, where before it was told
  the rest was out of reach (#1476).
- `/worktree <name> [prompt]` makes `../<repo>-<name>` on a new branch `<name>` and moves the session
  into it, doing what `/cd` does — with no model call and no approval prompt. The branch starts from the
  remote's default branch after a fetch (the last fetched copy, named as such, when the fetch fails), and a
  slash in the name stays in the branch and becomes a dash in the folder. A prompt after the name is
  sent from the new checkout, and may be a skill command (`/worktree 1418 /issue 1418`); a worktree that
  already has that branch is switched to, and a branch or folder alone is refused with what is in the
  way. The receipt names the base and its commit, says what stayed in the old checkout, and ends with
  the `/cd` back. Ctrl-c cancels it and removes what was half made. In shell mode the prompt is not
  sent, and a submodule, bare repository or separate git dir is refused (#1425).
- `reika search "<query>"` prints web search results and `reika fetch <url>` prints a page's readable
  text, both with no model and no turn to pay for: for scripts and for other agents that have a shell
  but no web tool. They pick the provider and apply the host rules the tools do, `--json` is for
  scripts, and a refused search exits with its own code so it never reads as an empty one. A bot check
  still opens the window and waits; `--no-wait` fails at once for an unattended run, and a private
  address needs `--allow-private` (#1456).
- `reika -c` (`--continue`) reopens the project's latest session, `reika --resume` picks one from a list,
  and `reika --resume <id>` reopens an exact one. Exiting prints that command as the last line. `reika web`
  takes `-c` and `--resume <id>` too (#1443).
- Launch flags for what used to take an environment variable: `--yolo` (or `--bypass`) skips every
  approval, `--no-sandbox` turns the sandbox off, and `--mode` and `--profile` now work for the terminal
  and `reika web` as well as `-p`. `--mode` without `-p` used to be ignored without a word; `--json`,
  `--stream` and `--save` without `-p` are now an error. The variables work as before (#1442).
- Slash commands show what they take: `/issue <number>` in the suggestions, and dimmed in the input box
  after the space until you type, in the terminal and on the web page. A skill sets its own with
  `argument-hint:` in its frontmatter. An MCP command's is read from the tool's schema: `<query>` or
  `[query]` for a tool that takes one string field, `{"owner": …, "repo": …}` for one that takes JSON —
  the required fields only, or `<json>` / `[json]`, when the whole schema is too wide for the row. A tool
  with no required fields now runs from its bare command instead of asking for JSON (#1438, #1440, #1445).
- `alt-v` pastes an image in the terminal, as `ctrl-v` does. Windows Terminal keeps `ctrl-v` for its own
  paste by default (#1386).
- With `REIKA_VISION_MODEL` set on macOS, `read` and `@report.pdf` also describe the charts, diagrams
  and pictures in a PDF. Reika finds the pages that have one, and the descriptions follow the text of
  the pages that were read. `REIKA_PDF_VISION_PAGES` caps the pages per turn (30), and `0` turns it off
  (#1362).
- A `read` row now shows the start of what the vision model said, under the row itself, for a PDF
  page's figures and for an image file. The main model never sees the page or the picture, so a
  misreading used to be invisible: now it is on screen. The terminal, a saved transcript and the web
  page all show the same short preview (a few lines per description, with `…` where it was cut); the
  web page opens it to the full text. Nothing the model is sent changes (#1481).
- While the model writes a long tool call, the busy line says which one and how much has arrived
  (`Writing tool call: bash · 4.2k chars`), in a subagent too. Before, nothing moved until the call was
  finished, which looked like a hang (#1368).

- When a hosted API goes quiet for a second or more part-way through a reply, the busy line says so and
  counts (`Waiting 3s for the API`), in the terminal and on the web page. Before, it looked like Reika
  had frozen (#1397).
- After 15 seconds with nothing at all arriving, the busy line says the connection may be lost
  (`Connection may be lost — no data for 45s`), or that the machine is offline when it has no network
  interface up. A router's keep-alives count as data, so a slow model behind one still reads as a wait.
  It stays a label: Reika never stops or retries on silence alone (#1410).
- Pasting an image with ctrl-v now works on Linux, reading the clipboard with `wl-paste` on Wayland or
  `xclip` on X11, and in WSL through PowerShell. Wayland and WSL are not yet confirmed on a real desktop
  (#1384). When the tool is missing, the notice names the package to install (#1304).
- The web page's busy line shows how long the turn has run (`Blooming… · 42s`), as the terminal's does,
  and keeps the right time after a reload (#1390).
- The busy line's rotating verbs grew by thirty-two more: the caretaking half of the garden
  (_Watering_, _Deadheading_, _Harvesting_), the perfumery bench's finishing steps (_Tincturing_,
  _Sublimating_, _Decanting_), and a few plain ones (_Pondering_, _Tinkering_, _Untangling_) so a
  long turn does not sound continuously in bloom.
- The busy line's rotating verbs grew by twenty-nine more: the tea corner (_Brewing_, _Proofing_,
  _Glazing_, _Chewing_, _Snacking_), fruit in the cherry house style (_Blueberrifying_,
  _Strawberrifying_, _Raspberrifying_, _Peaching_), the leaves and flowers (_Matchaing_, _Oolonging_,
  _Jasmining_), a pair of dreamers (_Daydreaming_, _Dreaming_), and a few oddballs (_Plushying_,
  _Inferencing_, _Hugging_, _Drawing_). The web page rotates the same words at the same pace (#1471).
- Dockerfile and PowerShell code blocks are highlighted, and diffs are now highlighted for C, C++, C#,
  Java, Kotlin, Swift, PHP, Lua, SQL, R, Perl, GraphQL, XML, SVG, Less, INI, zsh, PowerShell,
  Dockerfiles and Makefiles, in the terminal and on the web page (#1432).
- The repo map reads Vue, Svelte, Astro, Dart, Scala, Elixir, Zig, OpenSCAD, SQL and Terraform. A Vue,
  Svelte or Astro component is named by its file (`UserCard.vue` gives `UserCard`) and read through its
  `<script>` blocks, Astro's frontmatter included, as TypeScript/JavaScript; a mention anywhere in the
  markup counts when ranking, so a `.ts` module forty components share is no longer ranked as if
  nothing used it (#1430, #1431).
- The debug log has a line for each approval: whether the action was flagged, the key or route that
  answered it (`via=enter`, or `via=auto` when it ran without asking), and how long the prompt was open
  (#1482).
- Something small now blooms if you know what to call it (#1486, #1487, #1488).

### Changed

- A subagent's report over 2KB is also saved to a temp file for the session, and its result line names
  the path. The main agent can page the full report after its own copy was cut to fit the context
  window, instead of running the subagent again. `REIKA_SPILL=0` turns it off (#1503).
- A reply that writes `<br>` now breaks the line, in a table cell too, and `<b>`/`<strong>`,
  `<i>`/`<em>`, `<s>`/`<del>` and `<code>` draw as bold, italic, struck and inline code — in the
  terminal and on the web page alike. Every other tag is left as the text it was (#1495).
- `/worktree` colors the lines that matter: `Worktree created:` and `Switched to worktree:` stand out, and
  a refusal, a failed `git worktree add` or uncommitted changes left in the old checkout show as
  warnings. Before, every line had the same muted color (#1494).
- `/resume` and the web page's session list now cover the whole git repo, so a session started in
  any worktree — including one since deleted — is listed from every other worktree, and a row from
  another folder says which one. Resuming a session whose last folder still exists asks whether to
  go there or stay in the current folder (ctrl-c cancels); a deleted folder opens the session in the
  current one with a line saying so, and the model is told about the move with the next message.
  Two monorepo packages stay separate lists, and a folder outside a git repo behaves as before
  (#1467, #1470).
- When every engine behind a SearXNG instance refuses a search, the notice also says to set a proxy
  under `outgoing.proxies` in SearXNG's own `settings.yml`, instead of only suggesting Chrome. The docs
  have a new section on setting up SearXNG (#1463).
- A mode command takes a prompt: `/plan add a dark mode` switches to plan mode and sends the text as
  the first prompt there, in one line instead of two. The text goes through the same expansions as a
  typed prompt (`@` files, pasted text, images, pasted links), and `/plan <text>` while already in
  plan mode just sends it. A skill command works as the text (`/plan /issue 14`). `/agent`, `/minimal`, `/vibe`, `/grind` and `/chat` do the same; `/shell`
  takes no prompt and says the text was not run instead of dropping it (#1437, #1441).
- An `AGENTS.md` over 12KB is sent whole on a large context window. The instructions limit now
  scales with the window at 5% (four chars per token), between 12KB and 40KB, shared by the global
  and project files with at least 12KB each, and refits when the window arrives or a `/model`
  switch moves it. A window-less or small-window session keeps the 12KB limit (#1423).
- The web page's Thinking block grows to near the height of the conversation view before it starts
  fading out its oldest lines, stopping three rows short of the top so it never runs to the edge of
  the page. Before, it stopped at 8 rows, which was often too few to follow a thought as it streamed
  (#1405, #1450).
- The default `REIKA_SUBAGENT_MAX_TURNS` rose from 30 to 40. Thirty rounds still cut off a subagent
  exploring a large codebase before it could write a useful report, and the parent had to re-spawn.
- A turn can now dispatch up to 32 subagents: 8 in one round, across up to 4 rounds that delegate
  (was 4 per round and 3 rounds, at most 12). The narrow per-round width was what refused the fifth
  stage of a broad fan-out while the turn's budget sat unused; the per-turn cap still stops a model
  from re-spawning on every return (#1403).
- `REIKA_SUBAGENT_MAX_PER_ROUND` (8) and `REIKA_SUBAGENT_MAX_ROUNDS` (4) set the two subagent spawn
  caps above, so a turn's ceiling on subagent calls can be raised or lowered without a release
  (#1403).
- Grind mode now gets the background shell task and the context-pressure notice that the other
  work modes have. A slow test suite or build in step 5 can be moved to the background
  (`background_task`, and `REIKA_BACKGROUND_AUTO` moving a `bash` run still going after 30s)
  instead of blocking the round, and a long gathering turn gets the standing line saying how much
  of the window is in use. Both were previously withheld because grind was treated as a fixed work
  surface, which is what minimal is and grind is not (#556, #1401).
- Two or more subagents called in one round now run at the same time by default when their endpoint is
  a hosted API. On a local endpoint they still run one after another. `REIKA_PARALLEL_SUBAGENTS=0`
  turns it off (#1407).
- Subagents running at the same time can now edit files. The first to edit a file keeps it for that
  round, and the main agent makes any change another one was refused. They still can't run tests or
  builds; a subagent sent on its own can. The `subagent` tool no longer has an `edits` argument (#1402).
- Plan steps a subagent carries out are now checked off, from the files it changed. Before, they stayed
  open, and the main agent could be told those files were never edited (#1406).
- A reasoning block cut off mid-thought is now carried forward up to 32 times in a row without a
  tool call or an answer, up from 8 (`REIKA_CONTINUE_MAX`). A continuation that only restates the
  previous one is still stopped at once (#1399).
- Plan mode on a large window explores for more rounds before it is made to write the plan. The
  round ceiling stays 12 without a known window, and 12 once the plan write can no longer hold what
  was gathered; while it still can, the ceiling is now at least 30 and grows by one round per 32k
  chars of that budget, so a 1M-token window gets 105 instead of 30. A stronger model on a big
  window was hitting the fixed 30 as it earlier hit the fixed 12 (#1400).
- While a local model writes its compaction note, the reply now stops after at most 4000 tokens
  instead of running on to the end of the window. A model that kept planning after the note held up
  the fold, though that text was already discarded. A note that is itself cut off at a token limit
  now says so at its end, so the model knows its list of open work may be missing (#1393).
- A saved session now records which model produced each turn, so one that switched models with
  `/model` shows the whole sequence (`# models: qwen3.8-27b (turns 1-2) → kimi-k3 (turn 4)`,
  `modelRuns` on the JSONL header) instead of only the model it ended on, which the header's `model`
  is now labelled as (`at save`) (#1372).
- A failed tool call now stands out in the transcript, in the terminal and on the web page: `exit 1` and
  `Write refused` are yellow, and `killed by SIGTERM`, `Edit failed` or `Bash timeout` is red. A
  command moved to the background is marked in cyan. The rest of the row and the output stay grey.
  A finished background task's line colors `exit 1` and `killed` the same way (#1373, #1446).
- A finished background task's receipt no longer prints `exit 0` when the command ended in a pipeline
  (`npm test | tail -20`): that status is `tail`'s, so it claimed a success nobody checked. A non-zero
  status and `killed` are still shown, as is `exit 0` from a run that set `pipefail` or whose last
  pipeline has no pipe (`npm test | tail; true`) (#1447).
- A `background_task` launch is marked in cyan too (`Started background task 1: …`), so the row
  stands out in the scrollback, where the call's glyph is easy to miss. The command stays grey
  (#1374).
- A `bash` call that prints `rg: command not found`, piped or not, now says ripgrep is not installed and
  points at the grep tool, which returns context lines, or at `grep -rn` when the turn does not
  confirm that tool is offered, instead of leaving the model to retry blindly (#1303).
- Links are clickable in kitty, which now gets a markdown link's text instead of `text (url)`
  (#1375).
- The web page's approval buttons say Approve, Decline and Always (this session), as the terminal's
  do. They were Yes, No and Always this session. The keys are the same (#1380).
- `ctrl-u` and `ctrl-k` in the terminal's input box delete to the start and end of the current line
  instead of the whole message, so clearing one line keeps the others. Pressed again at the edge of a
  line they take the line break and carry on. `ctrl-c` still clears the box (#1379).
- The web page no longer re-colours every code block in a reply on every frame while it streams: a
  finished block keeps its colours, and only the one still being written is coloured again (#1382).
- `reika web` no longer resends the whole reply so far to every open tab with each streamed chunk; it
  sends only the new text (#1388).
- A repaint that changes nothing on screen no longer redoes its work: an approval dialog holds its
  fitted command and its diff, the input box holds its wrapped buffer and the plan checklist holds
  its rendered steps between frames, where a reply streaming re-renders all of them every 33ms
  (#1398).
- The published package is 4.2MB instead of 6.0MB: the bundled JS no longer ships its whitespace or
  comments. Names are kept, so a stack trace still points at something readable (#1398).

### Fixed

- `pnpm run` and `pnpm exec` no longer hang for over a minute in a checkout without `node_modules`, such
  as a new worktree. pnpm installs what is missing first, and in the macOS sandbox, with no network, it
  retried every download. It now fails at once, and the model is told to run the install as its own
  command, which asks you first and then has the network (#1498).
- A pasted scanned PDF whose pages are still being read no longer has its cut text called the full
  text: the note now says the text so far is in the saved `.txt`, and only a finished scan or a PDF
  with a text layer is called complete. When the `.txt` could not be written, the note names the saved
  PDF instead of promising the rest through `fetch_url`. The summary also names the saved PDF when
  the recognized text is short enough to fit without a cut (#1493, #1500).
- Minimal mode is no longer told to call `fetch_url`, which it does not have, when a pasted link's page
  or PDF text was cut short, or when a pasted scan has pages still to recognize. The notes now say only
  that the text was cut, or how many pages are left, and a scan keeps the path of the text read so far,
  which `bash` can read. The same goes for every mode in a session started offline, and a pasted PDF
  just under the length limit is no longer marked as cut when all its text is there (#1490).
- An image path in your message now reaches the model labelled as already read. Without the label, a
  model asked to `read ./shot.png` could open the file again and wait on a second description. An
  `Attached …` line under the message now says it was attached, as it does for a pasted image (#1477).
- On the web page, the on/off dialogs for `/approvals`, `/unattended` and `/anon` are headed by the
  setting's name instead of "Before sending", and no longer show "Don't send" beside their own
  Cancel. Nothing was being sent (#1469).
- Commands run by the model or in shell mode no longer inherit `REIKA_*` variables. `env` used to print
  your provider API keys into the model's context and the saved session. To pass a command one of these
  variables, set it on the command itself. API keys and tokens in output (`cat .env`, `GH_TOKEN=…`,
  `ghp_…`) are now also redacted on screen and in `/save` transcripts; the model still sees
  those (#1468).
- A model server reached at `host.docker.internal`, or any other `.internal` name, is now treated as a
  local engine rather than a hosted API, so a Reika running in a container keeps the model's earlier
  reasoning visible to it, shows prompt progress, and no longer runs subagents in parallel against one
  local server. The models.dev lookup is skipped for those names and for ones without a dot (#1466).
- A bot check that timed out on a search no longer piles up browser windows within one session: the
  tab the session left raised on a check is reused by the next search that meets the same check
  rather than raised again beside it, and is closed once the check is solved, so Chrome can reach
  its idle shutdown. A tab a parallel search is still waiting on is left alone, and closing the
  window by hand no longer stalls or fails the next search (#1460, #1461).
- A prompt that waits on something before it is sent (an image being described, a link or PDF being
  read) stays on screen as a `sending ›` row above the spinner, and on the web page, instead of
  vanishing until the wait is over (#1478).
- Repeated `reika search --no-wait` runs no longer pile up browser windows on a bot check, and no
  longer keep Chrome running after it: the tab raised on a check is recorded beside the browser's
  profile, so the next run reuses it instead of raising another, closes it once the check is solved,
  and closes the Chrome a run that is already gone launched. A tab another live run is waiting on,
  and a Chrome the user started, are left alone. A page that failed to load is now a failed search
  (exit 4) rather than a bot check — which is also what a machine with no route out used to read as
  — and a signal while Chrome is starting still closes it (#1457, #1458).
- Pressing ctrl-c while the model had several tool calls waiting no longer breaks the rest of the
  session on a strict OpenAI-compatible API. The calls that had not started were left without a result,
  which such an API rejects with a 400 on every later prompt. Each one now says it was not run
  (#1455).
- A session saved part-way through a tool call no longer breaks every prompt once resumed. The
  call it stopped at had no result, which a strict OpenAI-compatible API rejects with a 400 every
  time that history is sent. A call with no result is now answered with a placeholder saying the
  session was saved before the call finished, so its outcome is unknown — it may not have
  started, or it may have run and changed files. A round with several calls is checked call by call (#1452).
- Opening a session another Reika already has open, with `-c`, `--resume`, `/resume` or the web
  History pane, no longer loses turns. Each save rewrote the whole session file, so the last one to
  save overwrote the other terminal's turns without a word. Now the second Reika continues in a copy:
  the history loads in full, new turns go to a file of its own, and the scrollback says so. A session
  left behind by a crash is not locked, and neither is anything with auto-save off (#1444, #1451).
- The repo map now names exports it used to miss: `export { a, b as c }`, `export default App` and a
  default export wrapped in `memo(…)`, `forwardRef(…)`, `observer(…)` or `connect(…)(…)`,
  `export function*`, `export declare …`, `export namespace NS` and CommonJS `module.exports`, a class
  inside a C++ `namespace`, Objective-C interfaces and methods, a grouped Go `const ( … )`, Swift's
  `indirect` / `nonisolated` / `@available(…)`, Rust's `pub static mut` and C# `record struct`.
  Re-exports, `require`d ones included, stay out, so a barrel file keeps none of the credit for a name
  it only forwards (#1428, #1436).
- `git worktree move` and `git worktree repair` now ask first and run outside the sandbox once approved, as
  `git worktree add` does. Before, a move ran sandboxed and stopped half-way: the folder had moved, but
  git still pointed at the old place (#1424).
- `git worktree add` with a path inside the project no longer reports `Bash failed` after it worked (#1424).
- A compaction note no longer ends in a tool call written out as text, which some small models
  (ling-3.0-tiny) add after their findings. It took up room in what the model reads after a compaction
  (#1413).
- An edit to a file outside the project, such as one in another git worktree, no longer ends with
  `Typecheck passed`. The check only ever read the project's own files, so it had not looked at the edit (#1417).
- The line that says how to move to a git worktree the model just made now opens in color
  (`Worktree created: …`), so it stands out from the grey rows around it (#1416).
- The Thinking block no longer appears with nothing in it but `" "` or a blank line, which some API
  models send before a tool call (#1412).
- A connection that drops part-way through a reply no longer ends the turn at once. Reika asks for that
  reply again, one time, and says so. If that fails too, the error says the connection dropped, where it
  used to read only `terminated`, and the text that had arrived stays on screen (#1408).
- A reply that a server or proxy stops part-way through, closing the stream cleanly with no
  `finish_reason` and no `[DONE]`, no longer reads as a finished one. Reika asks for it again once and
  says so, once that server has ended a reply properly this session. A server that sends neither on
  healthy replies is not asked again — that would cost two replies for every one — and the reply is
  kept with a one-time warning that it may be cut off. If the second try stops short too, its text is
  kept with the same warning (#1409).
- After a compaction, the recap still says how a long command ended (`exit 1`, `killed`). Before, a
  command past about 200 characters lost its exit status, so a failed run read like one that worked
  (#1396).
- A compaction note is no longer cut at 4,000 characters when the recap has room for more. A note that
  is still too long now loses its middle instead of its end, so the list of what is still open
  survives (#1394).
- An answer no longer ends up inside the Thinking block when the model writes a literal `</think>` in
  its thinking and the API takes it for the real one. The terminal, the web page and `/save` now show
  the answer as the reply (#1392).
- The line that says the sandbox refused a write to a repo's git metadata now opens in yellow
  (`Sandbox refused a git metadata write — …`), so it stands out from the grey rows around it. Its
  opening words were too long to be tinted, so the whole line stayed grey (#1383).
- Switching windows quickly no longer types `[O[I` into the terminal's input box (#1385).
- Editing or writing a file in a folder that is not a git repository no longer stalls reika for a
  moment each time. Reika asked `git` about the folder on every write, and a folder with no
  repository waits for that answer to fail; the terminal's spinner and the web page's live text
  stopped with it (#1381).
- An approval or question that opens while you are typing no longer takes the keys you meant for the
  input box, in the terminal and on the web page. A `y` or a space in your next message could approve
  a command you had not read. Your keys now stay in the box until you pause for a second (#1376).
- Answering a question in the terminal no longer starts from the prompt you were typing, and that
  draft comes back afterwards (#1376).
- On the web page, the Enter that confirms a Chinese or Japanese word no longer sends a half-typed
  answer or decline reason (#1376).
- Small mismatches between the terminal and the web page: approvals in the terminal number their rows
  and take a digit to move to one, as questions do; `y` and `n` move to the yes and the no of a web
  confirm; the browser tab's title says when an approval or a question is waiting; the page's `/help`
  lists `↑`/`↓`; and session lists say `1 msg` and write times one way (#1378).
- Overlapping reads of a file sent in one parallel batch now count as one pass, so a single batch no
  longer pauses the model's reads (#1366).
- OCR language tags now accept a three-letter language code with a region (`eng-US`) and
  map `zho` like `zh`, so `zho-TW` and `zho-Hant` select Traditional Chinese. The message for a
  missing tesseract now says to restart reika after installing it, since the miss is remembered for
  the session (#1302).
- A tool call cut off by the token limit is no longer run. Reika used to repair the unfinished
  arguments and run them, so half a command could execute, or half a file could be written. The model
  is now told the call was cut off and to send a shorter one (#1367).
- A tool call that keeps repeating the same text is now stopped after a few thousand characters and not
  run, instead of being generated until the token limit. It happens at most once per turn, and
  `REIKA_CONTENT_SPIN=0` turns it off (#1369).
- In the terminal's input box, Backspace, Delete and the arrow keys treat an emoji as one character
  instead of leaving half of it behind, and fn-delete (forward Delete) deletes forward (#1377).
- `↑` in the terminal no longer gets stuck on an earlier line that ends in `@file` or is a command: a
  recalled line does not open the completion list (#1377).
- The terminal's `/model` list scrolls when it is longer than the screen, a long Chinese or Japanese
  title in `/resume` keeps to one row, and queued messages take one row each, with those past five
  counted. A long one could fill the screen and wipe the terminal's scrollback (#1377).
- On the web page, typing with the focus on the conversation goes to the input box, Esc there stops
  the turn, and an unsent message survives a reload (#1377).
- On the web page, the working word (`Blooming…`) keeps changing through a long turn. It used to stick
  after a status such as `Processing context 40%` had replaced it (#1389).

### Contributors

- @saurabhbhoir456: OCR language tags accept `eng-US` and `zho` forms (#1302), a hint toward `grep`
  when `rg` is not installed (#1303), and pasting clipboard images on Linux and WSL (#1304)
- @SaberElixis: the saved PDF is still named when a pasted scan's text cannot be saved (#1500)

## [0.20.0] - 2026-12-25

This release contains lots of small QoL changes and fixes.

Thank you to everyone that contributed since the public release in October, and all the users using or trying out Reika for their local setup.

0.21.0 will be released next week and will mark the end of year release. Most changes in 0.21.0 will be small and the depth will be much less than 0.20.0.

Happy holidays :)

### Added

- One standing line now tells the model where the context sits once a turn passes about 60% of the
  point where older tool output starts getting summarized. It says how much of the limit is in use,
  roughly how many default reads would cross it, and to read narrowly — offset/limit ranges, `grep`
  first, `subagent` where that tool is offered — rather than re-read or keep reading before an edit
  it already knows how to make. `REIKA_CONTEXT_NOTICE=0` turns it off (#1358).

- `reika debug` follows a running session's debug log from a second terminal and says in plain words
  how each round went: how much of the cache was reused, how full the context is, and when something
  was trimmed, cut, paused or refused. `--list` shows recent sessions, an id opens a finished one, and
  `--raw` prints the log itself. The session has to be started with `REIKA_DEBUG=1`. See
  [Watching a session](docs/usage.md#watching-a-session) (#1345).

- `! <command>` in the input box runs one shell command and stays in the current mode, in the
  terminal and the web page. The model sees the output with your next prompt, as it does for `/shell`.
  Chat mode doesn't have it (#1338).

- `REIKA_PARALLEL_SUBAGENTS=1` runs two or more subagents called in one round at the same time
  instead of one after another, when their endpoint is not a local one. They are read-only while they
  do, and the terminal and the web page show a live row for each. A round that needs to edit files
  still runs in order. Off by default (#1310, #1327).

- New editing keys in the input box: Ctrl+B and Ctrl+F move one character, Ctrl+D deletes the
  character under the cursor, and Alt+D deletes the word after it. `/help` now lists every key,
  and [Keys](docs/usage.md#keys) documents them (#1271).

- Esc stops a running turn in the terminal, as it already did in the web page: from an empty input
  box, so a line being typed is never stopped by accident. The status bar now says `esc to stop`
  while a turn runs; ctrl-c still works (#1268).

- The model can read a PDF in your project: `read` returns its text, and `@report.pdf` attaches it.
  Before, `read` refused the file and named a command to run. The text comes from `pdftotext` when it
  is installed, or PDFKit on macOS. A scan goes through system OCR on macOS, 20 pages at a time.
  Charts and figures are not included (#1251).

- Without a vision model, `read` on an image file now returns the text system OCR finds in it
  instead of refusing the file. It runs on your machine, and the result is labelled as recognized
  text (#1249).

- With `REIKA_VISION_MODEL` set, system OCR now reads each image alongside the vision model, and
  its text is attached under the description when it finds any, so the model has a second reading
  of an error message, hash or path in a screenshot. `REIKA_VISION_OCR=0` turns it off (#1248).

- On Linux, images attached by path, dropped into the terminal, or uploaded in the web front end
  now use the local `tesseract` CLI when it is installed, with `REIKA_OCR_LANGS` BCP-47 tags mapped
  to Tesseract language codes (including English and CJK). When `tesseract` is missing, OCR reports
  that it is unavailable and suggests installing `tesseract-ocr` or setting `REIKA_VISION_MODEL`;
  `REIKA_VISION_MODEL` and `REIKA_VISION=native` keep their existing priority (#1239, #1301).

- With `REIKA_VISION_MODEL` set, the model can look at an image file it finds while working: `read`
  on a `.png`, `.jpg`, `.gif` or `.webp` returns the vision model's description of it instead of
  refusing the file, and the agent prompt tells it to do that rather than inspect pixels with
  scripts. Before, only an image you pasted or `@`-mentioned was described (#1235).

- A `1 background task` chip (or `2 background tasks`) stays in the status bar, and in the web page's strip under
  the input box, while a turn has a background task running — whether it was started with
  `background_task` or moved there because it ran past 30 seconds. A test or a build running in the
  background was otherwise only mentioned by the row that announced the move, which scrolls away
  while the model keeps working; the chip hands over to the `Waiting for a background task` label
  once the turn is held for the results (#1224).

- The agent and grind prompts now say to write only the commit message or PR description, with no
  attribution trailers (`Co-Authored-By:`, `Signed-off-by:`) or `Generated with …` footers, even
  when the repo's own history carries them. Models copy those patterns out of a log and sign
  commits in the user's name. `REIKA_COMMIT_TRAILERS=0` removes the line (#1226).

### Changed

- When Reika pauses a looping model's reading, the pause now lasts two rounds instead of four, and
  the notice says that when reading comes back the model should fetch only the lines its edit needs
  and make the edit in that same round. The dropped rounds only repeated the same refusal line in
  the scrollback (#1357).

- When a model loops and Reika pauses reading, the message it sees gives clearer next steps: each
  way out is its own numbered step, and when the turn has `ask_user` it names that tool instead of
  only saying to state what is blocking you. The `read paused` line in the scrollback says the same.
  While reading is paused, the notice about dropped results says to re-run them once reading comes
  back instead of contradicting the pause (#1356).

- `/review` now reviews a local branch, a commit range or one commit, not only a pull request, and
  takes a pull request URL or another repository's pull request (`owner/repo#412`) as well as a
  number in this repo. Linked issues are fetched by URL, so they work across repositories too. It is
  now listed in every repo: a local review needs neither `gh` nor a `github.com` remote (#1353).

- A reasoning block cut off mid-thought is now carried forward up to 8 times in a row without a
  tool call or an answer, up from 5 (`REIKA_CONTINUE_MAX`). A continuation that only restates the
  previous one is still stopped at once (#1352).

- In the web page, the mode and model menus are tidier: the check mark lines up with the option's
  name, and the menu keeps one width whichever option is selected. The mode, model and attach
  buttons have a soft fill instead of an outline (#1351).

- `grep` now uses `ripgrep` (`rg`) when it is installed, so searches on large repositories finish
  faster and a slow pattern that `rg` can run no longer blocks Reika. Without `rg` the built-in
  search runs as before, with the same results; `REIKA_GREP_ENGINE=js` or `rg` forces one
  (#1348).

- Markdown no longer visibly parses while a reply streams, in the terminal and the web page: bold,
  italic, inline code and strikethrough are styled from their first letter, and a table is drawn as a
  table from its header row. Before, the terminal drew the text plain and restyled it when the
  closing marker arrived, and the web page showed the raw markers. Text arrives as fast as before.
  A table in Thinking that the model wrote without its `|---|` row is now drawn as a table too
  (#1334).

- In the terminal, code inside Thinking now stands out from the thought around it: a code block is
  indented and one shade brighter, and inline code takes the same shade (#1333).

- When an approved command can leave the sandbox, the agent prompt now splits the two web routes:
  read a page with `fetch_url`, which needs no approval, or save a file with `curl`, which asks
  first and then runs with the network. `fetch_url` refuses non-PDF files, so a model asked to save
  an STL, zip or image used to try `curl` in the sandbox first and only then ask to run it (#1330).

- A pasted link is now fetched without asking only when the prompt is nothing but the link, or a
  read verb opens it ("summarize https://…"). A link that merely starts or ends a short prompt —
  "why did I get this email https://…", "https://… is returning a 500" — gets the confirm dialog
  first, since opening an unsubscribe or confirm link already does something. The verb list is
  English-only and requires the verb at the start of the message, so a prompt in another language
  asks first. The dialog's new third row, `Send, but don't open the link`, also stops the model from
  fetching the link with `fetch_url` for the rest of the turn; `Send as typed` leaves it free to.
  New `REIKA_PASTE_FETCH=always` asks about every pasted link, a bare one
  included (#1309, #1331).

- The web page's mode menu now says what each mode is for under its name, and the terminal's mode
  banners open in the same words. `Agent mode.` was the whole of agent's banner; it now says reads,
  edits and runs commands, like the rest (#1297).

- The per-message web limits rose from 3 searches and 5 page fetches to 30 of each
  (`REIKA_MAX_SEARCHES_PER_TURN`, `REIKA_MAX_FETCHES_PER_TURN`), since the old ones ran out in the
  middle of ordinary research. When a limit is reached, the model is now told that it resets on your
  next message and to tell you if more would help. Before, it was told to "split into multiple
  turns", which it cannot do, so it kept searching and getting refused (#1229, #1294).

- The default `REIKA_SUBAGENT_MAX_TURNS` rose from 10 to 30. Ten rounds was not enough for a
  subagent to read its way to a useful report, so the parent got a partial write-up and had to
  spawn a second one. Keep it tighter than `REIKA_MAX_TURNS` if you set it yourself (#1256, #1293).

- `git worktree add` now asks for approval and runs outside the sandbox once you approve it. Before,
  the sandbox refused it after git had already created the branch. Under `bypass` it still fails.
  When the new worktree is outside the project, a line gives you the `/cd` command that moves the
  session there, and the model is told that writes there need your approval or are refused (#1290).

- `/resume` of a long session draws about twice as fast: a 473-message session went from 1.9s to
  0.85s. What is printed is unchanged (#1287, #1288).

- The web page's approval dialog highlights a shell command the way the terminal's does: each
  heredoc body in the language of the file it writes or the program that reads it, and the rest
  of the command as bash. Before, the command was plain text (#1286).

- A subagent's block in the terminal is indented two columns instead of four, so its rows line up
  with the parent turn's own body: the task, its calls and their results no longer sit two columns
  right of the content they answer to. The live rows it streams into follow the same indent, and so
  does the web page, whose block now starts at its own prose marker's column (#1284).

- The `Sources:` block under an answer that fetched pages now lists one address per row under a
  bold label, instead of a comma-run of them: a long URL wrapped mid-address inside the run and
  read as part of the one beside it. Each address is underlined and opens in the terminal where it
  can, and is a real link on the web page; a long URL wraps under its own start rather than under
  the bullet. The saved `.txt` transcript still writes the one-line form (#1278).

- The startup line for a resumed profile no longer repeats the model when the profile is named
  after it: `Resumed profile 'qwen4-35b-a3b' from the last session.` instead of
  `Resumed profile 'qwen4-35b-a3b' (qwen4-35b-a3b) from the last session.` A profile whose name
  differs from its model still names both (#1273).

- The status bar is shorter and grouped: mode and approvals, then the model and its speed, then the
  context gauge and cache share, then token totals and the PR. When it wraps, it breaks between
  those groups. The context chip leads with its percent and reads against the shed point only
  (`79% context (45k/57k)`), the cache
  chip drops its token count, and the shed and fold counts, the `shift+tab to cycle` hint and the
  idle `ctrl-c to exit` hint are gone. `auto approve`, the default, is drawn a light grey instead of coral. Shift+tab is on the startup screen, and `/stats` now totals
  context trims and compactions. The web page's status line follows the same order (#1272).

- Resuming a session puts the prompts and commands typed in it into input history, so ↑ recalls
  them as if they had been typed in this launch (#1270).

- ctrl-c on a typed line still clears the input box, and the line now goes to input history, so ↑
  brings back a prompt cleared by accident (#1269).

- A streaming answer in the terminal repaints on an even 30fps grid instead of at up to 20fps, and
  each frame is timed from the previous one rather than from the chunk that triggered it, so a fast
  model's reply reads as steady text instead of arriving in visible clumps at an uneven rhythm. Text
  that arrives after the frame was due shows at once, and the streamed text is joined once per frame
  rather than once per token, which took the stutter a long answer picked up on a fast engine out of
  the frame times. `REIKA_DEBUG_FRAMES=1`, beside `REIKA_DEBUG`, logs a `stream-frame` line per
  painted frame (`gap=`, `cost=`, `lag=`, `chars=`) and `evals/streamframe-report.ts` totals them
  (#1264, #1344).

- Muted grey text — hints, timers, placeholders and the `Worked for …` line — is lighter, so it
  stays readable on the web page's code and control backgrounds and in the user bubble instead of
  only on a pure black terminal. On a 16-color terminal the muted, secondary and tool greys are now
  distinct colors rather than collapsing to the same grey (#1262).

- Tool call names and the assistant's text are a touch brighter, to keep their distance from the
  lighter greys above: the tool grey is now `#d4d4d4`, and on the web page the prose and input-box
  text is `#ececec` with control text at `#d8d8d8`. A reply's `⏺` moves up with them, keeping its
  faint orchid tint and its step under the tool-call dot. In the terminal, prose and typed text stay
  your terminal's own foreground color (#1281).

- A `background_task` refused because two are already running now says the command was not queued
  and not to call the tool for it again until the results arrive, instead of only "keep working":
  a model could re-send the refused command the next round and spend a round on the same refusal
  (#1224).

- A `read` that runs past five seconds now shows its elapsed time, the way a long `bash` does
  (`↳ Reading… · 1m 02s`, and ` · 1m 02s` on the row it commits as). An image described by
  `REIKA_VISION_MODEL` can take a minute, and the row sat on `Reading…` with nothing to say it was
  still going. Shorter reads are unchanged (#1238).

- Scrollback notices that report a routine event now tint their opening label in the info colour
  instead of leaving the whole line grey with only the `❯` marker coloured, the way warning lines
  already tinted theirs: `❯ Sandbox:`, `❯ MCP:`, `❯ Typecheck passed`, `❯ Grounded 2 links`,
  `❯ Plan:`, `❯ Skill /issue applied`, `❯ [Image 1]`, `❯ [Queued]` and the rest. The sandbox
  receipt for a broad working directory now opens `Broad working directory (~) — …` so its label
  fits the same way, and `Typecheck: …` became `Typecheck failed — …` to match the pass (#1260).

- A streaming answer that holds a code block keeps to its 30fps repaint instead of falling behind
  it. Every 33ms flush re-wrapped the whole block — `wrap-ansi` measures each word of each styled
  line with string-width — and the same lines came back byte-identical flush after flush. The wrap
  is now memoized per line and width, so a flush pays only for the lines it added: streaming a
  400-line fence at 100 columns measured 59ms per flush before (p90 98ms) and 13ms after (p90 22ms),
  under the flush interval it was overrunning (#1274).

- Building the repo map, which every session does before it can answer, takes about 30% less time.
  Ranking the map only ever asks whether a file mentions a name it already knows, so the crawl now
  collects those names as hashes instead of strings — this repo's 5MB of source held 3.2M
  identifier strings that never needed to exist. The crawl went from 120ms to 85ms, and for the
  same ranking: 16.9k distinct identifiers across the repo hash without a single collision
  (#1274).

- Code that re-renders without its text changing is no longer re-highlighted from scratch, so a
  dialog holding an approval's diff no longer stalls the frame on every keystroke and on each of
  the hold-ease frames behind it. The colouring is kept per block, language and terminal colour
  level, in a cache capped by the bytes it holds: an unchanged 16KB fence went from 27ms to 1.2ms a
  repaint (#1274).

### Fixed

- A reply streaming in the terminal now holds its 30fps cadence: a frame that lands late no longer
  pushes every later frame out with it. The `stream-frame` line that `REIKA_DEBUG_FRAMES=1` writes
  now timestamps each frame when it reaches the terminal, so `gap=` is the gap between paints and
  `cost=` what the frame took to get there (#1354).

- A numeric limit Reika cannot read (`REIKA_MAX_TURNS=abc`, `REIKA_BASH_IDLE_MS=30s`) now keeps its
  default, and a startup line names it. Before, `REIKA_MAX_TURNS=abc` ended every turn before it
  started, and `30s` was read as 30 milliseconds. This covers `REIKA_MAX_TURNS`,
  `REIKA_SUBAGENT_MAX_TURNS`, `REIKA_MAX_SEARCHES_PER_TURN`, `REIKA_MAX_FETCHES_PER_TURN`,
  `REIKA_BASH_TIMEOUT_MS` and `REIKA_BASH_IDLE_MS` (#1350).

- `grep` no longer fails the whole search when one directory or file cannot be read; it names
  what it could not read in the result instead. It also finds Unicode character classes like
  `\p{L}`, saves a spill file when a single block of matches runs past the inline cap, and stops
  when you press Ctrl-C (#1347).

- `glob` names a directory it could not read instead of reporting that no files matched, and `list`
  lists everything else instead of failing on it (#1349).

- Fetched pages no longer lose some of their words: a code sample containing `result.author` came back
  as `result.`, and Sphinx docs such as Python's lost the text of links to other functions and
  sections. Hacker News comments show their authors again instead of `[deleted]` (#1346).

- The status bar no longer takes an extra row and hands it straight back when its chips change
  shape mid-turn (a background task ending, a round starting to report its cached share), or moves
  `esc to stop` to another line a second after it settles. The row it holds while the bar settles
  now stays for its whole ten seconds (#1337).

- Task lists in the web page draw as they do in the terminal: the `[ ]` no longer overlaps its text or
  sits on a line above it, and a numbered task keeps its number (#1336).

- Struck-through text (`~~done~~`) in a reply is now drawn with a line through it, in a grey you can
  read. In the terminal it was only dimmed, which some themes fade almost to black. Raw HTML tags in
  a reply take the same grey (#1335).

- A subagent's `↳ Delegating…` row now sits above the task it was given, in the terminal and the web
  page. It used to appear under the task, then disappear after the subagent's first tool result
  (#1326).

- A command that only mentions `npx` (`grep -rn npx src/`, `which npx`) or asks its version
  (`npx --version`) no longer asks for approval as a remote package execution. And the approval for
  an `ssh` command behind a wrapper (`timeout 5 ssh host 'rm -rf /data'`) now says what runs on the
  remote host, as it does without the wrapper (#1324).

- A `read`, `edit`, `write` or `grep` call that leaves out a required argument now says which one is
  missing. Before, `read` and `edit` failed with `no such file or directory, open 'undefined'`, a
  `write` with no arguments created a file called `undefined`, and one with no content emptied the
  file it named (#1323).

- `gh pr checks 1 | awk '{print $1}'` keeps its network access in the sandbox. Any `awk` in the
  pipeline used to lose it; one that only selects and prints fields of what `gh` or `git` returned
  no longer does (#1323).

- Leaving the terminal UI (ctrl-c twice, or `/exit`) no longer hangs while something is still in
  flight. A startup check on a model server that was still loading could hold it for up to two
  minutes, and a pull request lookup for up to four seconds (#1322).

- The approval prompts no longer fire on words that are only text to the shell. A commit, push,
  upload, publish or install named inside a quoted argument or a heredoc the shell only pastes used
  to ask you to approve it, so `grep -n "git commit" AGENTS.md`, a `vitest -t "gh pr create"` filter
  and a `cat > x.test.ts <<'EOF'` test file each raised a dialog about a command nobody was running.
  Those words now have to be the command itself; `sh -c`, `su -c`, `ssh`, `env -S`, `docker exec`,
  `watch`, `parallel`, `script`, a `python3 -`/`node -e` body that shells out, a here-string into a
  shell (`bash <<< 'git push'`), and a heredoc an `at` job runs still report, as `via sh -c: …`.
  SQL statements and `>> ~/.zshrc` are unaffected (#1320).

- A command whose text sits in a heredoc inside a `$(…)` — `gh pr create --body "$(cat <<'EOF' …`,
  the shape a model writes for a PR body — is now refused before it runs when macOS `/bin/sh` would
  mis-parse it. That shell is bash 3.2, whose scan for the closing paren of a `$(…)` reads the body
  as ordinary shell text, so a quote or a paren in the body moves the closer: the command either
  fails to parse, or runs the rest of the body as shell and exits 0 with the text mangled — a PR
  body came back with a whole test run pasted into it. The refusal names the fix: write the text to
  a file and pass `--body-file` or `git commit -F` (#446).

- `esc to stop` in the status bar no longer moves between the first and second line as a round's
  numbers change. On a narrow terminal during a wait, before any `tok/s` chip is shown, it stayed on
  the line it was on and moved only when that line ran out of room (#1316).

- `gh api … --jq .content | base64 -d` works in the sandbox: decoding with `base64 -d`, `tr` or `jq`
  what a `gh` or `git` command returned no longer costs that command its network access. When some
  other command in the pipeline does cost it, the model is now told so even if the pipeline exits 0,
  as it does when it ends in `head` (#1314).

- A 429 from the API is now waited out instead of ending the turn: reika follows the `Retry-After`
  header (in seconds or as a date), and without one backs off for longer than before, with some
  randomness so parallel subagents do not retry together. The busy line counts down the wait as
  `Rate limited, retrying in 12s`, esc still stops at once, and a wait longer than two minutes
  fails with a message saying how long the server asked for. A 429 that says the account is out of
  quota or credit fails at once, since waiting does not help (#1313).

- Pasting a link to a PDF now attaches its text and keeps the PDF in a temp file the model can copy
  from. Before, it was reported as having nothing to extract, and the model had to fetch it again
  (#1308).

- Searching for the same pattern in a second folder, or with another `include` filter, no longer
  tells the model it repeated the first search when both found the same number of matches (#1300).

- A git worktree kept inside the project (`worktrees/feat/`) no longer shows up as a second copy of
  every file in searches, the repo map and `@` completion. Naming its path still searches it (#1298).

- The square on the "Worked for" and "Interrupted after" lines in the terminal now lines up with the
  text beside it. In Menlo and fonts based on it, it sat slightly low (#1296).

- `list` shows symlinks with their target (`lib/ -> src`) and marks broken ones. Before, it left them
  out, so the model took the path as missing (#1290).

- In a git worktree, files excluded through `.git/info/exclude` are now left out of the file index,
  the repo map and searches, as they are in the main checkout (#1290).

- Headless Chrome launched inside the sandbox now gets the same `--no-sandbox` advice as a windowed
  launch. It prints its sandbox failure differently, so the advice never appeared (#1285).

- Diffs and approval previews highlight code across lines: the second row of a block comment, a
  template literal or a multi-line string keeps its colour, and a paired line keeps the colours of
  its unchanged text. A command's heredoc body is highlighted in the language of the file it writes
  or the interpreter reading it, and an apostrophe in it no longer paints the commands after it as a
  string. Both the terminal and the web page (#1279).

- When a sandboxed command ran without the network because its line held a `$(…)` or a backtick,
  the note under the failure now says that, and says to run the `gh`/`git` read as its own call and
  do the substitution in a second one. Before, it blamed DNS or credentials and told the model to
  ask you (#1277).

- When the model server cannot be reached, the error now names its URL and the cause (nothing
  listening, a host name that does not resolve, a reset connection) instead of a bare
  `fetch failed`, and a host name that does not resolve fails at once rather than after two retries
  (#1267).

- A `gh` read no longer loses the sandbox's network — and plan mode no longer refuses the whole call
  — when it shares a command line with a version check such as `node --version` or `python3 -V`.
  `node -v`, `python3 --version` and `node --version` are the only shapes admitted: an interpreter
  asked to run anything (`node script.js -v`, `node -e …`, `python3 -c …`) is refused exactly as
  before (#1266).

- A vision model (`REIKA_VISION_MODEL`) running on a CPU no longer fails after five minutes. There
  is no time limit now, and `REIKA_REQUEST_TIMEOUT_MS` sets one if you want it. To go with that,
  ctrl-c (Esc or Stop in the web page) now cancels an image that is still being read, whether you
  pasted it, attached it with `@`, or the model opened it, and a cancelled prompt goes back in the
  input box. The terminal spinner shows how long the read has taken after five seconds. On Linux, `tesseract`
  now gets 60 seconds instead of 20 (#1258).

- When you type your own answer to an `ask_user` question instead of picking an option, the model is
  no longer told the question is settled, so it can ask again about anything your answer left open (#1257).

- `list` no longer fails when the model names the project folder by its full path (#1252).

- `@`-mentioning a binary file (a zip, a database) no longer puts its raw bytes in the prompt as up
  to 50,000 characters of garbage. The file is left out, and a line says why (#1250).

- An image can now be pasted or dropped into the web page's `ask_user` answer, the note on a picked
  option, or the reason given when declining an approval. It shows the same chip and `[Image N]`
  marker as the input box, and the model gets the image's text (#1254).

- An image pasted with ctrl-v, or a large paste, in an `ask_user` answer you type or in the reason
  you give when declining an approval now reaches the model with its text. Before, the model got
  only the `[Image 1]` or `[Pasted text #1 …]` placeholder (#1246).

- `read` finds a file whose name differs from the one asked for only in whitespace: macOS puts a
  narrow no-break space (U+202F) before `AM`/`PM` in screenshot names, which looks like an ordinary
  space, so a model copying the name got ENOENT on a file that was right there and renamed it. The
  summary reports the real on-disk name so later calls can reuse it; two names that differ only in
  whitespace still leave the ENOENT rather than guessing (#1240).

- An `@`-mention at the end of a sentence (`look at @chart.png.`) now attaches the file. The
  punctuation was read as part of the path, so the mention named no file and was dropped without a
  word, and the model went looking for the file on its own (#1236).

- `grep` and `glob` answer the patterns models write for other tools instead of a bare 0.
  `grep` searches an invalid regex such as `useThing(` as literal text, reads a leading `(?i)` as
  ignore-case, matches `$` on CRLF lines, keeps the prefix of an `include` like `test_*.py`, shows
  a match past column 300 of a long line, and on a 0 names the files it skipped for size and the
  dot and build dirs it did not enter. `glob` matches a slashless `*.ts` at any depth when nothing
  matches at the top level, looks inside a dot dir the pattern names (`.github/**/*.yml`), accepts
  a pattern that repeats `path`, and retries ignoring case; each retry is named in the summary. Its
  paths are now relative to cwd when `path` is set, and `.gitignore` is checked against those
  paths, so an ignored file under `path` no longer leaks into the result (#1234).

- A PDF read with `pdftotext` comes out in reading order. It was extracted with `-layout`, which
  prints a two-column paper's columns side by side, so each line joined half a sentence from one
  column to half of one from the other, and spent a third more tokens on padding (#1233).

- The note telling the model which tool results were dropped for room no longer names an older
  result when a newer one with the same summary is still in context. Reading a file twice gave both
  reads the same summary line, so the note seemed to say the copy the model could see had been
  dropped, and the model spent reasoning on the contradiction. When every dropped result has a newer
  copy in context, no note is sent at all (#1232).

- The post-edit typecheck no longer runs after edits to files tsc cannot read. It only skipped a
  short list of known-inert extensions (Markdown, CSS, images, YAML, …), so editing a script, a
  lockfile, a `Makefile` or any other non-TS/JS file still captured a baseline and paid for a full
  `tsc -p` run at the end of the turn, which could never surface an introduced diagnostic. The gate
  now arms only for the extensions tsc resolves: `.ts`/`.tsx`/`.mts`/`.cts`, `.js`/`.jsx`/`.mjs`/`.cjs`
  and `.json` (#1227).

- A long thinking stream no longer flickers in the live Thinking block. Past a certain length the
  block shows only the end of the thought, and that tail was cut wherever the length fell: in the
  middle of a paragraph, whose words then moved a few columns on every update, or in the middle of
  a code fence, whose code ran together into one wrapped paragraph and whose closing fence
  swallowed the lines after it. The tail now starts at the beginning of the paragraph it cut into
  and keeps a cut fence's opening line (#1223).

- A subagent's compaction note now streams in its own blue "Compaction note" block, in the terminal
  and the web page, as the main agent's does. It used to stream as an ordinary reply and change into
  the block only when it finished. The busy line also says when a subagent is typechecking its edits
  or recovering from a loop, instead of "Subagent working" throughout (#1359).

### Security

- A sandboxed command can no longer send a local file out through `gh` without asking. `xargs gh` and
  `xargs hf` keep the network only when their input comes from a `gh` or `hf` command or from the
  command's own text, `gh api` loses it when a field or `--input` reads a file, and a link to an
  unknown host is now noticed behind `timeout`, `env`, `xargs` or a loop (#1315).

### Contributors

- @CoolCoder54323: local `tesseract` OCR for images on Linux (#1239)
- @saurabhbhoir456: `tesseract` OCR refuses files that are not images (#1301)

## [0.19.0] - 2026-12-19

### Added

- OpenSCAD code is syntax-highlighted in ` ```scad ` and ` ```openscad ` blocks and in
  diffs of `.scad` files, in the terminal and the web page (#1220).

- A cut-off thought is carried forward as the model's thinking rather than as its reply, on a
  local engine whose chat template shows earlier reasoning there; on qwen4 this stopped it writing
  its thinking as the answer after a continuation. `REIKA_CONTINUE_TAIL_IN=content` restores the
  old behavior (#1218).

- `REIKA_CONTINUE_NUDGE=think` (experimental, off by default) changes the nudge sent after a
  cut-off thought is carried forward: it asks the model to pick the thought up in its thinking and
  then answer, instead of continuing text that reads as its reply (#1216).

- A web search now lists the addresses it found under its `Searched` row, one per line, so you
  can see what the model is choosing from. A long address keeps its host and is cut short with
  `…`; in `reika web` the full address and title show on hover (#1209).

- A scanned PDF that `fetch_url` downloads is now read with the system's text recognizer on macOS,
  20 pages at a time. Fetching the same URL again reads the next 20 from the saved PDF without
  another download. OCR stays on the machine; the pages are never sent to a vision model (#1201).

- `fetch_url` downloads a PDF instead of refusing it. The file is saved to the session's temp
  dir and its text is extracted beside it, with `pdftotext` when poppler is installed and with
  macOS's own PDFKit otherwise, run inside the sandbox. The model gets the text like any fetched
  page, plus the PDF's path. PDFs up to 25MB are read; a larger one is refused before it
  downloads, since a PDF's text cannot be read from part of the file. With `REIKA_SPILL=0` a PDF is still
  refused (#1201).

- `REIKA_SANDBOX_WRITE_PATHS` lets sandboxed shell commands write to paths outside the project
  that you name, such as an app's state dir under `~/Library/Application Support`. A trailing `*`
  matches a name prefix, for a DMG mount like `/Volumes/MyApp 1.2.0-arm64`. The paths are listed
  when the session opens, and a project's `.env` cannot set them (#1197).

- A shell command that writes under a `REIKA_SANDBOX_WRITE_PATHS` path now shows the diff of the
  files it names there, beside the project's diff. A formatter or script that writes there without
  naming the files still shows nothing, as in a directory with no git repo (#1202).

### Changed

- `ask_user` can put up to five questions to you in a turn instead of one. It still never asks
  the same question twice, and once you dismiss a question it asks nothing more that turn (#1212).

- The agent prompt no longer tells the model the sandbox denies all network but git, gh and hf.
  It now says localhost and `glab` are reachable too, and, unless approvals are bypassed or the
  session started unattended, that a command you approve (an install, `curl`, `git push`) runs
  outside the sandbox. Models had been skipping installs and downloads that would have worked (#1199).

- A reasoning block cut off mid-thought is now carried forward up to 5 times in a row without a
  tool call or an answer, up from 3 (`REIKA_CONTINUE_MAX`). A continuation that only restates the
  previous one is still stopped at once (#1196).

### Fixed

- A key pressed right after another could be handled against the input box's state from before
  the first one: Up could recall the same history entry twice, Down could fail to bring back the
  draft, or an edit could land on the old text. Most likely on a busy machine (#1221).

- When a model's long reasoning was cut and carried forward, it could keep thinking in the
  visible reply, opening with a copy of reika's `[reika: … trimmed to fit …]` marker. That reply
  now shows as thinking, counts against the reasoning length limit, and the model is asked for its
  answer (#1215).

- A large PDF on a slow connection now finishes downloading. `fetch_url` gave every request 15
  seconds in total, so a 25MB PDF needed about 13 Mbit/s. A PDF now downloads for as long as data
  keeps arriving (up to 5 minutes), shows its progress while it does, and stops on ctrl-c (#1207).

- `read` on a PDF, image, archive or other binary file now says what the file is and how to get
  its text (`pdftotext`, or PDFKit and `textutil` on macOS), instead of returning the bytes as
  lines of garbage the model could not tell from a real read (#1201).

- `fetch_url` reads raw text files. JSON, CSV, plain text, markdown and source files (including
  a library served as JavaScript from a CDN) used to come back empty or as an error, because
  every response went through the HTML extractor; they are now returned as they are (#1200).

- A web search DuckDuckGo had no results for no longer raises the search browser's window as a
  bot check. Its "No results found" page is now read as an empty answer, and the next engine is
  asked as usual. If that engine is behind a real bot check, the search returns without waiting:
  the check's window is raised once per session with a notice saying which engine is asking, to
  complete whenever (#1194).

## [0.18.0] - 2026-12-15

### Added

- The busy line's rotating verbs grew by eight more — _Orchiding_, _Misting_, _Mistifying_,
  _Composing_, _Layering_, _Clarifying_, _Orchidizing_ and _Hybridizing_ join _Blooming_ and
  _Distilling_ on the spinner line (#1188).
- A `/copy` command puts the last reply on the clipboard as the markdown the model wrote, without
  the borders, markers and line breaks a terminal selection picks up. `/copy 2` copies the reply
  before it, and `/copy code` the last code block (#1183).
- A `background_task` tool, on by default (`REIKA_BACKGROUND_TASK=0` turns it off): in agent mode
  the model can start a long shell command, such as a test suite or a build, and keep working
  while it runs. The output is sent to the model when it finishes, a turn that ends first waits
  for it, and anything still running when the turn ends is stopped. A `bash` command
  still running after 30s is moved to the background the same way (`REIKA_BACKGROUND_AUTO=0` turns
  that off) (#1175).

### Changed

- A reply's `⏺` is drawn in a faint warm grey, so it no longer looks the same as the tool calls
  beside it on themes where the two greys blurred together (#1185).
- A blockquote in the terminal is drawn in the same greys as on the web page instead of the
  terminal's dim style, which some themes faded almost into the background (#1187).

### Fixed

- Reading is no longer paused as a loop on the round after an edit lands: re-reads of a region
  stop counting once the model edits that file, since the bytes they showed are gone (#1189).
- In the input box, Up and Down now move through the rows of a wrapped message instead of jumping
  to the previous prompt, and text copied out of the box (borders, prompt and wrapped rows
  included) is cleaned up when pasted back in (#1182).
- In the input box, moving the cursor onto the point where a full row wraps no longer opens a blank
  row under it: the cursor is drawn at the start of the next row instead (#1186).
- A sandboxed command now runs with `REIKA_SANDBOXED=1`, and Reika's own test suite uses it to skip
  the tests that create a git repo, which the sandbox refuses. A model running the suite gets a
  green check and a note saying what was skipped, instead of 44 failures it had to prove were not
  its own. When another project's suite hits the same refusal, the sandbox note now says it is a
  git repo being created and that the work should not be stashed to check (#1179).
- When a model launches Electron or Chromium inside the sandbox and the launch dies on
  `Failed to initialize sandbox`, the output now says why: the app can't start its own sandbox
  inside Reika's, and `--no-sandbox` fixes it with the GPU still on. A model told nothing
  reached for `--disable-gpu` instead, which drops to software rendering (#1173).
- A plan step that quotes a command (`pnpm run check`, `npm test`) is no longer checked off by a
  run that pipes it (`pnpm run check 2>&1 | tail -40`). A pipeline exits with its last command's
  status, so a failing check read as green and the done-gate let the turn finish. A run that sets
  `pipefail` still counts (#1181).

## [0.17.0] - 2026-12-11

### Changed

- The status bar no longer shows `idle`/`thinking` or `turn N`: the turn's timer is on the
  spinner line instead (`Pondering… · 1m 09s`), so the bar stops changing every second (#1170).
- A subagent that changed files now says which ones: the tool result names them, and its report
  ends with each file's line counts and a reminder to read a file before editing it, since the
  parent has the report and not the files (#1167).

### Fixed

- On a narrow terminal, when the status bar's timer grows too long for its line, the status chip
  now moves down beside the chips after it, instead of sitting alone on a line of its own for the
  rest of the turn (#1169).

## [0.16.0] - 2026-12-03

### Added

- Experimental: with `REIKA_EDIT_POSITION=1`, `edit` can insert new lines beside a line that
  contains a short string, or replace a range of lines checked against a short per-line hash that
  `read` then shows. It is for models that will not rebuild exact text they no longer have in
  context. Off by default (#1134).
- Experimental: with `REIKA_TRIGGERED_PLAN=1`, an agent turn that has read six files without
  changing any, or has started trimming its context, is asked once for a numbered plan of the
  remaining steps, which then becomes the turn's checklist. Off by default (#1141).

### Fixed

- `/help` no longer says `@<path>` works only in agent mode; it inlines a file in every mode but
  shell (#1159).
- A plan step the done-gate waived stays waived on later turns, and steps already checked off stay
  checked after older context is compacted. Before, both came back as open and the model was asked
  for them again (#1154).
- Compacting older context no longer drops a plan that still has open steps. Before, the next
  turn found no plan, so the checklist and the check for unfinished steps were gone (#1152).
- The plan checklist no longer ticks a step for an edit that only removed lines, unless the step
  asks for a removal; no longer matches quoted code against the unchanged lines around an edit, or
  a step's `npm run lint` against a run of `npm run lint:fix`; and keeps a step a shell command
  checked off when the next turn starts (#1147).
- A subagent that edited and left type errors now hands back its report, with the errors
  appended. Before, the post-edit typecheck sent it back on its last round and the parent got
  "reached max turns" instead of the report (#1139).

## [0.15.0] - 2026-11-27

### Added

- When older tool output is trimmed from the model's context to make room, the scrollback now
  says so: "Context trimmed (shed N) — 4 older tool outputs are now summary-only to the model".
  The output stays on screen, so a later re-read of the same file no longer looks like the model
  ignoring something it already had (#1108).
- When a long command's output is trimmed from the model's context, the model still gets the path
  of its saved output and, if the command failed, its last three lines, so it can read the failure
  instead of running the command again (#1112).
- When older context is trimmed, old tool-call arguments, such as an edit's text or a long shell
  command, are now cut to a short stub too, so a long session folds its history less often. In a
  replay of saved sessions it made folds about a fifth rarer at a 24k window and over a quarter rarer at 32k. `REIKA_AGE_ARGS=0` turns it off
  (#1126).
- `REIKA_PR_BADGE=0` turns off the status bar's pull request badge, and with it the `gh pr view`
  lookup it makes against GitHub about once a minute (#1129).

### Changed

- When reika pauses reading because the model keeps re-reading, it now tells the model the pause
  is temporary and when reading comes back, so a model no longer ends its turn thinking it can
  never read the files again. Creating a new file does not bring reading back early, so a model
  cannot write a throwaway file to end the pause (#1123).
- A turn that only edits files TypeScript never reads (docs, styles, images, YAML) no longer
  runs the post-edit typecheck, so it finishes sooner and no longer reports a pass its edits
  could not have earned (#1116).
- `REIKA_DEBUG` logs are now kept for 60 days instead of 14, still capped at 50MB in total, so a
  comparison across several weeks still has the logs of its earlier runs (#1111).

### Fixed

- Web search through the browser (on by default on macOS) works again. Brave Search had started
  wrapping most of its results in links that hide where they go, so a typical coding search
  returned one result, often Brave's own footer link. Search now asks DuckDuckGo first and Brave
  only when DuckDuckGo returns too little, and it no longer picks up links from a results page's
  header or footer (#1131).
- On a small context window, re-reading a file after reika trimmed it from the model's context
  no longer counts toward a read loop, so reading is no longer paused on a model that is only
  getting back what was removed and still needs those lines to make its edit. A model that keeps
  re-reading the same lines with no edit landing is still paused (#1118).
- Reading the same part of a file again after reika trimmed it from the model's context no longer
  counts as a repeated read either, so it no longer pauses reading on its own (#1119).
- When older tool output is trimmed from the model's context, the note telling the model so now
  names which calls were trimmed and says the newer results are still there, so a model no longer
  takes the repeated note as a new message and re-reads files it still has (#1120).
- A subagent whose report was cut off at the token limit on its last round now hands the parent
  that report, instead of a "reached max turns" message with the report thrown away (#1124).
- In `reika web`, the mode and model menus open with the current option already highlighted,
  instead of showing nothing highlighted for a moment first (#1106).
- In `reika web`, a subagent's rows are now just indented, with the same spacing as the rest of
  the conversation, instead of running into each other beside a broken guide line (#1117).

### Security

- A model's sandboxed shell command can no longer reach the web search browser's debugging port,
  which would have let it get the browser to open any URL, past the sandbox's network block. A
  project's `.env` can no longer set `REIKA_CHROME_PATH`, `REIKA_MODE_MODELS` or
  `REIKA_SPILL_STATS_FILE`; set them in your shell or `~/.config/reika/.env` (#1128).

## [0.14.0] - 2026-11-20

### Added

- A reply that repeats itself in its visible output — the same paragraph or code block over and
  over — is now stopped once it is clearly looping, past about 16,000 characters, instead of
  running to the token limit and only then being retried. It retries with a notice saying the
  output was repeating. Text that merely repeats its shape, such as a long table, generated
  fixtures or switch-heavy code, is left alone. `REIKA_CONTENT_SPIN=0` turns it off (#949).

### Changed

- A session left in chat mode reopens in chat mode instead of agent, and `REIKA_DEFAULT_MODE=chat`
  now works. Shell mode is still not remembered: the next session opens in the mode before it
  (#1097).
- The `(+2 -1)` line counts after an edit, a write or a file a shell command changed are drawn in
  the diff's green and red, in the terminal and in `reika web`, instead of the row's grey (#1089).

### Fixed

- In `reika web`, a new session now appears in the session list as soon as its first turn ends,
  instead of after the next refresh (#1098).
- In `reika web`, switching to a mode whose side of the open session is empty no longer shows a
  blank screen: a line says which mode holds the conversation (#1098).

## [0.13.0] - 2026-11-18

### Added

- `reika web` serves the agent to a browser tab on this machine, and `reika web --window` opens it in
  its own app window that stops Reika when it closes. It is the same session as the terminal UI —
  modes, tools, approvals, auto-save — with a history pane for this project's saved sessions, and
  images pasted or dropped on the input box. Experimental. See [docs/web.md](docs/web.md) (#1014).

### Changed

- `/new` (and New conversation in `reika web`) keeps the model you are on instead of switching back
  to the default profile. It still resets the conversation, tokens and mode, and `REIKA_MODE_MODELS`
  applies over the kept model again (#1033).

## [0.12.0] - 2026-11-17

### Changed

- `pnpm run install:global` now installs a copy of the checkout instead of a link to it. A linked
  install showed the version of whatever branch was checked out and ran whatever was last built, so
  switching branches or building elsewhere silently changed the installed `reika`. Run
  `pnpm run reinstall:global` to pick up new changes (#956).
- A turn stopped with ctrl-c now closes with `■ Interrupted after 4s` instead of `Worked for`,
  and no longer prints `(aborted)` under the reply as if it were text the model wrote (#1063).
- The TUI's conversation logic (turns, the queue, approvals, commands, auto-save) moved out of
  the UI into a controller that other front ends can drive. Nothing is meant to behave
  differently; if something does, please open an issue (#1064).
- The ↑ input history keeps the last 500 prompts of a session (#1064).

### Fixed

- The PR badge in the status bar now follows `/cd` instead of staying on the directory reika was
  started in (#1064).
- A command that takes 150–300ms no longer flashes its `↳ Running…` row for a few frames: the row
  now waits 300ms instead of 150ms, which covers most of the sandbox and diff overhead every
  `bash` call pays. A fast command's streamed output also waits with the row instead of forcing it
  up, so a command that prints and returns at once paints only its result (#1062).
- `reika -p --json` piped into another program (`| jq`, a harness capturing stdout) no longer
  cuts off at 64 KiB on macOS. The process exited before the output reached the pipe; it now waits
  for it, up to five seconds (#1061).
- The TUI now shortens home paths to `~/…`, and hides your name, handle and email under `/anon`, in
  assistant replies, Thinking, compaction notes, diffs, the plan checklist, queued prompts and the
  approval, question and confirm dialogs. An approval still shows any secret in full, since you
  must see what you approve. Paths also stay project-relative after a `/cd` (#1035).
- A prompt sent while another was still being prepared (a pasted link being fetched, or its
  question open) was dropped without a trace. It is now queued and runs after the first (#994).
- A loop-break recovery and the end of a shell-mode run no longer draw their text twice for one
  frame, once still streaming and once committed (#986).
- With two or more prompts queued behind a running turn, the second could be dropped without a
  trace when the first replayed. Each queued prompt now waits until the one before it has been
  submitted (#960).
- A queued prompt with a pasted image no longer shows its `[Image N]` marker twice when it runs,
  and an image whose marker was deleted before Enter is no longer sent with the queued prompt
  (#960).

## [0.11.0] - 2026-11-12

### Changed

- The package now ships as a bundle with its dependencies built in, so an install downloads about
  6 MB instead of about 61 MB and the TUI starts faster. Their license texts are in
  `dist/THIRD_PARTY_LICENSES.txt` (#942).
- The input box and status bar now stay on the terminal's bottom rows instead of moving with the
  length of what is streaming above them. A new session opens with the input at the bottom and
  blank space above it until output fills in. `REIKA_INPUT_FLOOR=0` restores the old layout (#943).

### Fixed

- A tool call that finishes almost immediately no longer flickers. Its `↳ Running…` row appeared
  and was replaced by the result within two or three frames, which read as a screen repaint rather
  than as a wait; the row is now drawn only once the call has been running for 150ms, so a fast
  `read`, `edit` or `grep` paints only its result. Slow calls show the row exactly as before
  (#951, #952).
- The status bar no longer flickers on a narrow pane, where it wraps onto several rows. A round's
  timer and the live token counts change the bar's width every second, and re-fitting it from
  scratch let a row come and go with them, moving the input box and the streaming reply above it. It
  now keeps the row it has until the bar has genuinely outgrown it (#948).
- The status bar also keeps a row for ten seconds after the chip that needed it goes away, and no
  longer moves a chip up a line and back when the line above briefly has room (#953).
- During a compaction note on a local engine, the `Processing context` label could reach 100% and
  stay there for the whole note. It now gives way to `Writing compaction note` as soon as the note
  starts (#946).

## [0.10.0] - 2026-11-08

### Added

- While a local llama.cpp prefills a long prompt, the busy indicator now shows how far along it is
  and about how long is left, such as `Processing context 41% · ~30s left`, instead of looking like a
  hang (#913, #915, #919).
- `reika -p` ends with a line on stderr naming the model, tokens, time and saved session (#923).
- The status bar's token counts and tok/s now move during a request instead of at its end. On
  llama.cpp they are the engine's own numbers; elsewhere they are estimates, marked `~` until the
  real count arrives (#929).

### Changed

- An edit whose `old_string` already matches the file exactly no longer waits for a read first, so a
  model doesn't spend a round re-reading text it already has. Shorter or inexact edits to a file the
  model hasn't read are still held back once. `REIKA_READ_FIRST_EXACT=0` restores the old behavior
  (#933).

### Fixed

- Sandboxed `git` commands no longer keep network access when the classifier cannot read the options
  git will get: an unlisted subcommand, arguments from `xargs`, a shell variable, glob or brace
  expansion, or a `--` used as an option's value. Commands that fetch, pull, clone or push keep it
  (#910, #939).
- When the model answers a compaction note request with a tool call or nothing at all, a line now
  says it is being asked again, so the set-aside attempt no longer reads as a broken note (#937).
- While a reply or compaction note streams, a line followed by a bullet no longer flashes as a bold
  heading for a moment before the bullet's text arrives (#934).
- Code blocks keep their colors when they wrap on a narrow pane and stay inside their column under a
  list, a quote or a subagent's indent. A long code block also stays highlighted while it streams
  (#930).
- While inspection is paused to break a loop, a plain `echo` or `pwd` now runs instead of being
  refused, so a model checking its shell no longer concludes the shell is broken (#924).
- The message a model gets when a read is refused during a pause no longer makes claims that are not
  always true, and it says the pause is deliberate (#926).
- `/issue` and `/review` keep a longer issue or PR in context, so a small window no longer drops it
  at the first shrink. The model is also told on that same request when earlier output was dropped
  (#917).
- A model that stops with no reply is now asked once to continue, and a `warn` line says so, instead
  of the turn ending silently and looking like an abort (#917).
- A long session no longer loses your current request in a fold: the recap could keep the previous
  task under a header calling it the current one (#918).
- Quitting Reika now closes the Chrome it started for web search, instead of leaving it running and
  holding memory. A `reika -p` run left it behind every time (#921).
- `reika -p` no longer reports a stopped turn as a success. When Reika ends a turn itself (a model
  stuck in a loop, the round limit) the run exits 2 and says why on stderr, instead of printing that
  report as the reply and exiting 0 (#923).
- `reika -p` no longer prints text from an earlier round as the answer when the turn ended with no
  reply. It exits 1 and says so (#923).
- `reika -p` now warns when the context window leaves too little room to work in, as the TUI does (#923).
- Escape sequences in a model's reply no longer reach your terminal from `reika -p` or its `-i`
  menus. Output to a pipe keeps the model's exact bytes (#923).

## [0.9.0] - 2026-11-04

### Changed

- When Reika pauses a looping model's reads, the pause now lasts four rounds instead of five (#927).
- The status bar's PR chip now says when the PR is a draft, and stays up marked `merged` after the
  PR lands instead of disappearing, so a finished branch no longer looks like one with no PR
  (#905).

### Fixed

- A `git` command whose program-running option was spelled as a one-letter abbreviation
  (`git ls-remote --u=./x.sh`) no longer keeps the sandbox's network allow. `git send-email` now
  prompts like `git push`, and keeps no network without that approval (#909).
- Token totals now count a round cut short by the reasoning limit, a loop abort or ctrl-c, from
  what streamed before the cut. Such a total is an estimate, shown with `~` in the status bar,
  `/tokens` and the exit summary, and recorded in the saved session header (#908).
- A compaction note no longer drops a row when it finishes streaming, which left an extra blank line
  above it (#903).
- A long session resumed on a smaller context window no longer sends the whole conversation to the
  model for a compaction note it could not fit, before folding without one (#902).
- The terminal UI runs on React's production build, so resuming a long session and drawing replies
  take less time and CPU (#901).
- A turn that had already recovered from one failed edit no longer stops on the first attempt at a
  second, unrelated one. When the stop does fire on an edit whose target is in the file but one
  line differs, it names that line instead of saying the code may not exist (#891).
- Inline code in a reply keeps its color when it wraps onto more than one line; it used to fall back
  to plain text from the second line on. A loop stop names the files it changed as inline code
  relative to the project, not as full absolute paths (#893).
- Reika no longer freezes for several seconds when a long session sheds old tool output, which
  happened most on the first prompt after `/resume`-ing a long session (#895).
- The input box no longer jumps up when Reika stops a reasoning loop or retries a compaction note.
  The cut-off thought now stays on screen above the notice instead of vanishing (#896).
- The input box no longer jumps up when you answer an approval prompt. The prompt collapses into
  the command you approved and its output streams in under it; a command that prints nothing lets
  the space slide away instead of leaving it blank (#897).
- The input box no longer jumps up when you answer a question Reika asked, and the answer line no
  longer pushes it back down. The model's next thinking fills the space the question took (#898).
- Moving through the `/resume` list no longer slows down in a project with hundreds of saved
  sessions (#899).
- Long replies and resumed sessions draw faster: `/resume` on a 320-message session spends about a
  fifth less time drawing it (#900).

## [0.8.0] - 2026-10-31

### Added

- `/resume` in chat mode lists only chats, and every `/resume` list tags a session holding a chat
  with `chat`. `/resume all` lists every session in any mode. Sessions saved before this release
  are not tagged and appear only under `/resume all`. Resuming a session that holds only a chat
  switches to chat mode, and resuming one with no chat from chat mode switches to agent mode, so
  its messages are on screen. (#879)
- `reika -p -i` (`--interactive`) asks approvals, model questions and the skill and pasted-link
  confirms on the terminal as numbered menus, instead of declining them. A headless run can now
  reproduce a TUI session that hits a dialog without switching approvals off (#876).
- Headless runs (`reika -p`) are auto-saved like TUI sessions, so `/resume` lists them.
  `REIKA_AUTOSAVE=0` turns it off. (#878)

### Changed

- When Reika pauses reading and searching to break a loop, the paused tools now stay in the tool
  list and are refused when called, rather than being removed. Removing them made a local server
  re-process the whole prompt, both when the pause started and when it ended. On a 24B local model
  this cut prompt processing per round by about a third. `REIKA_WITHDRAW_KEEP_TOOLS=0` restores the
  old behaviour. (#870)

- Asked about its past sessions, the model is now told both places they live: auto-saved sessions
  under `~/.config/reika/history/projects/`, one subdirectory per project, and `/save` transcripts at
  `~/.config/reika/history/`. Told only the second, it often listed the `/save` files and never found
  the auto-saved ones, which are most of them. (#865)

- Skills kept for other coding agents load from where they already are: `~/.agents/skills/`, and a
  project's `.agents/skills/` and `.claude/skills/`. Reika's own skill directories still win on a
  name collision, and `/skills` labels each skill with the directory it came from. To use skills from
  `~/.claude/skills/`, link that directory to `~/.agents/skills/`. (#863)

- A directory skill that carries supporting files (`scripts/`, reference docs) now tells the model
  where those files are. The body opens with the skill's directory and a list of the file names, and
  a reference to one of those files (`scripts/extract.py`) is rewritten to its full path, so it
  resolves to the skill rather than to your project. Skill folders from other harnesses work
  unchanged. Reika still never runs a script itself: the model runs it
  through `bash`, behind the usual approval prompt and sandbox. (#862)

- An MCP server that exits mid-session is started again on its next call instead of staying dead
  until Reika restarts. The call it died during still fails and is not retried. A server that keeps
  exiting is given up on after three restarts, and `/mcp` says so. (#860)

### Fixed

- A `/save` made in chat mode resumes as a chat. The file carried no chat marker, so `/resume` read
  it as an agent session and put the chat into agent history — and, since a one-sided session opens
  on its side, switched to agent mode. A file with no marker whose prompts were all sent in chat
  mode is now read as the chat side, so the saves made before this fix open correctly too. (#881)
- `/resume` in chat mode lists a `/save` made in chat mode, falling back to those saves when the
  project has no chats, as it does for every session outside chat mode. Saves made before this fix
  are listed too. (#887)

- On a narrow pane, where the status bar wraps onto several rows, a streaming reply no longer
  clears the terminal's scrollback on every update (iTerm2's "attempted to clear scrollback"
  warning) or snaps the view back to the top. The rows the wrapped status bar takes are now kept
  free of the live output. (#874)

- The debug log now records what each request's prefill actually cost where the server reports it:
  the `round=` line adds the provider's cached-token count, plus llama.cpp's `prompt_n`,
  `prompt_ms` and `cache_n`, and an `endpoint` line names the model and host at session start and on
  every `/model` switch, so saved logs can be split by model. (#869)

- A program fed to an interpreter on stdin (`python3 <<'PY'`, `python3 - <<'PY'`, and the same for
  `node`, `ruby` and `perl`) is now read for the commands it hands to a shell, so a pasted script
  that runs `os.system("pkill node")`, `subprocess.run(["git", "push"])`,
  `execFileSync("git", ["push"])` or Ruby/Perl's `system("git", "push")` prompts before it runs.
  Nothing reads the whole body as a command: only the string or argv a shell-out call is handed, so
  `print("x; pkill y")` stays quiet — the #699 false positive — and a command built at runtime
  (`os.system(CMD)`) is still not seen. Replayed over 10,389 saved commands against `main`: 0 lost a
  label, 6 gained one, all from the sessions that built this — probes, and `python3 -` scripts
  editing source that quotes a shell-out call in a Python string. (#750, #866)

- `/resume` no longer freezes its spinner while a long session loads. The resumed scrollback was
  drawn in one pass, which held the screen still until all of it was on it; it now lands a slice at
  a time with the spinner moving in between. A prompt typed during the load waits in the box until
  the session is in. (#859)

- A comment in a diff keeps its color. When it wrapped, its continuation rows dropped to the
  terminal's default text color, and on a line with a changed word highlighted, the text after that
  word lost the comment color even on the first row. A changed word's own highlight was also lost
  on a wrap, and the approval dialog's command preview wrapped with the same fault. (#858)
- A fetch or an install behind a wrapper's own words is no longer missed: `timeout 5 curl …`,
  `nice curl …`, `timeout -s KILL 30 make install`. The approval gate reads the verb in verb
  position, but it did not know the words a carrier takes for itself — `timeout`'s duration,
  `nice -n 10`, their flags — so the verb behind them never reached the place it looks in and,
  under `safe`, ran with no prompt at all. Carriers now come off one table, shared with plan
  mode's read-only gate and the sandbox's network reader, so `nice cat …` is admitted as the read
  it is and `nice gh pr view …` keeps its network. (#853)
- An approval or `ask_user` popup in a narrow pane no longer wipes the terminal's scrollback
  (iTerm2's "a control sequence attempted to clear scrollback history"). The dialog counted its own
  rows as one line each, so on a narrow pane the subject, the warnings, the option labels and the
  keyboard hint wrapped it past the height the preview had been sized against, and Ink repainted the
  whole terminal. It now measures those rows at the pane's width, and on a pane too short for
  everything gives up the hint before the preview. (#855)
- `ask_user`'s option list no longer pushes the dialog past a short, narrow pane. When the option
  labels alone need more rows than the pane leaves — a tmux or an iTerm quarter split, say — the
  list is windowed around the selected row with `↑ N more` / `↓ N more` markers, instead of drawing
  every option into a frame as tall as the viewport. Option numbers stay the list's own, so the 1-9
  keys still jump to the row they name, and the "Something else — type your own answer" row always
  shows. (#856)

## [0.7.0] - 2026-10-27

### Changed

- `install` copying files into place — `install -m 644 a b`, or the same behind `sudo` — is labelled
  "File install (copies into place)" instead of "Install command (fetches and runs third-party
  code)". It still asks before running, since writing into `/etc` under `sudo` is exactly what the
  gate is for; the label just says what the command does. `make install`, `conda install numpy` and
  the rest keep the install label, because there `install` is an argument to something else. (#843)
- On a local model server, reika now starts the compaction note for the model instead of only
  asking for one. Small models such as LFM2.5 kept calling tools when asked to write the note, so
  the note fell back to their reasoning; a started note they finish. A tool call the model adds
  after a written note is dropped and the note kept. `REIKA_NOTE_PREFILL=0` turns it off. (#818)

### Added

- `/search <query>` searches the web without waiting for the model to decide to. The command sends
  one search's instructions with your query, so a model that would otherwise answer from memory runs
  the search and answers from its results. It needs a search provider — without one, or in a session
  with no route out, it says which setting is missing instead of spending a turn — and it refuses in
  shell and minimal mode, whose tool lists carry no web tools. The name is `/search`, not
  `/web-search`: it shares it with the tool it invokes. (#844)
- `AGENT.md` is read as an instructions file when there is no `AGENTS.md`, ahead of `CLAUDE.md`. Some
  repos use that older spelling, and reika loaded no instructions for them. (#814)

### Fixed

- A command named after a `$(…)` inside a quoted value is read again, so
  `FOO="$(date) a b c" make install` asks before installing. The gate splits a command at its
  substitutions to see what runs inside them, and the value's own words then pushed the command
  past the position it looks in: that install, and a `curl`, `ssh` or `eval` in the same place,
  ran with no warning at all. (#843)
- An install or a fetch behind a wrapper option spelled long or bundled is no longer hidden by
  it: `sudo --user me curl …`, `sudo -iu me make install`, `env --chdir /tmp make install`.
  `env -S "curl …"` (also `env -iS …` and `env -S'…'`) runs its value as a command line, and
  that value is now read as one. (#843)
- The note a local model writes before the context is compacted no longer carries the model's plan
  for what to do next. Small models such as LFM2.5 kept writing "Let me run the tests now:" and
  sometimes pages of planning after the note, which then stood in for its findings; the note now
  ends where that starts, and the stream stops there too. (#840)
- Thinking models whose chat template hides earlier reasoning behind Reika's per-round note — on
  Ollama or mlx-vlm, or with a template that has no `preserve_thinking` switch, such as Mellum2.1
  Thinking, Ornith 1.5 or Gemma 4 E4B — no longer lose sight of their own reasoning once the context
  starts shrinking. Reika checks with a few tiny requests before the first turn and moves the note
  onto the last tool result where needed. On LFM2.5 with the switch ignored, the model went from
  re-deriving its analysis in two thirds of rounds to about one in ten. `REIKA_NOTE_SLOT` overrides
  the choice. (#834, #837, #838)
- A turn that reika stopped itself — after the model kept looping, or at the turn limit — now says
  when its edits introduced type errors, naming the first ones. Before, the stop only said the edits
  were saved, even when they no longer compiled. (#831, #835)
- An edit made right after the model read the file with `cat`, `head` or `sed -n` is no longer held
  back with "read the file first". Models that read through the shell lost a step on nearly every
  file, and one rewrote a whole file from memory when the read it was told to make was then
  refused. (#826)
- A very large message (a big paste, `@`-mention or skill) on a small context window no longer
  fails the turn with `Cannot read properties of undefined (reading 'role')` when reika compacts.
  The message is kept and the conversation before it is compacted. (#823)
- While a local model writes its compaction note, reika no longer briefly shows the model's
  next-step thinking and a tool call after the note. They were never part of the saved note, but
  seeing them stream and then disappear made it look like a hidden tool call. (#820)
- Writing a compaction note no longer reprocesses the whole prompt when reika pauses or resumes
  file reading on the same step. The note request now offers the same tools as the request before
  it, so on a local server it costs seconds instead of minutes (about 27k tokens on one 32k run).
  (#817)
- When a model tries to call a tool while writing its compaction note, reika now tells it the call
  was not run and asks again, instead of repeating the same request. Small local models that kept
  calling tools there wrote a thin note, or none. (#815)
- Reading a file with `read` after looking at it through the shell no longer counts as a repeated
  read. reika asks for exactly that before an edit, and counting it could pause a model's file
  reading on its next step. (#813)
- Shell reads written as `cd <project> && cat file` or `head -n 100 file | tail -n 20` now count
  toward reika's re-read loop detection, like a bare `cat` already did. A model that starts every
  command with a `cd` could re-read the same file for hundreds of rounds without reika noticing.
  (#811)
- When reika pauses a model's file reading to break a loop, the pause now lasts until the model
  changes something (or five rounds pass) instead of lifting after one round. It used to switch on
  and off every other round, and on a local server each switch reprocessed the whole prompt: in one
  long run that was about half of all prefill time. (#809)
- A request the server rejects (a 400, 401, 403 or 404) is no longer sent three times. Only timeouts,
  rate limits and server errors were meant to be retried, but a rejection was retried as if the
  connection had dropped. A wrong API key or model name now reports at once, and a server that
  rejects an optional field sees the request without it on the second try, not the fourth. (#807)
- A model that re-reads the same file through the shell (`cat`, `head`, `tail`, `sed -n '1,120p'`)
  instead of the read tool is now caught by the loop detector. Only the read tool counted, so a model
  that read mostly through the shell could re-read one unchanged file for over a hundred rounds and
  never be told to stop and act. (#805)
- Thinking models whose template hides earlier reasoning (LFM2.5, Qwen3.6) no longer forget their own
  work once a long turn starts shedding context. Reika's per-round notes arrive as a user message,
  and those templates drop every `<think>` before the newest one, so the model kept re-deriving what
  it had already worked out. Requests to a local or private server now ask the template to keep it
  (`chat_template_kwargs: {"preserve_thinking": true}`), and a server that rejects the field gets one
  retry without it. (#803)
- A compaction note is no longer just a line like "Let me examine `_net.ts`:". When the model
  answered the note request by calling a tool anyway, the words before the call were kept as the note
  and its actual findings, written in its reasoning, were dropped. A reply that calls a tool now gets
  the retry, and if that also calls one, the note comes from the longer reasoning. (#800)

## [0.6.0] - 2026-10-23

### Added

- The approval prompt has a fourth row, **Decline, and say what to do instead**. It opens the input box
  for a reason, and the model gets that reason as a message from you instead of a bare "declined by
  user", which small models often answer by trying the same call again.

### Fixed

- Web search through Chrome no longer reports a result's date ("May 8, 2026", "3 days ago") as its
  title. Brave puts the date last on some results, and the extractor took the last line.
- Web search through Chrome on macOS no longer pulls focus to the search browser. Its launch and
  every search's tab used to activate it. A bot check still brings its window to the front.
- The Chrome search browser on macOS quits from the Dock again. The focus fix above had launched it
  in a mode where Chrome ignores Quit; it now launches hidden instead, which keeps focus just as well.
- The input box no longer jumps up when a long-running command finishes. Its live output now shows
  the same last 10 lines the finished result does, instead of growing to fill the screen and then
  shrinking back.
- The gate's generic install fallback no longer prints an Install command dialog for a read or for a
  filename. `LANG=C grep -rn install src` is a grep, and the test that skips reads like it ran on the
  raw segment, so it saw the assignment and not the `grep` behind it, and grep's own argument read as
  a verb. `cp -r "build install" dist` is a copy, and the whitespace reading kept for an unterminated
  quote ran on every segment, so it cut that quoted argument at a space inside it and found a verb
  there too. The lead is now tested after the verb-prefix strip, which also brings a deep verb back
  into reach (`env A=1 sudo time conda install numpy` and `cat=1 make install` prompt where they did
  not), and the whitespace reading answers only where a quote really was dropped, and only for a verb
  after it, so the unterminated `make CFLAGS="-O2 install` still prompts while
  `mv "old install" new # it's fine` does not. The strip now skips a wrapper's own options as well
  (`sudo -u me grep …`, `env -i`, `time -p`, `nohup --`), so those reads stop prompting and
  `sudo -u me curl …` gets the network label it was missing; `command -v x` runs nothing and gets no
  label. What that gives up is an install carried inside a CLOSED quoted value —
  `A="make install" bash -c "$A"` is one expansion from running — and telling it from the false
  positive means expanding it, which is the shell's job and not the gate's (#757).

### Contributors

- @xiaoyu607: Simplified Chinese translations of the pre-install pages and the localized docs site (#700)
- @zlc-131: Simplified Chinese translation of the support page (#784)

## [0.5.0] - 2026-10-19

### Changed

- `REIKA_DEBUG=1` now writes one log per session to `~/.config/reika/logs/`, named after the
  session's auto-save, instead of overwriting `~/reika-debug.log` at each launch, so the log of a
  session nobody planned to debug is still there afterwards. `logs/latest.log` points at the current
  one. Logs are kept for 14 days or 50MB, whichever comes first. `REIKA_DEBUG_FILE` still names one
  file that accumulates across runs.
- `REIKA_BASE_URL` now defaults to `http://localhost:9931/v1`, following llama-server's new default
  port in llama.cpp v0.7.0. A llama-server older than that, or one in llama.cpp's Docker images,
  still listens on 8080: set `REIKA_BASE_URL=http://localhost:8080/v1` for it. A refused connection
  at the default now says so instead of a bare `fetch failed`.

### Fixed

- Commands run in shell mode now reach the model, as the docs said they did: the next prompt carries
  each command, its exit status and the end of its output, sized to the context window (about 1KB a
  run on 16k, up to 4KB), with cut output saved to a file the model can read. They were shown in the
  scrollback only, so asking about a failed run sent the model to run it again.
- A reply that opens by copying reika's continuation marker
  (`[reika: N chars of your earlier reasoning trimmed …]`), or a made-up `[tool result …]` stub in
  the same voice, no longer shows those lines as the answer in scrollback or `/save`. Only lines at
  the head of the reply are dropped, and the model's own history is unchanged (#745).
- A heredoc body the shell only pastes is no longer read as commands by the approval gate's
  verb-position scan, so `python3 - <<'EOF'` with `print("x; curl y")` inside the script no longer
  prompts as a network request — nor does a `node` script, a heredoc written to a file, or prose in
  a commit message. Those labels were an accident of the quote mask: each cost a dialog
  recommending a command nobody was asking to run, and, once approved, ran the command outside the
  sandbox. A body the shell still expands (`<<EOF`, `<<\EOF`) or hands to a shell as its program
  (`bash -s <<'EOF'`, `cat <<'EOF' | sh`) is unchanged, as is the half of the scan that matches the
  whole command rather than each segment, so an `rm -rf` written into a script still prompts (#699).
  Three edges hold the same line: `cat <<'EOF';` does not re-read the body's first line as a
  command, the terminator of an empty body (`cat <<'curl'` / `curl`) is not a command either, and a
  shell reader spelled so the name lookup cannot see it (`cat <<'EOF' | $SHELL`, `| s\h`) keeps its
  body in the scan instead of hiding it.
- The gate's generic install fallback had the same blind spot one function over, and it is gone the
  same way: `python3 - <<'EOF'` with `print("x; make install")` inside the script no longer prompts
  as an install command — a dialog for a script that runs no shell, and an unsandboxed run once
  approved. Both per-segment readers now split a command in one place, on the separators the shell
  itself reads: a separator inside quotes no longer cuts a command short, so
  `FOO="a;b" make install` and `make CFLAGS="-DFOO(x)=x" install` prompt as installs; a
  `\`-continued line is one command; a `$(…)` or backtick inside single quotes
  (`grep -n '$(make install)'`) is text, while one inside double quotes is still read as the
  command it runs. A body a shell actually runs
  (`bash <<'EOF'` with `make install` in it) still reports, and so does a real install the old
  split missed because it sat on its own line of a multi-line command (#749).
- Those same two readers mis-read a quoted word, which hid the verb the other way: under the default
  `safe` mode, `make CFLAGS="-O2 -g -Wall" install`, `FOO="a b" curl https://example.com` and
  `FOO='a b' pkill node` ran with no prompt at all. The space inside the value was a word boundary,
  so the install fell past the three leading words the generic fallback counts and the command after
  the assignment fell out of the anchored verbs' reach. Each reader now also reads the shell's own
  words, where a quoted value is one token whatever it holds — `make DESTDIR="/tmp/a b" install`
  prompts, and so does `make "install"`, because quoting a target does not stop it installing.
  A value the shell builds from pieces (`FOO=pre"a b"`, `$'a b'`, `a\ b`) is one word too, and the
  `VAR=value` operands of a make line no longer count against the verb's position. The
  whitespace reading stays beside it rather than being replaced: an unterminated quote splits its run
  and can push the verb past that budget, and the fragment a blind strip leaves behind is where a
  command one expansion away is still visible (`A="x pkill node" bash -c "$A"`), so quoting can add a
  label and never cost one. Replayed against `main` over the saved session history: no label moved
  in either direction, because none of its 7,723 distinct calls puts a verb behind a quoted value —
  the eleven that come closest carry it inside a heredoc body the shell only pastes (#752).

### Security

- Plan mode's read-only `bash` and the sandbox's network allow for `git`/`gh` now read a command's
  arguments with the shell's own quoting rules — backslash escapes, escaped quotes and `$'…'` —
  where before a flag spelled through them could go unrecognized by the allowlist. Replayed over the
  saved session history (7,745 distinct commands), no decision changed.

## [0.4.0] - 2026-10-15

### Changed

- The process is named `reika` rather than `node`, so a session is identifiable in `ps`, `top` and
  Activity Monitor, and `pgrep reika`/`pkill reika` find it.
- `reika -p` takes `--profile <name>`, so a headless run can use a profile the TUI would resume
  without exporting `REIKA_MODEL` first. The named profile wins over a `REIKA_MODEL` given at launch
  and over the model a mode lists in `REIKA_MODE_MODELS`, because it is the user naming it outright;
  names match case-insensitively, and a name no profile defines prints a notice listing the defined
  ones and runs on the profile the flag would not have changed (#710). `--profile` without `-p` is
  an error, since the TUI does not read it.
- A headless turn that fails names the profile and the base URL it was using, instead of only the
  throw's own message: `reika: turn failed (profile "<name>" at <baseURL>): <error>`, where a route
  that could not be reached used to print `reika: fetch failed` and nothing more (#710).
- `/review` may read one more issue when the linked issue does not state the requirement itself —
  its body only points elsewhere ("see #179", "follow-up to #185") or is too short to say what is
  wanted. It fetches that one issue's title and body once and goes no further; before, it was told
  never to follow an issue's references, so a pointer-only issue left the review without its
  requirement.

### Security

- The post-edit typecheck gate runs its `tsc --noEmit` through the sandbox wrapper, so the project's
  own `node_modules/.bin/tsc` runs under the same confinement as a model-run shell command instead
  of outside it. The binary sits in the directory a sandboxed command may write, so a sandboxed
  command could have replaced it before the harness ran it; it no longer can. When the sandbox is
  unavailable, or switched off with `REIKA_SANDBOX=0`, the gate spawns tsc directly as before. A
  wrapper that refuses at spawn time, or a tsc the shell cannot execute, is detected rather than read
  as a clean check, and turns the gate off for that turn instead of retrying unsandboxed: the refusal
  is read from tsc's own output, so a planted binary could otherwise fake one to get the unconfined
  run (#708).
- A shell command can no longer fake a sandbox failure to get itself re-run unsandboxed. A sandbox
  profile that fails to load was detected from the command's own output and retried with no
  confinement, so `echo 'sandbox-exec: x' >&2; exit 65`, or any script shaped like it, got a second
  run that could write outside the project and reach the network. The profile is now checked once
  per project before any command runs, and a command is never re-run; a profile that really fails to
  load still runs commands unsandboxed, with the same warning (#738).

## [0.3.0] - 2026-10-12

### Changed

- Default `REIKA_MAX_TURNS` raised from 200 to 400 and `REIKA_SUBAGENT_MAX_TURNS` from 8 to 10.
  The loop detectors stop a stuck turn; the turn cap is only a backstop for what they miss, and
  200 could end a healthy long turn on a fast endpoint. Headless runs, where the cap is the only
  stop, can run up to twice as long before it fires. A `.env` copied from an earlier
  `.env.example` still pins the subagent value at 8.
- `.env.example` leaves every optional key commented out. Copied into a project `.env`, its empty
  lines hid the same keys set in `~/.config/reika/.env` and triggered the "Ignored … from ./.env"
  startup notice.

### Fixed

- The "No context window known" warning for a hosted model now says why: models.dev had no entry
  for the profile's base URL (or listed the URL but not the model), which other base URLs it lists
  on the same host, and which profile keys to set (`REIKA_<NAME>_BASE_URL`,
  `REIKA_<NAME>_CONTEXT_WINDOW`). When a provider moved its URL on models.dev, the old warning
  pointed at a local-server setting instead.
- An empty `REIKA_*` line in a project `.env` (`REIKA_SUBAGENT_MODEL=`, as older copies of
  `.env.example` had) no longer hides the value set for that key in `~/.config/reika/.env`, and no
  longer triggers the "Ignored … from ./.env" startup notice.
- A sandbox write-denial is read from the shape a tool prints it in — the shell's
  `/bin/sh: /path: Operation not permitted`, or git's path with no program name in front — not from
  the phrase "Operation not permitted" appearing anywhere in the output. Reading a diff, a log or a
  test fixture that only quotes the error no longer tells you the sandbox refused a write that never
  happened, or offers to turn the sandbox off over it. Text quoting node's or python's mid-line
  shapes can still read as a denial. A denial behind a task runner's line prefix (turbo, `pnpm -r`)
  or indentation is still reported. The refusal lines also stopped saying "outside the working
  directory", which was wrong for a refused `.git/config` or hook (#720).
- A sandbox write-denial is also read from the shapes the #706 refusals print: a path with no
  slash after one of the file verbs (`rm -rf .git` prints `rm: .git: Operation not permitted`, and
  `mv .git .g` prints `mv: rename .git to .g: …`); only those verbs may introduce a slashless
  path, so `docker: connect: operation not permitted` still reads as the network denial it is, and
  git's quoted form `fatal: cannot copy '…' to '…': Operation not permitted` (what `git init`
  prints). Once a run passes the 64KB output cap, the 4KB tail the command chip shows is scanned
  too, so a refusal printed after a long build log is no longer invisible, and a `ps` refusal no
  longer hides a refused write in the same output (`ps aux | grep node; mkdir ~/x` reports both)
  (#723).
- The write-denial check no longer fires on a refusal that is only being quoted behind a colon column
  of its own: `Expected: rm: .git: Operation not permitted` (a failing test's assertion header over
  the value it compared), `+ mkdir: /path: Operation not permitted` (a diff's added or removed line,
  as `gh pr diff` prints one), `AssertionError: /bin/sh: /path: Operation not permitted` (Reika's own
  sandbox tests under a `grep -E "AssertionError|expected"`), at line start or behind a runner's own
  column (`web:build: Expected: …`), or behind a bare `Error: ` header. A runner's own column still
  counts — turbo's `web:build: `, pnpm -r's `packages/web build: `, a `[0] ` job number, concurrently's
  `name | `, indentation, and a go error chain — so a denial behind one is still reported; any other
  column shape now costs a footer rather than producing one for a write that never happened (#726).

### Security

- The sandbox refuses writes to git's `config` and `hooks`, and to the files that decide which
  config git reads (anything named `.git`, `commondir`, `gitdir`), wherever they are — matched by
  name, so renaming or repointing `.git` does not get around it. Both name programs something else
  runs: `core.fsmonitor` was run by Reika's own unsandboxed `git status` after every shell command,
  and a hook is run by your next commit. Reika's own git calls now pass `-c core.fsmonitor=false`
  and `-c core.hooksPath=/dev/null`, switch off any filter driver the repo's own config defines, and
  skip submodules, so a repo's config or hooks cannot make it run a program either way; drivers
  from your global config, such as Git LFS, still apply to the diffs it draws, but LFS never
  downloads a missing object for one (#706). Deleting a nested repo still works; the project's own `.git` cannot be deleted or renamed.
  The `write`/`edit` tools now gate the same paths through the approval dialog instead of landing
  silently (below).
- The cost, and it is wider than a refused `git config`: `git init`, `git clone`,
  `git submodule add` and `git worktree add` write these paths, so creating a repository — in any
  directory, temp included — is now a command you run instead of the model, and a test suite that
  creates repos in a temp dir fails when the model runs it. Everything else in `.git` — `add`,
  `commit`, `checkout`, `stash`, `fetch`, the index lock — is unchanged.
- The `write`/`edit` tools gate the same paths the sandbox refuses for shell commands: writing to a
  repo's `config` or `hooks` (or to the files that decide which config git reads) raises the same
  warning in the approval dialog an out-of-project write does, so under `safe` it cannot be
  auto-approved silently — an approved write still lands, and with approvals bypassed it is refused
  outright. Writing a hook or a `core.fsmonitor` through a file tool now needs the same deliberate
  user approval a sandboxed command would have, instead of landing with nothing to clear (#719).

## [0.2.0] - 2026-10-10

### Security

- A `.env` in the working directory can no longer change sandbox, approval, endpoint, API key or
  MCP settings, or set non-Reika environment variables. Only `REIKA_*` keys are read from it, and
  Reika warns at startup about any security-relevant key it ignored. Set those in your shell or
  `~/.config/reika/.env`.

## [0.1.2] - 2026-10-09

### Fixed

- Ctrl-C in the `ask_user` dialog's free-text answer field returns to the options instead of
  aborting the turn, and backing out discards what was typed there rather than leaving it in the
  prompt box to be sent by a stray Enter (#651).
- The sandbox and the dangerous-command scan read shell quoting and heredocs with a lexer that
  follows `/bin/sh`, closing cases where an escaped quote, a `$'…'` string or an unusual heredoc
  delimiter hid a second command from the approval prompt or the network rule (#685, #695).
- Git's global options are read fail-closed, and subcommand options that run a program
  (`--upload-pack`, `clone --template`/`-c`, `rebase -x`, …) no longer keep the sandbox's network
  allow. A subcommand's own `-c` (`git grep -c`, `git log -c`) no longer costs the call its network
  (#684).

### Changed

- The slash-command menu shows a down arrow when it has more entries than fit.

## [0.1.1] - 2026-10-06

### Fixed

- The user message bubble wraps by terminal cells rather than code units, so prompts with CJK,
  emoji or other wide characters no longer overflow or misalign (#689).
- `/help` lists `/plan`, `/approvals` and `/skills`.

## [0.1.0] - 2026-10-04

First public release, on npm as `@alexwkleung/reika` and on Homebrew as `alexwkleung/tap/reika`.
