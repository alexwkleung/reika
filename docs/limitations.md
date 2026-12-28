# Limitations

[← README](../README.md)

Reika doesn't make a small model smarter. What it can do is keep the context in order, catch the
ways a model goes wrong, and end a failing turn honestly instead of letting it run for an hour. This
page is about what's left once that's done: where a model still struggles, and what helps.

The numbers here come from our own runs and are linked to them. They describe those runs, not every
model or task.

## A small model on a big task

The most common way a run goes wrong is a task that needs more files in view at once than the
context window holds. The model reads, the window fills, older output is dropped, and it reads the
same files again to get back to where it was. You see it as:

- the same files read over and over, often through `cat` or `sed`;
- calls that come back as
  `read paused — make the edit with what you have, or call ask_user and say what is missing`: Reika
  has spotted the repetition and paused reading for a few rounds;
- a turn that ends with the model saying it's stopping rather than guess, because it no longer has
  the exact text it would need to edit.

Reika keeps this bounded: you get a stop with a report of what was done and what's blocking, not an
endless loop or an edit written from memory. It can't make the work fit. In one run of a multi-file
refactor on a 32k window, inkling-2-mini fetched one 400-line file about 30 times.

**The model matters more than the window.** On the same task, window and build, the hosted
deepseek-v4.1-flash trimmed and [folded](context.md#what-happens-as-the-window-fills) its context
one to four times and still finished every run with no failed edits
([runs](https://github.com/alexwkleung/reika/issues/1132#issuecomment-7264925168)). inkling-2-mini,
running locally on a laptop, circled or stopped. Run times aren't comparable between the two; what
differs is whether the work got done. Reika's context handling can make a 32k window feel larger,
but only for a model that can keep a plan in mind and work from notes instead of re-reading. A small
model isn't ruled out by its size; what decides it is how well it works once context starts being
dropped.

What helps, in rough order:

1. **Plan first.** [Vibe](usage.md#vibe) and [plan](usage.md#plan) mode have the model write a plan,
   then work through it step by step instead of holding the whole task at once. On that
   refactor at 32k, inkling-2-mini made edits in 3 of 3 vibe runs and 1 of 3 agent runs
   ([#1136](https://github.com/alexwkleung/reika/issues/1136)). To stay in agent mode,
   `REIKA_TRIGGERED_PLAN=1` (experimental, off by default; see
   [Configuration](configuration.md#loop-breaking-and-context-management)) asks for that plan
   partway through instead: after six distinct files are read with no change once the context is at
   least half way to compaction, or at the first trim, whichever comes first. In our runs
   inkling-2-mini then made a change in 6 of 6 runs against 2 of 3 without it, never stopped at
   the first pause, and twice got past the first step
   ([runs](https://github.com/alexwkleung/reika/pull/1141#issuecomment-7326141894)). It doesn't
   make the model faster, and the comparison is small; more runs are tracked in
   [#1155](https://github.com/alexwkleung/reika/issues/1155).
2. **Smaller tasks.** One file or one change per prompt fits where a whole feature doesn't.
3. **A larger window**, if the machine can hold one: start the model server with a bigger context.
   Reika reads the window from a local server, or from the models.dev catalog for a hosted one, so
   there's nothing to set unless neither reports it (see [Context
   management](context.md#the-window-comes-from-the-engine-or-from-you)).

## Results vary from run to run

A local quantized model doesn't give the same answer twice. With the same model, prompt and build,
one run can work for 80 rounds and land edits while the next stops at round 22. Judge a model or a
setting over three or more runs, not one. That's how the measurements on
[Findings](findings.md#how-these-were-measured) are taken, and it's why a single bad run isn't a
reason to give up on a model.

## Editing without the exact text

An `edit` replaces text that has to match the file, apart from small differences in indentation. On
a tight window a small model often no longer has that text in view. Its edits then fail, or it edits
through the shell (`cat >>`, `sed -i`, a Python patch), or it stops rather than guess.

`REIKA_EDIT_POSITION=1` (experimental, off by default; see
[Configuration](configuration.md#loop-breaking-and-context-management)) lets `edit` insert beside a
line it remembers part of, or replace a range checked by a short hash that `read` shows on each
line. In our runs it helped in some cases and not others: inkling-2-mini made its edits through the
edit tool instead of the shell and landed some while reading was paused, but how often a run
succeeded didn't change. A stronger model used it when context was tight, ignored it when it wasn't,
and was never hurt by it
([runs](https://github.com/alexwkleung/reika/issues/1132#issuecomment-7264925168)). The hashes add
about 3% to tool output. It's worth trying with a small model on a tight window, but it isn't a fix.

## Checks that only cover some languages

- **Typecheck after edits** runs only in a project with a `tsconfig.json` and TypeScript installed,
  because that's the one ecosystem with a cheap whole-program checker on hand. In other languages,
  the model's own build or test run is the check.
- **Dependency grounding** (showing the installed type signatures of a package an edit imports, so
  the model doesn't guess its API) covers JavaScript and TypeScript packages installed under
  `node_modules` only.

## Beyond coding

Reika is built for coding first. Research, reading and writing work, with some limits:

- **[Chat mode](usage.md#chat)** suits research and reading. It can search, read pages and PDFs, and
  take files you `@`-mention, with a short prompt and a history kept apart from your coding
  sessions. It can't browse or change files itself; a read-only file view is tracked in
  [#1210](https://github.com/alexwkleung/reika/issues/1210).
- **[Agent mode](usage.md#agent)** has every tool: it can read a folder of notes, write and edit
  drafts, run commands and use [MCP servers](tools.md#mcp-servers), all behind the same
  [approvals](tools.md#approvals). It gives you the most to work with outside coding too. The cost
  is a prompt written for code, which spends some of the window on rules a prose task doesn't need.
- **Web lookups have a per-turn budget**: 30 searches and 30 page reads per message by default, a
  ceiling on a looping model. A longer research pass needs a follow-up message, or a higher
  `REIKA_MAX_SEARCHES_PER_TURN` and `REIKA_MAX_FETCHES_PER_TURN` (see [Configuration](configuration.md#web-tools)).
- **Nothing checks a claim against its source.** The checks Reika runs are about code (files,
  symbols, types). Quotes and facts in a summary are the model's word, and a small model gets them
  wrong more often than it gets an edit wrong, so check them against the page.

## Platform differences

The sandbox, Chrome-based web search and image OCR each work differently or not at all off macOS.
[Platforms](platforms.md#what-differs-by-platform) has the table.

## The sandbox contains, it doesn't hide

The sandbox stops a model's commands from writing outside the project or reaching the network.
Loopback stays open, and so do `git`, `gh`, `glab` and `hf` commands that only read. It doesn't stop them
from reading files: everything under your home directory stays readable, so running Reika from a
broad directory such as `$HOME` keeps writes confined but not your files private. It's protection
against a confused model, not a determined attacker. It's macOS only, and a command that
raised a warning runs outside it once you approve it. The details are under
[Configuration](configuration.md#approvals-sandbox-and-command-bounds).
