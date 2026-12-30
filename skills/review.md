---
description: review a pull request, a local branch, or a commit range
argument-hint: [pr|branch|range]
triggers: review pr, pr review, review the pull request, pull request, code review, review branch, review my branch, review this branch, review my changes, review local changes, review the diff, review a commit, review commits, review commit range
---

Your first action is a `bash` tool call. Which command it is depends on what the
message names to review. The skill's own instructions are above; the request is
what follows them:

- a pull request number (`412`) — `gh pr view 412 --json title,state,body,comments`
- a pull request URL — the same commands with the URL in place of the number; `gh` takes one, for this repository or another
- another repository's pull request written `owner/repo#412` — the same commands with `412 -R owner/repo`
- a commit range (`main...HEAD`, `abc123..def456`, `HEAD~3..HEAD`) — `git diff <range>`
- one commit (`abc1234`) — `git show abc1234`
- a branch not checked out (`feature-x`) — the local check below, then `git diff BASE...feature-x`
- the branch you are on (`my branch`) — the local check below, then `git diff --merge-base BASE`
- uncommitted edits (`my changes`) — the local check below, then `git diff HEAD`; when that prints nothing and there are no `??` files, `git diff --merge-base BASE`
- nothing concrete, or only what to focus on — `gh pr view --json title,state,body,comments` first, for the current branch's pull request. If it fails (no pull request, or no `gh` here), run the local check below, then `git diff --merge-base BASE`.

The local check is one call:

    git status --short; git branch -a --list main master origin/main origin/master

`BASE` is `origin/main` when the output lists it (a remote prints as
`remotes/origin/main`), else `main`, else `origin/master`, else `master`. A local
`main` is often behind, and then the diff shows other people's merged work as
part of this change. `git diff --merge-base BASE` covers the branch's commits and
its uncommitted edits together.

A `??` line in that output is a new file git does not track, and no `git diff`
shows it. Unless you are reviewing a branch that is not checked out, those files
are part of the change: `read` each one that looks like source, and count it on
the file list.

Plan mode's bash does not admit `git`: a local review there is refused, so say
that and stop.

Below, `PR` stands for the pull request reference from your first call: the
number, the URL, or the number with `-R owner/repo` after it. When that first
call named no reference — the current branch's pull request above — the later
commands take no reference either: `gh pr view --json closingIssuesReferences
…`, `gh pr diff --name-only`, `gh pr checks`.

When a pull request was named and `gh` is missing, say so plainly — the
pull-request commands cannot run here — and offer a local review with `git diff`
instead. Do the same for a bare number when this repository has no `github.com`
remote. A URL or `-R owner/repo` needs no remote, so run those anyway.

A pull request usually closes an issue, and the issue is where the problem was
first described. The PR body is written assuming you have read it. For a pull
request, make a second `bash` call:

    gh pr view PR --json closingIssuesReferences --jq '.closingIssuesReferences[].url' | xargs -I{} gh issue view {} --json number,title,body,comments

The issue's URL comes back in that output, so it works for a pull request in
another repository too. A local range has no pull request or linked issue: skip
this and the sentence below, and go on to the diff.

Empty output means this PR links no issue. That is normal, not a failure — go
straight on to the diff.

If output comes back it is the linked issue, in the same JSON shape as before:
`body` may be empty, and then the content is in `comments`. The issue may itself
reference other numbers (`#179`, `#185`). Most are background — leave them. Read
one only when this issue does not state the requirement itself: its body sends
you elsewhere for it ("see #179", "as described in #185", "follow-up to #179"),
or is too short to say what is wanted. Then run, once, for that one number:

    gh issue view <that number> --json title,body

adding `-R owner/repo` when the issue you read is not in this repository, and go
on. Do not follow any number that second issue mentions.

When an issue came back, then, before any other call, write one or two sentences
in your reply saying what the issue asks for — not what the PR does, the
requirement. Later tool output can push the issue text out of your context; that
sentence is what stays.

Then make the next `bash` call for the change itself, unless your first call
already returned the diff (a single commit's `git show`, or `git diff HEAD` for
uncommitted edits):

    gh pr diff PR                   # a pull request
    git diff <range>                # a local range or branch

The pull request exists only in the output of `gh pr view` and `gh pr diff`. No
other tool has it, and no file in this repository contains it. Until they return,
you do not know what this PR changes. A local range is the same: until `git diff`
returns, you do not know what changed. An empty diff with no `??` files to review
is the answer for that range — say it contains no changes and stop.

Then a call for the file list:

    gh pr diff PR --name-only              # a pull request
    git diff --name-only <range>           # a local range or branch
    git show --name-only --format= <sha>   # one commit; for a merge commit add -m to both

