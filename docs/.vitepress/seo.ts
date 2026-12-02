import type { HeadConfig, PageData } from 'vitepress';

export const SITE_URL = 'https://reikacode.com';

// Per-page meta descriptions live here rather than in frontmatter, which GitHub renders as a table
// on every docs page. The landing page falls back to the site description in config.ts.
export const pageDescriptions: Record<string, string> = {
  'getting-started.md':
    'Install Reika with npm, pnpm or Homebrew, serve a model with llama.cpp, MLX or vLLM, or point it at a hosted API, and run your first turn.',
  'usage.md':
    "Reika's modes (agent, plan, minimal, vibe, grind, chat, shell), headless runs for scripts and CI, slash commands and session transcripts.",
  'web.md':
    'reika web serves the coding agent to a browser tab or its own app window on this machine: the page, session history, what is not supported yet, and how the local server is locked down.',
  'configuration.md':
    'Every REIKA_* setting: model profiles, context window, approvals, the macOS sandbox, web search, MCP servers and the experimental flags.',
  'tools.md':
    'The tools the Reika agent can call, from read, grep and edit to bash, web search and subagents, and when each one is registered.',
  'skills.md':
    'How Reika loads AGENTS.md instructions, turns Markdown skills into slash commands, and routes plain-English prompts to a skill.',
  'models.md':
    'Local quantized models and hosted API models Reika has been run against, with notes on what each one handled.',
  'platforms.md':
    'Running Reika on macOS, Linux and Windows (WSL): Node.js requirements, what differs per platform, and running on a weak machine.',
  'limitations.md':
    'Where a model still struggles with Reika: big tasks on small context windows, run-to-run variance, editing without the exact text, language-specific checks and platform differences.',
  'architecture.md':
    'How a Reika turn is put together: bootstrap, repo map, context management, prompt caching and what the harness does at each step.',
  'context.md':
    'How Reika divides a context window: the generation reserve, the shed point and target, folds, what survives them, and what changes with no known window.',
  'building-on-reika.md':
    "For harness builders: which of Reika's modules lift out whole, which ideas transfer as designs, what is small-model tuning, and the decisions that were measured.",
  'findings.md':
    'What running 8–35B models at Q2–Q4 on small context windows taught: what broke, what was tried and what held, with measurements.',
  'defaults.md':
    'How an experiment becomes a Reika default, and for each default whether it was measured, judged on risk, or is still waiting on a run.',
  'blog/index.md':
    'Engineering notes and measured findings from building Reika, a coding agent harness for small local models.',
  'support.md':
    'Reika is free and open source under Apache-2.0. Ways to fund the project, contribute, and get in touch.',
  'privacy.md':
    'Reika has no telemetry. Every network request it makes and every file it writes, and the setting that turns each one off.',
  'contributors.md':
    'The people who have contributed code, translations, security reviews and test reports to Reika.',
  // A translated zh page gets its own; one that shows the English text borrows the English one.
  'zh/models.md': 'Reika 已测试过的本地量化模型和托管 API 模型，并附有各模型表现的说明。',
  'zh/support.md': 'Reika 以 Apache-2.0 许可免费开源。这里是资助项目、参与贡献和联系作者的方式。',
  'zh/contributors.md': '为 Reika 贡献过代码、翻译、安全审查和测试报告的人。',
  'zh/platforms.md':
    '在 macOS、Linux 和 Windows（WSL）上运行 Reika：Node.js 要求、各平台差异，以及在性能较弱的机器上运行。',
  'zh/architecture.md':
    'Reika 的一轮交互如何组织：初始化、仓库映射、上下文管理、提示词缓存，以及框架在每一步做了什么。',
};

export function canonicalUrl(relativePath: string): string {
  const path = relativePath.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '');
  return `${SITE_URL}/${path}`;
}

// Marks a page and its zh translation as one page in two languages, so search engines show each
// language's readers their own copy instead of treating the two as unrelated pages.
export function languageAlternates(englishRelativePath: string): HeadConfig[] {
  const en = canonicalUrl(englishRelativePath);
  const zh = canonicalUrl(`zh/${englishRelativePath}`);
  return [
    ['link', { rel: 'alternate', hreflang: 'en', href: en }],
    ['link', { rel: 'alternate', hreflang: 'zh-CN', href: zh }],
    ['link', { rel: 'alternate', hreflang: 'x-default', href: en }],
  ];
}

// Link previews on HN, Reddit, X and chat apps read these, not the meta description.
export function socialHead(pageData: PageData, title: string, description: string): HeadConfig[] {
  const url = canonicalUrl(pageData.relativePath);
  const image = `${SITE_URL}/social-preview.png`;
  return [
    ['link', { rel: 'canonical', href: url }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'Reika' }],
    ['meta', { property: 'og:url', content: url }],
    ['meta', { property: 'og:title', content: title }],
    ['meta', { property: 'og:description', content: description }],
    ['meta', { property: 'og:image', content: image }],
    ['meta', { property: 'og:image:width', content: '1280' }],
    ['meta', { property: 'og:image:height', content: '640' }],
    [
      'meta',
      {
        property: 'og:image:alt',
        content: 'Reika, a coding agent CLI, editing a file in the terminal',
      },
    ],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:title', content: title }],
    ['meta', { name: 'twitter:description', content: description }],
    ['meta', { name: 'twitter:image', content: image }],
  ];
}

// Google's site name (the line above the URL in results) reads this first; without it the result
// falls back to the domain. Google only reads it on the home page.
export function siteNameHead(relativePath: string): HeadConfig[] {
  if (relativePath !== 'index.md') return [];
  const site = {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: 'Reika',
    alternateName: ['reikacode.com'],
    url: `${SITE_URL}/`,
  };
  return [['script', { type: 'application/ld+json' }, JSON.stringify(site)]];
}
