---
# Site-only page: GitHub renders this frontmatter as a table. The repo's landing page is the README.
# `Landing` is the site's own layout (theme/Landing.vue); it reads this frontmatter and the body
# below in this order: hero (with `install`), body, features, docs. `sidebar: false` because this page has no sidebar.
layout: Landing
sidebar: false
# Opt out of the site `titleTemplate` in config.ts, so the landing keeps the full
# site title as its tab title instead of "… | Reika".
titleTemplate: false

hero:
  name: Reika
  text: A coding agent CLI for local and hosted models
  tagline: Designed around small local models first, so it is careful with context, fails gracefully, and tells you when it's stuck. It doesn't make a small model smarter. It makes working with one less frustrating.
  actions:
    - theme: brand
      text: Get started
      link: /getting-started
    - theme: alt
      text: GitHub
      link: https://github.com/alexwkleung/reika
    - theme: alt
      text: Read the findings
      link: /findings
    - theme: alt
      text: Blog
      link: /blog/

install:
  - label: npm
    command: npm i -g @alexwkleung/reika
  - label: pnpm
    command: pnpm add -g @alexwkleung/reika
  - label: brew
    command: brew install alexwkleung/tap/reika

featuresTitle: What it does
features:
  - title: Context discipline
    details: Old tool output collapses to short summaries and requests stay append-only, so a slow local engine's prompt cache survives.
  - title: Loop breaking
    details: Repeated reads and runaway reasoning are detected and stopped, ending in an honest stop instead of a long spiral.
  - title: Checks on the model's work
    details: Blind edits go back for a read first, TypeScript edits are typechecked, and plan progress is tracked from what actually happened.
  - title: A mode for the job
    details: Agent mode does the work by default. Switch modes to plan read-only first, run a test-and-review pass, keep a small window lean, or just chat. Shift+Tab cycles through them.
  - title: Safe by default
    details: Dangerous commands still prompt, and on macOS shell commands run in a kernel sandbox. No telemetry.
  - title: Measured
    details: Features that are on by default keep an off switch for A/B runs, and what they did and didn't fix is published.

docsTitle: Documentation
docs:
  - title: Install
    details: Requirements and first run
    link: /getting-started
  - title: Usage
    details: Modes, commands and keys
    link: /usage
  - title: Web front end
    details: The same agent in a browser tab
    link: /web
  - title: Configuration
    details: Every setting
    link: /configuration
  - title: Tools
    details: What the agent can call
    link: /tools
  - title: Instructions and skills
    details: AGENTS.md and slash commands
    link: /skills
  - title: Models
    details: What it has been run against
    link: /models
  - title: Platforms
    details: macOS, Linux and Windows
    link: /platforms
  - title: Troubleshooting
    details: Common problems and fixes
    link: /troubleshooting
  - title: Limitations
    details: Where a model still struggles, and what helps
    link: /limitations
  - title: Architecture
    details: How a turn is put together
    link: /architecture
  - title: Building on Reika
    details: For your own coding harness
    link: /building-on-reika
  - title: Findings
    details: What broke and what held
    link: /findings
  - title: Privacy and data
    details: What leaves your machine
    link: /privacy
  - title: Support
    details: Funding and other ways to help
    link: /support
---

<DemoToggle
  terminal-alt="Reika fixing a retry helper and its test with a local model"
  terminal-caption="A real local run of Qwen4 35B A3B (Unsloth UD-IQ2_XXS) via llama.cpp. The recording is played back at 3× speed. The model makes the change, adds an optional cap on the delay that wasn't asked for, writes two tests, and they pass on the first run."
  web-alt="The same task in reika web: Reika fixing a retry helper and its test with a local model"
  web-caption="A real local run of Qwen4 35B A3B (Unsloth UD-IQ2_XXS) via llama.cpp. The recording is played back at 3× speed. The model makes the change, writes three tests for the delays, and they pass on the first run."
/>
