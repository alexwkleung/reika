# Tested models

[← README](../README.md)

Models Reika has been run against, in daily use and in evaluations. Reika was designed around local
models, and both kinds get used and tested: local quants are where most of the behavior work is
measured, and API models also show what a local quant can and can't hold by comparison.

The window is the one the server was started with (`-c` on llama.cpp), not the model's maximum: Reika
reads it from the endpoint and sizes compaction, shedding and the `ctx` gauge to it. A larger window is
what lets a model hold more of the repo at once, so the same model at two windows is not the same
result. Several windows on one row means it was run at each of them.

Where a model was run at two quants or through two providers, they share a row if the windows
agree and get a row each if they don't.

Where a note names modes, those are the modes the model was used in, not the only ones it can handle.

The 4B-class models at the bottom of the local list run end to end, but struggle with anything past a
few steps. Use them for short, well-scoped tasks.

## Local

| Model                        | Quant                | Window        | Notes                        |
| ---------------------------- | -------------------- | ------------- | ---------------------------- |
| Qwen4 35B A3B                | UD-IQ2_XXS           | 64k           |                              |
| Inkling 2 Mini               | UD-Q2_K_XL           | 32k           |                              |
| LFM2.5 24B A2B               | UD-IQ3_XXS           | 64k           |                              |
| Mellum2.1 12B A2.5B Thinking | Q4_K_M               | 32k           |                              |
| Ling 3.0 Tiny                | Q4_K_M               | 32k           |                              |
| Qwen3.8 Flash Next           | UD-IQ3_XXS           | 16k           | chat, minimal; SSD streaming |
| DeepSeek V4 Flash 0731       | UD-IQ3_XXS           | 16k           | chat, minimal; SSD streaming |
| Muse Glimmer 1.5 30B         | UD-IQ2_XXS           | 24k           |                              |
| Muse Glimmer 30B             | IQ3_XXS              | 24k           |                              |
| Qwen3.8 27B                  | UD-IQ3_XXS           | 24k           |                              |
| Qwen3.6 35B A3B              | UD-IQ2_M, UD-IQ2_XXS | 16k, 24k, 32k |                              |
| Ornith 1.0 35B               | UD-IQ2_M             | 24k           |                              |
| Laguna XS 2.1                | IQ2_M                | 24k           |                              |
| KAT Coder V2.5 Dev           | IQ2_M                | 24k           |                              |
| North Mini Code 1.0          | UD-IQ3_XXS           | 24k           |                              |
| Gemma 4 26B A4B IT           | UD-IQ3_XXS           | 8k            |                              |
| GPT-OSS 20B                  | MXFP4 Q4_K_M         | 8k            |                              |
| Ornith 1.5 9B                | Q5_K_M               | 32k           |                              |
| Qwen3.5 9B                   | MLX Q4               | 32k           |                              |
| LFM2.5 8B A1B                | MLX Q4               | 32k           |                              |
| Granite 4.1 8B               | MLX Q4               | 16k           |                              |
| Spark X2.6 4B                | Q8_0                 | 131k          |                              |
| Gemma 4 E4B IT               | MLX Q4               | 131k          |                              |

## API

The window is the one the run was at. Reika reads a hosted endpoint's window from the models.dev
catalog, per provider, so a number here can be older than what a provider reports today; a row tested
before that lookup existed was set by hand with `REIKA_CONTEXT_WINDOW`.

| Model               | Provider               | Window |
| ------------------- | ---------------------- | ------ |
| MiniMax M3.1 Flash  | OpenCode Go            | 1M     |
| MiMo V2.6 Pro       | OpenCode Go            | 1M     |
| MiMo V2.6 Flash     | OpenCode Go            | 1M     |
| GLM 5.3 Flash       | OpenCode Go            | 1M     |
| DeepSeek V4.1 Flash | OpenCode Go            | 1M     |
| GLM 5.2             | OpenRouter             | 128k   |
| GLM 5.2             | OpenCode Go            | 1M     |
| Kimi K3.1 Pro       | OpenCode Go            | 1M     |
| Kimi K3             | MoonshotAI             | 1M     |
| Kimi K2.6           | MoonshotAI             | 256k   |
| Kimi K2.5           | MoonshotAI             | 256k   |
| Kimi K2.5           | OpenRouter             | 16k    |
| DeepSeek V4 Flash   | OpenRouter             | 128k   |
| DeepSeek V4 Flash   | OpenCode Go            | 1M     |
| Laguna XS 2.1       | OpenRouter             | 128k   |
| Laguna M.1          | OpenRouter             | 128k   |
| StepFun 3.5 Flash   | OpenRouter, NVIDIA NIM | 16k    |
| StepFun 3.7 Flash   | NVIDIA NIM             | 128k   |
