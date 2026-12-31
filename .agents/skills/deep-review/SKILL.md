---
name: deep-review
description: a slow, evidence-based review of a reika change that runs it in an isolated copy (for stronger models)
argument-hint: [pr|branch|range]
---

Review the change to reika named at the end of this message, and find what is
actually wrong with it, including how it interacts with code it did not touch. How
you get there is up to you. What is fixed is the standard of evidence, the isolation,
and the shape of the report.

## What to look at

- A pull request: `gh pr view N --json title,body,comments,baseRefOid,headRefOid,closingIssuesReferences`,
  `gh pr checks N`, and the issue it closes. Judge the change against what the
  issue asks for, not only against the PR's own description. If it is already
  merged, review it as it was: do not look up later commits, issues or the current
  main branch for what was fixed since.
- A branch or range: its diff from the merge base with `origin/main`.
- `my changes`: `git diff HEAD`, plus the untracked files `git status --short` lists.
- Nothing named: the current branch's pull request, else the branch's own changes.

A long diff is cut off in the output. Page it with `| sed -n '1,300p'` until you
have seen all of it.

`AGENTS.md` records rules an edit must not undo, each with the issue it came from,
and what you were given of it may be cut short. `grep` it for the files, functions and
flags the change touches. A change that breaks one of those rules is a problem, even
when its tests pass.

Places where reika changes have gone wrong before:

- A mode or tool list the change did not consider: chat has no `bash`, minimal has only
  `bash` and `ask_user`, a session started offline has no web tools. Text shown to the
  model must not name a tool or a path that turn cannot use.
- The failure and cancel paths (a write that fails, ctrl-c, a timeout) where only
  success is tested: what is lost, left on disk, or reported as complete.
- Output cut to a limit without saying so.
- Two front ends or two code paths that should agree: the TUI and the web page, the
  live loop and the replay at the next turn, `fetch_url` and a pasted link.
- `docs/privacy.md`, which must list every request sent and every file written.

## Evidence

Every bug you report is one of these, and says which:

- **Reproduced**: you ran something that shows it. Give the command and the line
  of output that proves it.
- **Read only**: you traced it in the code but did not run it. Say why not, and
  name the input or state that triggers it.

When a command can settle a question, run it instead of reasoning about it again.
A suspicion you tried and could not reproduce is not a finding: drop it, or put it
under `Not verified` when the attempt was inconclusive. Finding nothing wrong is a
real result, so do not lower the bar to fill the report.

The change's tests are claims too. When it adds or changes tests for a behavior,
put the old source back in the isolated copy and run them: a test that still
passes does not test the change, and that is a finding.

## Isolation

Leave the user's repository as you found it: no edits, checkouts, stashes,
worktrees or installs there. Run and modify code in a copy in a temp directory.
Each bash call starts in the project again, so note the copy's path and `cd` to it.
Write files in the copy with `bash` (a heredoc): `write` and `edit` ask for approval
outside the project. `rm` asks too, so leave files you no longer need.

A pull request, using the `headRefOid` and `baseRefOid` from above:

    git fetch origin pull/N/head
    d=$(mktemp -d) && git archive HEAD_SHA | tar -x -C "$d" && cp -Rc node_modules "$d/node_modules" && echo "$d"

`cp -Rc` is for macOS; on Linux use `cp -R --reflink=auto`. Do not symlink
`node_modules`, or a run in the copy writes into the real one.

The old source is the merge base: `git merge-base BASE_SHA HEAD_SHA`. Put a file back
to it with `git archive MERGE_BASE path/to/file | tar -x -C COPY`.

A branch or commit needs only the second line. Uncommitted work, untracked files
included (a `tar: Cannot stat` line is a deleted file, and is expected):

    d=$(mktemp -d) && git ls-files -co --exclude-standard -z | tar --null -T - -cf - | tar -x -C "$d" && cp -Rc node_modules "$d/node_modules"; echo "$d"

Run tools by path, from the copy:

    node_modules/.bin/vitest run src/tools/fetch.pdf.test.ts
    node_modules/.bin/tsc --noEmit
    node_modules/.bin/oxlint

Not through `npx` or `pnpm run`: `npx` asks for approval and then runs outside the
sandbox, and `pnpm run` may try to install. A scratch test beside the module, named
`zz-*.test.ts`, is the quickest way to reproduce something; the module's own test file
shows how to mock what it needs. The whole suite takes about a minute.

What the sandbox does to reika's tests, none of which is a bug in the change:

- Tests that create a git repository skip themselves. Name the ones the change
  depends on under `Not verified`.
- The PDF and OCR tests skip too, but they do pass there: rerun them with
  `env -u REIKA_SANDBOXED` in front instead of listing them as not verified.
- The two suites under `docs/.vitepress/` cannot load in the copy, because the docs
  site has its own `node_modules`.
- If `pnpm-lock.yaml` changed, the copied `node_modules` is the old one.

For what the user sees, `.agents/skills/verify/SKILL.md` drives the terminal and the web
page against a mock server. Use it when a finding depends on the rendered result.

The sandbox still lets a command write to the project, so for an author you have no
reason to trust, read what a script or test does before you run it.

## The report

Lead with a verdict in a sentence or two: is it safe to merge, and what decides that.
A failing CI check goes next. Then, leaving out any empty section:

1. **Problems in this change**, most serious first. For each: file and line, what
   goes wrong and when, the evidence, and the fix in a sentence if you know it.
2. **Already there**: bugs that predate the change, in code it touches or relies on.
   Confirm each one against the merge base. Do not go looking through unrelated code.
3. **Nits**: at most five, one line each. Naming, wording, small simplifications.
   Skip anything `oxfmt` or `oxlint` would catch.

End with `Not verified:` and what the verdict depends on that you did not check, or
`nothing`.

Do not restate the diff or narrate your search. Do not edit the repository or post
to GitHub; the user decides what happens next. Leave the temp copy where it is and
give its path, so they can rerun what you ran.

Review request:
