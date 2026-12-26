# Platforms and requirements

[← README](../README.md)

## Requirements

Node.js 22 or newer. Node sets the operating-system floor, not Reika:

| OS      | Minimum                                               |
| ------- | ----------------------------------------------------- |
| macOS   | 11 (Big Sur)                                          |
| Linux   | glibc 2.28 or newer — most distributions from 2018 on |
| Windows | 10, through WSL (see [Windows](#windows))             |

Reika itself is light: it's a terminal UI that sends requests to a model server, so its own CPU and
memory use is small next to the model's. What a machine needs to run a _model_ depends on the model
server, not on Reika.

## Running on a weak machine

Because Reika only talks to an OpenAI-compatible endpoint, the model doesn't have to run on the same
machine as Reika. An old laptop can run Reika against:

- a model server on a stronger machine on the same network (llama.cpp, Ollama, vLLM, LM Studio, or
  anything else that serves `/v1/chat/completions`)
- a hosted API

Point `REIKA_BASE_URL` at it (see [Configuration](configuration.md)). Everything Reika does itself
(reading and editing files, running commands, managing the context) stays on the machine you're
sitting at, and only the model requests cross the network.

**Ollama.** It works, but Reika can't read the context window from it, so set `REIKA_CONTEXT_WINDOW`
to the `num_ctx` the model actually runs with. Without a window, Reika doesn't compact or cap
anything. Ollama's own default context is small and cuts off a long prompt without an error, so a
session can lose its earlier turns with nothing on screen saying so. The logit bias Reika uses as a
last attempt to break a loop also has no effect there. llama.cpp and vLLM report their window, so
neither needs this.

**Thinking models on Ollama, MLX and some templates.** Once a context window is known, Reika puts its
per-round notes in a short message at the end of each request so the prompt cache stays valid. Many
thinking models' chat templates hide all earlier reasoning behind such a message, so the model can't
see its own earlier thinking and keeps working it out again. Reika asks the template to keep it
(`preserve_thinking`), which works on llama.cpp, vLLM and SGLang on your own machine or network with a
template that supports it, such as LFM2.5 and Qwen3.6. Where that doesn't work, because the engine
ignores the request (mlx-vlm, and very likely Ollama) or the template has no such switch (Mellum2.1
Thinking, Ornith 1.5, Gemma 4 E4B), Reika moves its notes onto the last tool result instead, where they
hide nothing. It works out which case applies with a few tiny requests to a local server before the
first turn, remembers the answer for a week, and keeps checking during the session.
`REIKA_NOTE_SLOT=tool` or `user` overrides it.

## What differs by platform

Everything outside this table works the same everywhere.

| Feature                                       | macOS                        | Linux                                                                | Windows (WSL)                                                        |
| --------------------------------------------- | ---------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Command sandbox (`REIKA_SANDBOX`)             | on by default                | not available — commands run unconfined                              | not available — commands run unconfined                              |
| Web search through Chrome                     | on when Chrome is found      | off by default, `REIKA_CDP_SEARCH=1`                                 | off by default, `REIKA_CDP_SEARCH=1`                                 |
| Pasting an image from the clipboard (ctrl-v)  | yes                          | with `wl-clipboard` (Wayland) or `xclip` (X11)                       | through PowerShell, unconfirmed                                      |
| Images attached by path (`@shot.png`)         | yes (system OCR by default)  | with `tesseract-ocr`, `REIKA_VISION_MODEL`, or `REIKA_VISION=native` | with `tesseract-ocr`, `REIKA_VISION_MODEL`, or `REIKA_VISION=native` |
| `read` on an image file                       | yes (system OCR by default)  | with `tesseract-ocr` or `REIKA_VISION_MODEL`                         | with `tesseract-ocr` or `REIKA_VISION_MODEL`                         |
| PDF text (`read`, `@report.pdf`, `fetch_url`) | yes (PDFKit, or `pdftotext`) | with `pdftotext` (poppler-utils)                                     | with `pdftotext` (poppler-utils)                                     |
| Scanned PDFs (no text layer)                  | yes (system OCR)             | no                                                                   | no                                                                   |
| Figures in a PDF                              | with `REIKA_VISION_MODEL`    | no                                                                   | no                                                                   |

**Sandbox.** It uses macOS's own `sandbox-exec`. On Linux, the tool that would do the same job can't let
a sandboxed command reach a model server on the same machine, so there's no sandbox there yet.
Approval prompts work the same everywhere, so under the default `REIKA_AUTO_APPROVE=safe` a dangerous
command still asks first. See `REIKA_SANDBOX` in [Configuration](configuration.md).

**Chrome search.** Off macOS, starting Chrome opens a visible window that takes focus, so it waits for
you to opt in. Reika looks for Chrome or Chromium in the usual install paths; `REIKA_CHROME_PATH` points
it at another binary.

**Images.** Reika reads the clipboard itself: directly on macOS and Windows, through `wl-paste`
(Wayland, from `wl-clipboard`) or `xclip` (X11) on Linux, and through `powershell.exe` in WSL.
On Linux this is tested on X11 with xterm; Wayland and WSL haven't been confirmed on a real desktop yet.
Windows Terminal's default settings use ctrl-v for its own paste, so the key may not reach Reika there;
alt-v does the same thing.
If you try either, please report how it went in [#1384](https://github.com/alexwkleung/reika/issues/1384).
An image attached by path (or uploaded in the web front end) works everywhere,
as long as something can read it. On macOS and Windows, Reika uses `@napi-rs/system-ocr`; on Linux
(and WSL), it uses the local `tesseract` command when installed (with optional language packs such
as `tesseract-ocr-jpn`, `tesseract-ocr-chi-sim`, `tesseract-ocr-chi-tra`, or `tesseract-ocr-kor`).
If `tesseract` is not installed, or when you want descriptions beyond extracted text, set
`REIKA_VISION_MODEL` (a vision model describes it as text) or `REIKA_VISION=native` (for a main
model that can see images). See [Configuration](configuration.md).

**PDFs.** Reika reads a PDF's text with `pdftotext` when it is on `PATH`, and otherwise with
macOS's own PDFKit, so on Linux install poppler (`poppler-utils` on Debian and Ubuntu) for `read`,
`@`-mentions and `fetch_url` to return a PDF's text. A scanned PDF has no text to extract; on macOS
system OCR reads its pages, 20 at a time, and elsewhere the read says the PDF has no text layer and OCR could not read it.
Describing a PDF's figures with a vision model needs macOS too, since PDFKit draws the pages.

## Windows

Run Reika inside WSL. The `bash` tool runs commands through `/bin/sh` and stops a hung command by
signalling its whole process group. Both are Unix mechanisms, so running Reika directly on Windows
isn't supported.

## Terminals

Any terminal that runs a full-screen program works. A few things to know on older or unusual ones:

- **Colors** step down on their own to what the terminal reports. An ssh session can inherit
  `COLORTERM` or `TERM_PROGRAM` from the machine you connected from, which makes it claim more colors
  than it has. `FORCE_COLOR=1` pins it to 16. At 16 colors Reika switches to a palette of named colors,
  since its usual pastels would nearly all turn white.
- **Glyphs.** The Linux console's fonts lack some of the symbols Reika draws (the tool-call dot, the
  braille spinner, rounded box corners). Under `TERM=linux` or `vt*` it draws simpler ones those fonts
  carry instead. `REIKA_BASIC_GLYPHS=1` forces that for a terminal it doesn't detect, such as an old
  Windows console font, and `0` turns it off (see [Configuration](configuration.md)).
- **Flicker.** Reika asks the terminal to draw each frame all at once. A terminal that doesn't support
  that ignores the request; if one misbehaves instead, `REIKA_SYNC_OUTPUT=0` turns it off.
- **No terminal at all.** For scripts, CI and pipes, use headless mode (`reika -p`, see
  [Usage](usage.md#headless-mode)).
