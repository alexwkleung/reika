# 平台与要求

> 本页是[英文页面](../platforms.md)的简体中文译文。英文为准，译文可能滞后。

<!-- translated-from: 619e3ef -->

[← README](../../README.md)

## 要求

Node.js 22 或更新版本。操作系统的最低版本要求由 Node 决定，而不是 Reika：

| 操作系统 | 最低要求                                            |
| -------- | --------------------------------------------------- |
| macOS    | 11（Big Sur）                                       |
| Linux    | glibc 2.28 或更新版本，通常适用于 2019 年起的发行版 |
| Windows  | 10，通过 WSL 运行（见 [Windows](#windows)）         |

Reika 本身很轻量：它是一个向模型服务器发送请求的终端界面，因此自身的 CPU 和内存占用远小于模型。机器需要什么配置才能运行**模型**，取决于模型服务器，而不是 Reika。

## 在性能较弱的机器上运行

Reika 只与兼容 OpenAI 的接口通信，因此模型不必在运行 Reika 的机器上运行。旧笔记本也可以运行 Reika，并连接：

- 同一网络中性能更强机器上的模型服务器（llama.cpp、Ollama、vLLM、LM Studio，或任何提供 `/v1/chat/completions` 的服务）
- 托管 API

将 `REIKA_BASE_URL` 指向该服务（见[配置](../configuration.md)）。Reika 在本地进行的所有操作，包括读写文件、运行命令和管理上下文，都留在你正在使用的机器上，只有模型请求会通过网络传输。

**Ollama。** 可以使用，但 Reika 无法从它读取上下文窗口，因此请将 `REIKA_CONTEXT_WINDOW` 设置为模型实际运行时的 `num_ctx`。没有窗口时，Reika 不会压缩或截断任何内容。Ollama 自身的默认上下文较小，会在不报错的情况下截掉过长的提示词，因此会话可能丢失较早的轮次，而屏幕上没有任何提示。Reika 打破循环时最后使用的 logit bias 在那里也不起作用。llama.cpp 和 vLLM 会报告窗口，因此都不需要这样设置。

**Ollama、MLX 和部分模板上的思考模型。** 已知上下文窗口后，Reika 会把每轮的说明放在每个请求末尾的一条短消息中，以保持提示词缓存有效。许多思考模型的聊天模板会把此类消息之前的所有推理隐藏起来，模型因此看不到自己之前的思考，只能反复重新推导。Reika 会请求模板保留它（`preserve_thinking`），这在你自己机器或网络上的 llama.cpp、vLLM 和 SGLang 上有效，前提是模板支持该开关，例如 LFM2.5 和 Qwen3.6。如果不起作用，即引擎忽略该请求（mlx-vlm，很可能还有 Ollama），或模板没有该开关（Mellum2.1 Thinking、Ornith 1.5、Gemma 4 E4B），Reika 会把说明移到最后一个工具结果上，在那里不会隐藏任何内容。它会在第一轮之前向本地服务器发送几个很小的请求来判断属于哪种情况，记住结果一周，并在会话中持续检查。`REIKA_NOTE_SLOT=tool` 或 `user` 可覆盖判断。

## 平台之间有哪些差异

下表之外的功能在各平台上的行为一致。

| 功能                                           | macOS                         | Linux                                              | Windows（WSL）                                     |
| ---------------------------------------------- | ----------------------------- | -------------------------------------------------- | -------------------------------------------------- |
| 命令沙箱（`REIKA_SANDBOX`）                    | 默认开启                      | 不可用，命令在无沙箱约束的环境中运行               | 不可用，命令在无沙箱约束的环境中运行               |
| 通过 Chrome 进行网页搜索                       | 检测到 Chrome 时开启          | 默认关闭，使用 `REIKA_CDP_SEARCH=1` 开启           | 默认关闭，使用 `REIKA_CDP_SEARCH=1` 开启           |
| 从剪贴板粘贴图像（ctrl-v）                     | 支持                          | 需 `wl-clipboard`（Wayland）或 `xclip`（X11）      | 通过 PowerShell，尚未确认                          |
| 通过路径附加图像（`@shot.png`）                | 支持，默认使用系统 OCR        | 需安装 `tesseract-ocr` 或设置 `REIKA_VISION_MODEL` | 需安装 `tesseract-ocr` 或设置 `REIKA_VISION_MODEL` |
| `read` 读取图像文件                            | 支持，默认使用系统 OCR        | 需安装 `tesseract-ocr` 或设置 `REIKA_VISION_MODEL` | 需安装 `tesseract-ocr` 或设置 `REIKA_VISION_MODEL` |
| PDF 文字（`read`、`@report.pdf`、`fetch_url`） | 支持（PDFKit 或 `pdftotext`） | 需安装 `pdftotext`（poppler-utils）                | 需安装 `pdftotext`（poppler-utils）                |
| 扫描版 PDF（无文字层）                         | 支持（系统 OCR）              | 不支持                                             | 不支持                                             |
| PDF 中的图表                                   | 需设置 `REIKA_VISION_MODEL`   | 不支持                                             | 不支持                                             |

**沙箱。** 使用 macOS 自带的 `sandbox-exec`。在 Linux 上，承担同样任务的工具无法让沙箱中的命令连接同一机器上的模型服务器，因此目前没有沙箱。审批提示在所有平台上的行为一致：默认 `REIKA_AUTO_APPROVE=safe` 下，危险命令仍会先询问。参见[配置](../configuration.md)中的 `REIKA_SANDBOX`。

**Chrome 搜索。** 在 macOS 以外的平台，启动 Chrome 会打开可见窗口并夺取焦点，因此需要你主动开启。Reika 会在常见安装路径中查找 Chrome 或 Chromium；`REIKA_CHROME_PATH` 可指向其他二进制文件。

**图像。** Reika 自行读取剪贴板：在 macOS 和 Windows 上直接读取，在 Linux 上通过 `wl-paste`（Wayland，来自 `wl-clipboard`）或 `xclip`（X11），在 WSL 中通过 `powershell.exe`。在 Linux 上，目前仅用 xterm 在 X11 下测试过；Wayland 和 WSL 尚未在真实桌面环境中确认。Windows Terminal 的默认设置把 ctrl-v 留作自身的粘贴，因此在那里该按键可能到不了 Reika；alt-v 做同样的事。如果你试过其中任一方式，欢迎在 [#1384](https://github.com/alexwkleung/reika/issues/1384) 报告结果。只要有组件能够读取图像，通过路径附加（或在网页前端上传）图像就能在各平台工作。在 macOS 和 Windows 上，Reika 使用 `@napi-rs/system-ocr`；在 Linux（及 WSL）上，如已安装则使用本地 `tesseract` 命令（可选语言包如 `tesseract-ocr-jpn`、`tesseract-ocr-chi-sim`、`tesseract-ocr-chi-tra` 或 `tesseract-ocr-kor`）。如果没有安装 `tesseract`，或者你需要超出文字提取的描述，可设置 `REIKA_VISION_MODEL`（由视觉模型将图像描述为文本）。对于本身能看图的主模型，`REIKA_VISION=native` 会原样发送粘贴的或网页上传的图像；`@` 引用的路径仍会经过识别器，因为引用展开为文本。参见[配置](../configuration.md)。

**PDF。** Reika 在 `PATH` 中有 `pdftotext` 时用它读取 PDF 文字，否则使用 macOS 自带的 PDFKit。因此在 Linux 上请安装 poppler（Debian 和 Ubuntu 上为 `poppler-utils`），`read`、`@` 引用和 `fetch_url` 才能返回 PDF 的文字。扫描版 PDF 没有可提取的文字：在 macOS 上由系统 OCR 每次读取 20 页，在其他平台上读取会说明该 PDF 没有文字层且 OCR 无法读取。用视觉模型描述 PDF 中的图表也需要 macOS，因为页面由 PDFKit 绘制。

## Windows

在 WSL 内运行 Reika。`bash` 工具通过 `/bin/sh` 运行命令，并通过向整个进程组发送信号来停止卡住的命令。这两种机制都属于 Unix，因此不支持直接在 Windows 上运行 Reika。

## 终端

能运行全屏程序的终端都可使用。较旧或不常见的终端有几项需要注意：

- **颜色**会自动降级到终端声明的支持范围。SSH 会话可能继承连接来源机器的 `COLORTERM` 或 `TERM_PROGRAM`，从而声明比实际支持的更多颜色。`FORCE_COLOR=1` 将颜色数量固定为 16。使用 16 色时，Reika 会切换到由命名颜色组成的调色板，因为其通常使用的浅色几乎都会变成白色。
- **字形。** Linux 控制台的字体缺少 Reika 使用的一些符号（工具调用圆点、盲文字符转圈动画、圆角边框）。在 `TERM=linux` 或 `vt*` 下，它会改用这些字体包含的简单符号。`REIKA_BASIC_GLYPHS=1` 为未被检测出的终端（例如旧 Windows 控制台字体）强制开启此行为，`0` 则关闭（见[配置](../configuration.md)）。
- **闪烁。** Reika 会请求终端一次性绘制完整的一帧。不支持的终端会忽略该请求；如果终端反而表现异常，`REIKA_SYNC_OUTPUT=0` 可关闭此功能。
- **没有终端。** 在脚本、CI 和管道中，使用无界面模式（`reika -p`，见[使用](../usage.md#headless-mode)）。
