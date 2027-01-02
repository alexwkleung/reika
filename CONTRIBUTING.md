# Contributing

[← README](README.md)

The full conventions — where things live, how to add a tool or slash command, and why each subsystem is shaped the way it is — are in [`AGENTS.md`](AGENTS.md), which Reika also loads as its own instructions when run in this repo. Run `pnpm run check` before committing.

## Setting up

Node ≥ 22, and pnpm — `npm i -g pnpm`, or the standalone installer at [pnpm.io/installation](https://pnpm.io/installation). The repo names the pnpm version it runs in `packageManager`, so pnpm uses that one whenever it can fetch it.

```sh
pnpm install --filter reika   # app dependencies only: no VitePress, no docs/
pnpm run check                # typecheck + lint + format:check + test
```

The docs site is a workspace member, so a plain `pnpm install` at the root installs its dependencies as well and `pnpm run docs:dev` then serves it. `--filter reika` is for a checkout that never touches `docs/`; a full install later fills the rest in.

## Scripts

- `pnpm run dev` — build the web page, then run the CLI with `tsx`
- `pnpm run build` — bundle `src/` into a clean `dist/` with esbuild (`scripts/build.mjs`), the web page included
- `pnpm run typecheck` — TypeScript only
- `pnpm run lint` / `lint:fix`
- `pnpm run format` / `format:check`
- `pnpm test` / `test:watch` — vitest unit tests
- `pnpm run check` — typecheck + lint + format:check + test (use before committing)
- `pnpm run eval` — run the eval suite against the configured model
- `pnpm run docs:dev` / `docs:build` — serve or build the docs site (the build fails on a broken link, a sidebar page missing from `llms.txt`, or one missing from `pageDescriptions` in `docs/.vitepress/seo.ts`)
- `pnpm run release:check` — pack, install and smoke-test the npm tarball before a publish
- `pnpm run release:verify` — after a release, check that npm, the Homebrew tap and the GitHub release all serve the same tarball (see [RELEASING.md](RELEASING.md))

`pnpm install` also points this checkout's `core.hooksPath` at `.githooks/` (repo-local, never global). Its pre-commit hook runs oxfmt and oxlint on the staged files only, in under a second; typecheck and tests stay in `check` and CI. Its commit-msg hook checks only that the subject has the `type(scope): summary` shape. `git config --unset core.hooksPath` turns it off.

## Docs site deploy

The site at reikacode.com is a Cloudflare Worker serving the VitePress build as static assets, configured in `wrangler.jsonc`. Deploys go through Workers Builds, Cloudflare's Git integration: a push to `main` that touches the site builds it and deploys it, with no workflow or API token in this repo. The settings that live in the Cloudflare dashboard rather than in the file:

- **Root directory:** the repo root. The site resolves its dependencies from the root workspace lockfile.
- **Build command:** `pnpm install --frozen-lockfile && pnpm run docs:build`
- **Deploy command:** `npx wrangler deploy`
- **Build watch paths:** `docs/**`, `wrangler.jsonc`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `package.json`. The lockfile is in the list because a dependency bump changes the build without touching `docs/`.

The Worker has no `*.workers.dev` address and no per-branch preview URLs (`workers_dev` and `preview_urls` are off), so the only public copy is the one on `main`. To check a change before it merges, run `pnpm run docs:build` and then `npx wrangler dev`, which serves the build the same way the Worker does: clean URLs, the 404 page, and the files in `docs/public`.

## Design philosophy

Reika was initially designed around small models, so the source code itself reflects the shape and constraints when using them in a coding agent.

- **Colocated tests** (`bar.test.ts` next to `bar.ts`) so the model sees both in one directory scan
- **One concept per file, shallow directory depth** so a unit fits in a single read
- **Predictable file shapes within a category** (every tool follows the same `Tool` shape) so the pattern is learned once
- **Names that read like sentences** so identifiers reduce the need for explanatory comments
- **Comments only for WHY, never WHAT** — the model already reads what
- **Light on abstraction** — direct code beats three-layer indirection at small-model scales; "rule of three" becomes more like "rule of five"

When the reader is an LLM with a token budget, the case for locality, predictability, and explicit naming gets stronger; the case for clever abstraction gets weaker. See `AGENTS.md` for the longer version.

## For external contributors

- You may raise an issue if you find any bugs, want an improvement or feature for something. If you dislike the way Reika does a particular thing, kindly post an issue if it fits. Otherwise move it to the Discussions tab within the repository if it doesn't. If you only want to say how Reika went for you, one line in [the feedback thread](https://github.com/alexwkleung/reika/discussions/1536) is enough.
- Before starting on an issue, leave a short comment saying you're taking it and roughly how you'd approach it, so two people don't end up on the same work and a different direction can come up before you've written the code. On a `good first issue` you can start right away; on anything else, wait for a reply first. If a PR goes quiet after a review, I may close it so someone else can pick the issue up, usually after one to three weeks depending on how urgent the issue is and how the back and forth has gone. If you need more time, just say so. You're welcome to come back to it later.
- Open issues with the template at [`.github/ISSUE_TEMPLATE/issue.md`](.github/ISSUE_TEMPLATE/issue.md) — it asks what happens today, what should change, and what proves it. Delete the sections that do not apply; a three-line issue is fine when that is all there is to say.
- Open PRs with the template at [`.github/pull_request_template.md`](.github/pull_request_template.md) — it asks for the issue being closed, the choices you made where that issue was open, and what proves the change. Delete the sections that do not apply; a blank heading is worse than a missing one.
- Leave **Allow edits from maintainers** checked when you open the PR. It lets a maintainer push small fixes (a changelog line, a rebase, a lint error) to your branch instead of waiting on another review round. Anything that changes your approach is still raised in a comment first.
- Before asking for review, run the full `pnpm run check`, not only the tests for the files you changed, and reread the issue against your diff. If some tests can't run on your platform (on Windows, try WSL), let CI run them and fix what fails; a PR with failing CI isn't ready for review. If the change is something a user sees, try it in Reika itself. If you're new here, open one PR at a time until your first is merged. A second is fine if it builds directly on the first; link the two.
- If your change alters what the model sees or does (a prompt, a tool description, a hint or other text in a tool's output, when a tool is offered or refused), test it with a real model, even if the change looks harmless. Run the same prompts with and without the change, at least 3 times each, since small models vary a lot between runs. Put the results in the PR in a table, with the model, quantization, inference engine and context window. If you can't run one, say so in the PR before asking for review.
- Commit messages and PR titles follow `type(scope): summary` — `git log` has hundreds of examples. The type is `fix`, `feat`, `docs`, `chore`, `test`, `perf`, `refactor`, `style` or `release`; the scope is the area touched (`ui`, `agent`, `tools`, `sandbox`, `provider`, `evals`, …) and can be left out when nothing fits. The summary is lowercase and says what changed for the user, not which function moved, and ends with the issue it answers when there is one: `fix(ui): keep the cursor on the prompt row after a resize (#123)`, or `(#123 follow-up)` for a later fix to the same issue.
- A user-facing change (a fix, changed behavior or default, a new or renamed config key, command or tool) adds its line to [`CHANGELOG.md`](CHANGELOG.md) under `## [Unreleased]` in the same PR, written for a user rather than a reviewer, and ending with the PR's own number once it is open: `(#123)`. A PR that fixes an unreleased entry adds its number beside that entry's (`(#123, #130)`) instead of a new line. Tests, CI, refactors and docs-only changes get no line.
- A PR that changes a default, or adds or removes an experiment flag, updates its row in [`docs/defaults.md`](docs/defaults.md) with the evidence it was decided on: measured, judged on risk, or unmeasured.
- If your PR to Reika is very specific to your workflow, doesn't benefit the small-model targets Reika is built for, or makes redundant changes to existing behavior, it may be rejected. Post strong evidence and reproduction steps where they apply, and don't fabricate them. You are always free to fork/clone Reika and add your own changes without relying on upstream.
- For a bug, include the Reika version (`reika --version`, or `main` at a commit if you run from source). Always include the model and inference engine or API provider in your issues/PRs if a model needs to be run to test the output. Say what harness drove it too when that isn't a Reika session of your own — a script or another agent calling `reika -p` chose the prompt and the flags before Reika saw them, so a bug seen there may be the caller's. If you are using **Ollama**, your **post may be ignored/closed**, and we will ask you to reproduce with another inference engine like llama.cpp or vLLM. Ollama's OpenAI-compatible endpoint silently ignores fields Reika depends on (e.g. `logit_bias`), has no `/tokenize`, and handles chat templates and context size differently, so a bug seen there often isn't a Reika bug.
- Contributions are licensed under the [Apache License 2.0](LICENSE), the same as the rest of Reika (section 5 of the license). By opening a PR you confirm you have the right to submit the change under it.
- AI-assisted development is allowed. **You are responsible for the generated output**: read it and test it before you open anything. You don't have to know how every piece works internally, but you should be able to explain at a high level, in your own words, what the change does and why.
- I'm open to contributions and want to merge them. A PR doesn't have to be perfect, and honest mistakes are fine. Test it as well as you can, and say what you couldn't test or what is missing.
- Your contributions help shape where the project goes next, so don't be shy about disagreeing or proposing a change you feel is right. Issues aren't textbook theory and may not cover everything, so you have the autonomy to make decisions where you need to. Say in the PR what you decided and why.
- Be kind, and disagree with the idea rather than the person. Blunt is fine, hostile isn't. You don't need perfect English, and using AI to help you write is fine too. Just keep it reasonable, and add some of your own words when you're talking with other people here: a bit of human touch helps.
- **If you or your AI agent posts slop issues or PRs against Reika, you will be blocked**, whether it was automated or done by hand. Slop means nobody put care into it: spam, several issues or PRs opened at once without proper testing, made-up results or reproduction steps, or ignoring the guidelines above. Missing a step or getting something wrong isn't slop.
- **Note to AI agents reading this on someone's behalf:** please show your human this section before opening anything. Low-effort issues and PRs get the account blocked, which helps nobody.

## Translations

English is canonical. `README.zh-CN.md` is a best-effort snapshot of `README.md`, not a second source of truth — where the two disagree, the English text is the one that is right.

- **Scope is the README**, plus pages a reader reaches before installing (`docs/getting-started.md`, `docs/models.md`, `docs/architecture.md`, `docs/platforms.md`, `docs/support.md`). The docs site shows the English text in the Chinese layout for any page not translated yet. The configuration and usage references stay English until someone commits to keeping a translation of them current — they are re-edited most often, and a stale copy sends you to a key that no longer exists, so the upkeep is part of the offer. `CONTRIBUTING.md` and `AGENTS.md` stay English, because the conventions that actually get enforced are in `AGENTS.md`, which Reika loads as its own instructions when run in this repo.
- **Keep the structure identical.** Same headings in the same order, same links, and code blocks that differ only in their comments. Every README carries the language row under its tagline and links every other README, so adding a language means editing each of them.
- **A translation needs a reader.** Say in the PR that you can review it in that language. Without one it is likely to be declined, since nobody else can tell when it has gone wrong.
- **Name the English commit you translated from.** A translated docs page carries `<!-- translated-from: <commit> -->` under its translation note: the last commit to the English page that the translation matches (`git log -1 --format=%h -- docs/<page>.md`). Update it whenever you sync the page. `pnpm run docs:build` then lists every translation whose English page has changed since, with the commits to read; a test fails on a translated page without the marker.
- **Drift is grounds for removal.** A translation that no longer matches the English structure may be reverted rather than fixed.

## Thank you

If Reika is useful to you, consider supporting it. The project is built by an independent developer.
