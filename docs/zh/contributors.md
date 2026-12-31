# 贡献者

> 本页是[英文页面](../contributors.md)的简体中文译文。英文为准，译文可能滞后。

<!-- translated-from: c4c13c0 -->

[← README](../../README.md)

Reika 由一位开发者构建和维护，并有领域维护者协助，也有不少人帮助它变得更好。衷心感谢这里的每一位，以及每一位在本地 AI 工作流中使用 Reika 的人。

## 领域维护者

领域维护者是 Reika 某一部分的联系人，负责审查该部分的 issue 和 pull request。最终合并由 [@alexwkleung](https://github.com/alexwkleung) 决定。

- [@CoolCoder54323](https://github.com/CoolCoder54323)：Linux OCR

## 代码与文档

- [@xiaoyu607](https://github.com/xiaoyu607)：安装前页面的简体中文翻译，以及文档站点的本地化（[#700](https://github.com/alexwkleung/reika/pull/700)）
- [@zlc-131](https://github.com/zlc-131)：支持页面的简体中文翻译（[#784](https://github.com/alexwkleung/reika/pull/784)）
- [@CoolCoder54323](https://github.com/CoolCoder54323)：在 Linux 上使用本地 `tesseract` 对图片进行 OCR（[#1239](https://github.com/alexwkleung/reika/pull/1239)）
- [@saurabhbhoir456](https://github.com/saurabhbhoir456)：`tesseract` OCR 拒绝处理非图片文件（[#1301](https://github.com/alexwkleung/reika/pull/1301)），OCR 语言标签支持 `eng-US` 和 `zho` 写法（[#1302](https://github.com/alexwkleung/reika/pull/1302)），未安装 `rg` 时提示改用 `grep`（[#1303](https://github.com/alexwkleung/reika/pull/1303)），支持在 Linux 和 WSL 上粘贴剪贴板图片（[#1304](https://github.com/alexwkleung/reika/pull/1304)）
- [@SaberElixis](https://github.com/SaberElixis)：粘贴的扫描版 PDF 无法保存识别文本时，仍会给出已保存 PDF 的路径（[#1500](https://github.com/alexwkleung/reika/pull/1500)）

## 审查、报告与测试

- [u/JesseWebDotCom](https://www.reddit.com/user/JesseWebDotCom)：在发布帖中发表了对 0.1.0 的安全审查。由此带来了 0.2.0 中对项目 `.env` 的修复（[#709](https://github.com/alexwkleung/reika/pull/709)），以及 [#706](https://github.com/alexwkleung/reika/issues/706)–[#708](https://github.com/alexwkleung/reika/issues/708) 中的沙箱加固。他们还在 M4 Pro 24GB 上将 Reika 与其他编程智能体（Aider、OpenCode、Codex CLI）做了对比。
- [u/Feisty-Ambassador215](https://www.reddit.com/user/Feisty-Ambassador215)：一份早期报告，介绍了在 Ornith 1.5 9B 上日常使用 Reika 的情况

## 加入名单

合并的 pull request 会在这里和[更新日志](../../CHANGELOG.md)中致谢。能改变 Reika 行为的报告和审查同样算数：[支持项目](support.md)列出了最有帮助的几种方式，在你的硬件上跑出的结果可以分享到[测试者 issue](https://github.com/alexwkleung/reika/issues/791)。无论大小，任何贡献都欢迎。