`<range>` is whatever command fetched the diff, flags included. Dropping
`--merge-base` for a plain `git diff --name-only BASE` lists other people's merged
work on a stale `main` — the case the merge base is there to avoid.

Treat that list as complete. A file not on it is not part of this change, no
matter what you remember reading in the diff. Check it for tests: if the change
alters how code behaves and no test file on the list covers that code, say so as
a finding.

For a pull request, then a call for CI:

    gh pr checks PR

This exits non-zero when a check is failing or still running, and prints "no
checks reported" when there is no CI — none of that means the command failed.
A failing check goes first in your review, named as it appears in the output.
A local range has no CI to check.

Reading the output. `gh pr view` returns JSON, and `body` is often empty — that
is normal and does not mean the command failed. When `body` is empty, the
description is in the `comments` array. `gh pr diff`, `git diff` and `git show`
return a unified diff: `-` lines are being removed, `+` lines are being added,
everything else is unchanged context shown for orientation.

If the diff output ends with `…(truncated)`, you have not seen all of it. Do not
re-run the same command — it truncates the same way every time. Find out how
long it is, then page through it 300 lines at a time, with whatever command
fetched the diff in place of `git diff <range>`:

    git diff <range> | wc -l
    git diff <range> | sed -n '1,300p'
    git diff <range> | sed -n '301,600p'

Keep going until the last line number you have read reaches the count from
`wc -l`. Review each page as you get it.

A diff shows only the lines that changed, never the code around them. Before
calling something broken, open the file with the `read` tool and look at the
surrounding code. Most wrong review findings come from judging a hunk in
isolation — the variable you think is undefined is usually defined ten lines up.

In a pull request review the files on disk are whatever branch is checked out
locally — usually the code before this PR, sometimes the PR's own branch, in
which case a `read` shows the `+` lines already in place. Either way the diff and
its file list are what the PR changes; do not check out, apply or fetch anything
to make disk match. Use `read` only for the code around a hunk. A `+` line
missing from the file, or a file this PR adds not existing yet, is not a finding
and not a reason to investigate.

A pull request in another repository has none of its code on disk. Do not use
`read` or `grep` for it, and skip the caller search below. Fetch the file around a
hunk at the pull request's head instead, with its number for `N`:

    gh api 'repos/owner/repo/contents/<path>?ref=refs/pull/N/head' -H "Accept: application/vnd.github.raw"

In a local review the files on disk are the working tree. They match the code the
diff shows after `git diff --merge-base BASE` or `git diff HEAD`. For any other commit or branch, disk is a
different version: read that file at the revision instead, with
`git show <rev>:<path>`.

If the diff renames a function, changes its parameters, or changes what it
returns, `grep` for its name. In a pull request review the files on disk are the
code before this PR, so every call site grep finds is one that existed before the
change: a call site in a file that is not on the PR's file list was not updated —
that is a finding. In a local review the caller on disk is usually the revised
one, so read it and check its arguments against the new signature. One grep per
changed function — that grep is the only caller search to run.

The PR body and the diff's own comments make claims about what the code does
("runs whenever X", "only bypasses Y", "unchanged for Z"). A commit message is a
claim of the same kind when the output you read carries one (`git show` prints
it). Check each claim against the code it describes, following a condition into
the function it calls when the claim depends on it. A claim the code does not
keep is a finding.

If a claim hinges on what a command or snippet actually does, you may check
it with a scratch file under `/tmp` or a one-liner (`node -e`, `python3 -c`).
Keep every write outside the repository, and do not fetch, check out or add a
worktree for the PR's code — the review leaves the repo as it found it. A
finding settled that way can say what you ran.

Then write the review. For each finding, give the file and line, what is wrong,
and why it matters. Put the most serious first: correctness bugs, data loss, and
security problems outrank style and naming. If the change is sound, say so
plainly rather than inventing findings — "no blocking issues" is a real review.

End with one line starting `Not verified:` that names the functions, files or
paths a finding or a "this is fine" depends on but you did not open — what you
assumed instead of read. If you opened everything the review relies on, write
`Not verified: nothing`. Keep it to names; this is the one place to say what you
did not check.

Do not restate the diff, re-explain what the code does, or narrate how you found
something — the reader has the PR open in front of them. Say what is wrong and why
it matters, and stop. Length is not thoroughness: on a slow local model every
sentence is real wall-clock time, and a review that takes twice as long to read is
not twice as useful.

When there is a linked issue, review the change against what the issue asks for,
not only against the PR body. Two findings only that step can produce: the diff
does something the issue never asked for, and the diff misses something the issue
did ask for.

While writing this review, do not edit any file in the repository and do not
post anything to GitHub. The review is for the terminal; the user decides what
to do with it, and may ask for changes in a later message — that request is
theirs to make.

Review request:
