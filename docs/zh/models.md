# 已测试的模型

> 本页是[英文页面](../models.md)的简体中文译文。英文为准，译文可能滞后。

<!-- translated-from: c36e108 -->

[← README](../../README.md)

以下模型用于 Reika 的日常使用和评测。Reika 围绕本地模型设计，两类模型都有日常使用和测试：大部分行为改进在本地量化模型上测量，API 模型则用于对比本地量化模型能做到什么、有哪些局限。

窗口指的是服务启动时设定的窗口（llama.cpp 上的 `-c`），而不是模型的最大窗口：Reika 从端点读取该值，并据此调整压缩、裁剪和状态栏的 `ctx` 填充条。窗口越大，模型一次能容纳的仓库内容越多，所以同一个模型在两个窗口下的结果并不相同。一行里写了多个窗口，表示每个窗口都跑过。

同一个模型跑过两种量化或两个提供商时，窗口相同则共用一行，不同则各占一行。

备注中的模式是实际使用该模型时采用的模式，并不表示它只能用于这些模式。

本地列表末尾的 4B 级别模型可以完整运行，但超过几个步骤的任务就力不从心，适合简短、范围明确的任务。

## 本地

| 模型                         | 量化                 | 窗口          | 备注                                       |
| ---------------------------- | -------------------- | ------------- | ------------------------------------------ |
| Qwen4 35B A3B                | UD-IQ2_XXS           | 64k           |                                            |
| Inkling 2 Mini               | UD-Q2_K_XL           | 32k           |                                            |
| LFM2.5 24B A2B               | UD-IQ3_XXS           | 64k           |                                            |
| Mellum2.1 12B A2.5B Thinking | Q4_K_M               | 32k           |                                            |
| Ling 3.0 Tiny                | Q4_K_M               | 32k           |                                            |
| Qwen3.8 Flash Next           | UD-IQ3_XXS           | 16k           | chat 模式、minimal 模式；通过 SSD 流式加载 |
| DeepSeek V4 Flash 0731       | UD-IQ3_XXS           | 16k           | chat 模式、minimal 模式；通过 SSD 流式加载 |
| Muse Glimmer 1.5 30B         | UD-IQ2_XXS           | 24k           |                                            |
| Muse Glimmer 30B             | IQ3_XXS              | 24k           |                                            |
| Qwen3.8 27B                  | UD-IQ3_XXS           | 24k           |                                            |
| Qwen3.6 35B A3B              | UD-IQ2_M, UD-IQ2_XXS | 16k、24k、32k |                                            |
| Ornith 1.0 35B               | UD-IQ2_M             | 24k           |                                            |
| Laguna XS 2.1                | IQ2_M                | 24k           |                                            |
| KAT Coder V2.5 Dev           | IQ2_M                | 24k           |                                            |
| North Mini Code 1.0          | UD-IQ3_XXS           | 24k           |                                            |
| Gemma 4 26B A4B IT           | UD-IQ3_XXS           | 8k            |                                            |
| GPT-OSS 20B                  | MXFP4 Q4_K_M         | 8k            |                                            |
| Ornith 1.5 9B                | Q5_K_M               | 32k           |                                            |
| Qwen3.5 9B                   | MLX Q4               | 32k           |                                            |
| LFM2.5 8B A1B                | MLX Q4               | 32k           |                                            |
| Granite 4.1 8B               | MLX Q4               | 16k           |                                            |
| Spark X2.6 4B                | Q8_0                 | 131k          |                                            |
| Gemma 4 E4B IT               | MLX Q4               | 131k          |                                            |

## API

窗口是该次运行所用的值。Reika 按提供商从 models.dev 目录读取托管端点的窗口，所以这里的数字可能比提供商当前报告的窗口旧；在支持该查询之前测试的行，是用 `REIKA_CONTEXT_WINDOW` 手动设置的。

| 模型                | 提供商                 | 窗口 |
| ------------------- | ---------------------- | ---- |
| MiniMax M3.1 Flash  | OpenCode Go            | 1M   |
| MiMo V2.6 Pro       | OpenCode Go            | 1M   |
| MiMo V2.6 Flash     | OpenCode Go            | 1M   |
| GLM 5.3 Flash       | OpenCode Go            | 1M   |
| DeepSeek V4.1 Flash | OpenCode Go            | 1M   |
| GLM 5.2             | OpenRouter             | 128k |
| GLM 5.2             | OpenCode Go            | 1M   |
| Kimi K3.1 Pro       | OpenCode Go            | 1M   |
| Kimi K3             | MoonshotAI             | 1M   |
| Kimi K2.6           | MoonshotAI             | 256k |
| Kimi K2.5           | MoonshotAI             | 256k |
| Kimi K2.5           | OpenRouter             | 16k  |
| DeepSeek V4 Flash   | OpenRouter             | 128k |
| DeepSeek V4 Flash   | OpenCode Go            | 1M   |
| Laguna XS 2.1       | OpenRouter             | 128k |
| Laguna M.1          | OpenRouter             | 128k |
| StepFun 3.5 Flash   | OpenRouter, NVIDIA NIM | 16k  |
| StepFun 3.7 Flash   | NVIDIA NIM             | 128k |
