import ignore from 'ignore';
import { describe, expect, it } from 'vitest';
import type { Config, ContextBundle } from '../types.js';
import { buildBasicPrompt, buildSystemPrompt } from './prompt.js';
import { contextNoticeScope } from './contextpressure.js';

// Basic mode (#1474): plain conversation. The request carries the messages and one line — no tools
// and no project context — so most of what is asserted here is absence, which nothing but a test
// keeps from creeping back in.

function makeBundle(): ContextBundle {
  return {
    projectSummary: 'Top-level entries: src/, package.json, AGENTS.md',
    repoMap: 'src/agent/loop.ts\nsrc/ui/App.tsx',
    instructions: 'Always run the linter before committing.',
    cwd: '/repo',
    hash: 'test',
    fileIndex: [],
    ignore: ignore(),
    skills: [],
  };
}

describe('basic system prompt', () => {
  it('is one line, with nothing from the bundle in it', () => {
    const p = buildSystemPrompt({ bundle: makeBundle(), basic: true });
    expect(p).toBe(buildBasicPrompt());
    expect(p).not.toContain('\n');
    for (const absent of [
      'Working directory',
      'Project:',
      'Repo map:',
      'Project instructions:',
      'Top-level entries',
      'src/agent/loop.ts',
      'Always run the linter',
    ]) {
      expect(p).not.toContain(absent);
    }
  });

  it('names no tool at all', () => {
    const p = buildSystemPrompt({ bundle: makeBundle(), basic: true });
    for (const tool of ['read', 'list', 'grep', 'glob', 'bash', 'edit', 'write', 'subagent']) {
      expect(p).not.toMatch(new RegExp(`\\b${tool}\\b`));
    }
    expect(p).not.toContain('Rules:');
  });

  it('wins over the minimal and grind flags it is never set beside', () => {
    // The three flags are mutually exclusive by construction (one mode per turn); the guard here
    // is that `basic` is checked, not silently dropped into the agent prompt.
    expect(buildSystemPrompt({ bundle: makeBundle(), basic: true })).toBe(buildBasicPrompt());
  });
});

describe('basic mode routing', () => {
  it('runs as an agent turn with a one-line prompt and no tool list', async () => {
    const { isBasicPrompt, turnPromptMode, turnTools } = await import('./modes.js');
    expect(turnPromptMode('basic')).toBe('agent');
    expect(isBasicPrompt('basic')).toBe(true);
    expect(isBasicPrompt('agent')).toBe(false);
    const lists = { agent: 'A', plan: 'P', chat: 'C', basic: 'B', minimal: 'M', grind: 'G' };
    expect(turnTools('basic', lists)).toBe('B');
  });

  it('carries no tools', async () => {
    const { basicTools } = await import('../tools/index.js');
    expect(basicTools()).toEqual([]);
  });

  it('is outside the context-pressure notice, whose advice is all about tools', () => {
    expect(contextNoticeScope({ promptMode: 'agent', basicPrompt: true })).toBe(false);
    expect(contextNoticeScope({ promptMode: 'agent', basicPrompt: false })).toBe(true);
  });

  it('keys the warm cache apart from agent despite sharing a promptMode', async () => {
    const { warmKey } = await import('./warm.js');
    const config: Config = {
      baseURL: 'http://127.0.0.1:1/v1',
      apiKey: 'x',
      model: 'test',
      models: ['test'],
      maxTurns: 10,
      repoMapBudget: 1000,
      autoApprove: 'bypass',
      profiles: {},
      minGenTokens: 1024,
      maxSearchesPerTurn: 0,
      maxFetchesPerTurn: 0,
      bashTimeoutMs: 5000,
      bashIdleMs: 5000,
      pasteFetch: 'off',
      skillAuto: 'off',
      anon: false,
      sandbox: false,
    } as Config;
    const ctx = {
      history: [{ role: 'user' as const, content: 'hi' }],
      bundle: makeBundle(),
      config,
      tools: [],
      promptMode: 'agent' as const,
      calibration: 1,
    };
    const base = warmKey(ctx);
    expect(warmKey({ ...ctx, basicPrompt: true })).not.toBe(base);
  });
});
