import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '../types.js';
import { compactThreshold } from '../agent/compaction.js';
import {
  TITLE_MAX_CHARS,
  buildTranscriptMeta,
  TRANSCRIPT_VERSION,
  deriveTitle,
  formatModeRuns,
  formatModelRuns,
  formatUsageHeader,
  renderTxt,
  saveTranscript,
  serializeJsonl,
  summarizeModels,
  summarizeModes,
  type TranscriptMeta,
  type TranscriptUsage,
} from './transcript.js';

const META: TranscriptMeta = {
  version: TRANSCRIPT_VERSION,
  savedAt: '2026-06-28T14:03:12.000Z',
  model: 'qwen2.5-coder',
  baseURL: 'http://localhost:11434/v1',
  cwd: '/repo',
  messageCount: 0,
  mode: 'agent',
};

// One of every variant, so a renderer change that forgets a role is caught.
const ALL_ROLES: Message[] = [
  { role: 'user', content: 'hi', display: 'hi' },
  {
    role: 'assistant',
    content: 'done',
    reasoning: 'let me think',
    toolCalls: [{ id: 't1', name: 'read', args: { path: 'a.ts' } }],
    sources: ['https://example.com'],
    durationMs: 12000,
  },
  {
    role: 'tool',
    callId: 't1',
    summary: 'Read a.ts (40 lines)',
    payload: 'the full file contents',
    payloadId: 'abc123',
    command: { text: 'ls', outputTail: 'a.ts', outputTruncated: false },
  },
  { role: 'shell', command: 'pwd', output: '/repo' },
  { role: 'system', content: 'cwd is now /repo', tone: 'info' },
  { role: 'error', content: 'boom' },
  { role: 'compaction', content: 'recap of earlier turns' },
];

describe('serializeJsonl', () => {
  it('writes a meta header line then one JSON object per message', () => {
    const lines = serializeJsonl(ALL_ROLES, META).trimEnd().split('\n');
    expect(lines.length).toBe(ALL_ROLES.length + 1);
    const meta = JSON.parse(lines[0]) as TranscriptMeta;
    expect(meta.version).toBe(TRANSCRIPT_VERSION);
    expect(meta.model).toBe('qwen2.5-coder');
  });

  it('round-trips every message line back to a parseable object', () => {
    const lines = serializeJsonl(ALL_ROLES, META).trimEnd().split('\n').slice(1);
    const parsed = lines.map(l => JSON.parse(l) as Message);
    expect(parsed.map(m => m.role)).toEqual(ALL_ROLES.map(m => m.role));
  });

  it('keeps full tool payloads (losslessness vs the TUI summary)', () => {
    const tool = serializeJsonl([ALL_ROLES[2]], META).trimEnd().split('\n')[1];
    expect(JSON.parse(tool).payload).toBe('the full file contents');
  });

  it('redacts secrets by default', () => {
    const msg: Message = {
      role: 'tool',
      callId: 't1',
      summary: 'ran',
      command: {
        text: 'notarytool --apple-id me@x.com',
        outputTail: 'appleId=me@x.com',
        outputTruncated: false,
      },
    };
    const out = serializeJsonl([msg], META);
    expect(out).not.toContain('me@x.com');
    expect(out).toContain('<redacted>');
  });

  it('preserves secrets verbatim when redact:false', () => {
    const msg: Message = { role: 'user', content: 'appleId=me@x.com' };
    expect(serializeJsonl([msg], META, { redact: false })).toContain('me@x.com');
  });
});

// A saved transcript is the artifact that actually gets shared, so it must scrub paths at least
// as hard as the scrollback does.
describe('transcript path scrubbing', () => {
  const HOME = homedir();

  it('collapses the cwd prefix in message bodies', () => {
    const msg: Message = { role: 'system', content: 'wrote /repo/src/a.ts' };
    expect(renderTxt([msg], META)).toContain('wrote src/a.ts');
  });

  it('collapses the home prefix in message bodies', () => {
    const msg: Message = { role: 'error', content: `ENOENT: ${HOME}/notes/x.md` };
    const txt = renderTxt([msg], META);
    expect(txt).toContain('~/notes/x.md');
    expect(txt).not.toContain(HOME);
  });

  it('scrubs shell commands and output', () => {
    const msg: Message = { role: 'shell', command: `ls ${HOME}/x`, output: `${HOME}/x/y.ts` };
    const out = serializeJsonl([msg], META);
    expect(out).not.toContain(HOME);
    expect(out).toContain('~/x');
  });

  it('scrubs tool-call args and payloads', () => {
    const msg: Message = {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'read', args: { path: '/repo/src/deep.ts' } }],
    };
    expect(serializeJsonl([msg], META)).toContain('src/deep.ts');
    expect(serializeJsonl([msg], META)).not.toContain('/repo/src/deep.ts');
  });

  it('collapses the meta cwd in both formats without emptying it', () => {
    const meta = { ...META, cwd: `${HOME}/Git/proj` };
    expect(renderTxt([], meta)).toContain('# cwd:      ~/Git/proj');
    const placed = { ...meta, repo: `${HOME}/Git/proj/.git`, rel: 'packages/a' };
    expect(serializeJsonl([], placed)).not.toContain(HOME);
    expect(serializeJsonl([], placed, { redact: false })).toContain(placed.repo);
    expect(JSON.parse(serializeJsonl([], meta).split('\n')[0]).cwd).toBe('~/Git/proj');
  });

  it('leaves paths verbatim when redact:false', () => {
    const msg: Message = { role: 'system', content: '/repo/src/a.ts' };
    const meta = { ...META, cwd: `${HOME}/Git/proj` };
    expect(renderTxt([msg], meta, { redact: false })).toContain('/repo/src/a.ts');
    expect(renderTxt([msg], meta, { redact: false })).toContain(`# cwd:      ${HOME}/Git/proj`);
  });

  it('still redacts secrets when a path sits alongside one', () => {
    const msg: Message = { role: 'system', content: '/repo/build: appleId=me@x.com' };
    const txt = renderTxt([msg], META);
    expect(txt).toContain('build: appleId=<redacted>');
    expect(txt).not.toContain('/repo/build');
  });
});

describe('renderTxt', () => {
  it('renders every role without throwing and labels the turns', () => {
    const txt = renderTxt(ALL_ROLES, META);
    expect(txt).toContain('# reika transcript');
    expect(txt).toContain('You:');
    expect(txt).toContain('Reika:');
    expect(txt).toContain('Thinking:');
    expect(txt).toContain('⏺︎ Read(path="a.ts")');
    expect(txt).toContain('↳ Read a.ts');
    expect(txt).toContain('System:');
    expect(txt).toContain('Error:');
    expect(txt).toContain('Sources: https://example.com');
  });

  it('renders the tail of a tag-cut thinking block under Thinking, not Reika', () => {
    // The endpoint's reasoning parser ends the thinking channel at a literal tag the model wrote
    // in its own prose; the rest of the thought arrives as `content`. Both the .txt and the .jsonl
    // carry the fold so a saved transcript reads the way scrollback does.
    const msg: Message = {
      role: 'assistant',
      reasoning: 'the parser cut the think block at a literal `',
      content: '` the model wrote inside its own reasoning.',
      toolCalls: [{ id: 't1', name: 'bash', args: { command: 'ls' } }],
    };
    const txt = renderTxt([msg], META);
    expect(txt).toContain('Thinking:');
    expect(txt).not.toContain('Reika:');
    expect(txt).toContain('` the model wrote inside its own reasoning.');

    const record = JSON.parse(serializeJsonl([msg], META).trimEnd().split('\n')[1]) as Message & {
      content: string;
      reasoning?: string;
    };
    expect(record.content).toBe('');
    expect(record.reasoning).toContain('` the model wrote inside its own reasoning.');
  });

  it('redacts secrets by default and honors redact:false', () => {
    const msg: Message = { role: 'system', content: 'appleId=me@x.com' };
    expect(renderTxt([msg], META)).not.toContain('me@x.com');
    expect(renderTxt([msg], META, { redact: false })).toContain('me@x.com');
  });

  // #1363: the .txt is the shareable copy of the screen, so it draws the same preview the terminal
  // cuts; the .jsonl underneath keeps the whole description, scrubbed.
  it('writes the start of what the vision model said under the read row', () => {
    const long = 'checkout latency '.repeat(40).trimEnd();
    const msg: Message = {
      role: 'tool',
      callId: 't1',
      summary: 'Read report.pdf lines 1-300 of 692',
      rowNote: 'described page 9',
      visionNotes: [{ label: 'Page 9', text: long }],
    };
    const txt = renderTxt([msg], META);
    expect(txt).toContain('    Page 9: checkout latency');
    expect(txt).toMatch(/…\n/);
    expect(txt.match(/checkout/g)!.length).toBeLessThan(40);
    const record = JSON.parse(serializeJsonl([msg], META).trimEnd().split('\n')[1]) as Message & {
      visionNotes?: { label?: string; text: string }[];
    };
    expect(record.visionNotes?.[0]?.text).toBe(long);
  });

  it('scrubs a path the vision model read off a screenshot', () => {
    const msg: Message = {
      role: 'tool',
      callId: 't1',
      summary: 'Read shots/home.png: image (image/png, 35270 bytes), described by the vision model',
      visionNotes: [{ text: `saved to ${homedir()}/notes/x.md` }],
    };
    expect(renderTxt([msg], META)).toContain('~/notes/x.md');
    expect(serializeJsonl([msg], META)).not.toContain(homedir());
  });

  it('writes the files a bash command changed under its chip, capped the way the UI caps them', () => {
    const msg: Message = {
      role: 'tool',
      callId: 't1',
      summary: "Ran: sed -i '' s/a/b/ x.ts (0 bytes output)",
      command: { text: "sed -i '' s/a/b/ x.ts", outputTail: '', outputTruncated: false },
      changes: {
        files: [
          {
            path: 'x.ts',
            kind: 'modified',
            hunks: [{ text: '  ctx\n- a\n+ b', startLine: 1, oldStartLine: 1 }],
            added: 1,
            removed: 1,
            omitted: 4,
          },
        ],
        more: 2,
      },
    };
    const txt = renderTxt([msg], META);
    expect(txt).toContain('    x.ts (+1 -1)');
    expect(txt).toContain('    - a\n    + b');
    expect(txt).toContain('…(4 more lines)');
    expect(txt).toContain('…2 more files changed');
  });
});

// A session that starts in agent mode, drops to shell, plans, then implements — the arc the mode
// timeline exists to record.
const MIXED_MODES: Message[] = [
  { role: 'user', content: 'fix the parser', mode: 'agent' },
  { role: 'assistant', content: 'on it' },
  { role: 'user', content: 'and the tests', mode: 'agent' },
  { role: 'shell', command: 'npm test', output: '2 failed' },
  { role: 'user', content: '/plan', meta: true },
  { role: 'user', content: 'plan the rewrite', mode: 'plan' },
  { role: 'user', content: 'do it', mode: 'agent' },
];

describe('summarizeModes', () => {
  it('collapses consecutive turns in the same mode into runs, in order', () => {
    expect(summarizeModes(MIXED_MODES)).toEqual([
      { mode: 'agent', from: 1, to: 2 },
      { mode: 'shell', from: 3, to: 3 },
      { mode: 'plan', from: 4, to: 4 },
      { mode: 'agent', from: 5, to: 5 },
    ]);
  });

  it('does not count command echoes as turns', () => {
    // The `/plan` echo sits between turns 3 and 4; counting it would push every later turn
    // number out by one and attribute plan mode to the wrong prompt.
    const runs = summarizeModes(MIXED_MODES);
    expect(runs.find(r => r.mode === 'plan')).toEqual({ mode: 'plan', from: 4, to: 4 });
  });

  it('skips untagged turns instead of guessing, and does not merge across the gap', () => {
    const runs = summarizeModes([
      { role: 'user', content: 'a', mode: 'agent' },
      { role: 'user', content: 'b' },
      { role: 'user', content: 'c', mode: 'agent' },
    ]);
    expect(runs).toEqual([
      { mode: 'agent', from: 1, to: 1 },
      { mode: 'agent', from: 3, to: 3 },
    ]);
  });

  it('records nothing for a conversation with no turns', () => {
    expect(summarizeModes([{ role: 'system', content: 'New session' }])).toEqual([]);
  });
});

describe('formatModeRuns', () => {
  it('renders the arc with singular and ranged turn numbers', () => {
    expect(formatModeRuns(summarizeModes(MIXED_MODES))).toBe(
      'agent (turns 1-2) → shell (turn 3) → plan (turn 4) → agent (turn 5)',
    );
  });

  it('says so when nothing was recorded', () => {
    expect(formatModeRuns([])).toBe('(none recorded)');
  });
});

describe('mode in the saved record', () => {
  it('puts the save-time mode and the derived timeline in the jsonl meta line', () => {
    const meta = JSON.parse(serializeJsonl(MIXED_MODES, { ...META, mode: 'plan' }).split('\n')[0]);
    expect(meta.mode).toBe('plan');
    expect(meta.modes).toEqual(summarizeModes(MIXED_MODES));
  });

  it('keeps each turn tagged in the jsonl so a reader never has to count', () => {
    const lines = serializeJsonl(MIXED_MODES, META).trimEnd().split('\n').slice(1);
    const parsed = lines.map(l => JSON.parse(l) as Message);
    expect(parsed.filter(m => m.role === 'user').map(m => (m as { mode?: string }).mode)).toEqual([
      'agent',
      'agent',
      undefined,
      'plan',
      'agent',
    ]);
  });

  it('headers the txt with the save-time mode and the arc', () => {
    const txt = renderTxt(MIXED_MODES, { ...META, mode: 'plan' });
    expect(txt).toContain('# mode:     plan (at save)');
    expect(txt).toContain(`# modes:    ${formatModeRuns(summarizeModes(MIXED_MODES))}`);
  });

  it('labels each txt turn with its own mode, and leaves untagged ones bare', () => {
    const txt = renderTxt(MIXED_MODES, META);
    expect(txt).toContain('You [agent]:');
    expect(txt).toContain('You [plan]:');
    // The `/plan` echo ran between turns — it has no mode of its own to claim.
    expect(txt).toContain('You:\n  /plan');
  });
});

// A session launched on one model and switched midway: the header's `model` is the one that ran
// last, so the turns each model produced are recorded as runs beside it.
const SWITCHED_MODELS: Message[] = [
  { role: 'user', content: 'fix the parser', mode: 'agent', model: 'qwen3.8-27b' },
  { role: 'assistant', content: 'on it' },
  { role: 'user', content: 'and the tests', mode: 'agent', model: 'qwen3.8-27b' },
  { role: 'shell', command: 'npm test', output: '2 failed' },
  { role: 'user', content: '/model kimi', meta: true },
  { role: 'user', content: 'ship it', mode: 'agent', model: 'kimi-k3' },
];

describe('summarizeModels', () => {
  it('collapses consecutive turns on one model into runs, and splits where it changed', () => {
    expect(summarizeModels(SWITCHED_MODELS)).toEqual([
      { model: 'qwen3.8-27b', from: 1, to: 2 },
      { model: 'kimi-k3', from: 4, to: 4 },
    ]);
  });

  it('numbers turns as summarizeModes does, so the two timelines line up', () => {
    // Turn 3 is the shell command: it takes a number and claims no model, which is why the second
    // run starts at 4 rather than 3 — and why the modes' `shell` run is turn 3 too.
    const modes = summarizeModes(SWITCHED_MODELS);
    expect(modes.find(r => r.mode === 'shell')).toEqual({ mode: 'shell', from: 3, to: 3 });
    expect(summarizeModels(SWITCHED_MODELS).at(-1)).toEqual({ model: 'kimi-k3', from: 4, to: 4 });
  });

  it('leaves untagged turns out instead of guessing, and does not merge across the gap', () => {
    const runs = summarizeModels([
      { role: 'user', content: 'a', model: 'qwen3.8-27b' },
      { role: 'user', content: 'b' },
      { role: 'user', content: 'c', model: 'qwen3.8-27b' },
    ]);
    expect(runs).toEqual([
      { model: 'qwen3.8-27b', from: 1, to: 1 },
      { model: 'qwen3.8-27b', from: 3, to: 3 },
    ]);
  });

  it("keeps one run across a subagent's task, numbered as the modes number it", () => {
    const messages: Message[] = [
      { role: 'user', content: 'a', mode: 'agent', model: 'qwen3.8-27b' },
      { role: 'user', content: 'task', mode: 'agent', nested: true },
      { role: 'user', content: 'b', mode: 'agent', model: 'qwen3.8-27b' },
    ];
    expect(summarizeModels(messages)).toEqual([{ model: 'qwen3.8-27b', from: 1, to: 3 }]);
    expect(summarizeModes(messages)).toEqual([{ mode: 'agent', from: 1, to: 3 }]);
  });

  it('records nothing for a conversation with no turns', () => {
    expect(summarizeModels([{ role: 'system', content: 'New session' }])).toEqual([]);
  });
});

describe('formatModelRuns', () => {
  it('renders the arc with singular and ranged turn numbers', () => {
    expect(formatModelRuns(summarizeModels(SWITCHED_MODELS))).toBe(
      'qwen3.8-27b (turns 1-2) → kimi-k3 (turn 4)',
    );
  });

  it('says so when nothing was recorded, never naming the save-time model', () => {
    expect(formatModelRuns([])).toBe('(none recorded)');
  });
});

describe('model in the saved record', () => {
  it('puts the per-turn model on the prompts the session stamped it on', () => {
    const lines = serializeJsonl(SWITCHED_MODELS, META).trimEnd().split('\n').slice(1);
    const parsed = lines.map(l => JSON.parse(l) as Message);
    expect(parsed.filter(m => m.role === 'user').map(m => (m as { model?: string }).model)).toEqual(
      ['qwen3.8-27b', 'qwen3.8-27b', undefined, 'kimi-k3'],
    );
  });

  it('headers both the jsonl and the txt with the derived arc', () => {
    const meta = JSON.parse(serializeJsonl(SWITCHED_MODELS, META).split('\n')[0]);
    expect(meta.modelRuns).toEqual(summarizeModels(SWITCHED_MODELS));
    const txt = renderTxt(SWITCHED_MODELS, META);
    expect(txt).toContain(`# models:   ${formatModelRuns(summarizeModels(SWITCHED_MODELS))}`);
    // The single `model` is marked as the save-time one, as the `mode` line already is.
    expect(txt).toContain(`# model:    ${META.model} (at save)`);
  });

  it('scrubs a model id that is a local path everywhere it is written', () => {
    const model = join(homedir(), 'models', 'qwen.gguf');
    const msgs: Message[] = [{ role: 'user', content: 'hi', mode: 'agent', model }];
    const meta = { ...META, model };
    for (const out of [serializeJsonl(msgs, meta), renderTxt(msgs, meta)]) {
      expect(out).not.toContain(homedir());
      expect(out).toContain('~/models/qwen.gguf');
    }
    expect(serializeJsonl(msgs, meta, { redact: false })).toContain(model);
  });

  it('writes an empty timeline for a transcript saved before turns carried a model', () => {
    const meta = JSON.parse(serializeJsonl(MIXED_MODES, META).split('\n')[0]);
    expect(meta.modelRuns).toEqual([]);
  });
});

describe('title in the saved record', () => {
  it('is the first typed prompt, in both headers', () => {
    const meta = JSON.parse(serializeJsonl(MIXED_MODES, META).split('\n')[0]);
    expect(meta.title).toBe('fix the parser');
    expect(renderTxt(MIXED_MODES, META)).toContain('# title:    fix the parser');
  });

  it('skips command echoes and harness nudges, which are not turns', () => {
    expect(
      deriveTitle([
        { role: 'system', content: 'cwd is now /repo' },
        { role: 'user', content: '/plan', meta: true },
        { role: 'user', content: 'nudge', harness: true },
        { role: 'user', content: 'plan the rewrite', mode: 'plan' },
      ]),
    ).toBe('plan the rewrite');
  });

  it('prefers display over content, so a skill turn is titled by what was typed', () => {
    expect(
      deriveTitle([{ role: 'user', content: 'the whole skill body…', display: '/issue 309' }]),
    ).toBe('/issue 309');
  });

  it('takes the first non-blank line, collapses whitespace, and caps the length', () => {
    expect(deriveTitle([{ role: 'user', content: '\n\n  fix   the\tparser \nand more' }])).toBe(
      'fix the parser',
    );
    const long = 'x'.repeat(TITLE_MAX_CHARS + 20);
    const title = deriveTitle([{ role: 'user', content: long }])!;
    expect(title.length).toBe(TITLE_MAX_CHARS);
    expect(title.endsWith('…')).toBe(true);
  });

  it('is absent, not empty, when nothing was typed', () => {
    const msgs: Message[] = [{ role: 'system', content: 'cwd is now /repo' }];
    expect(deriveTitle(msgs)).toBeUndefined();
    expect('title' in JSON.parse(serializeJsonl(msgs, META).split('\n')[0])).toBe(false);
    expect(renderTxt(msgs, META)).not.toContain('# title:');
  });

  it('is scrubbed like the body, and verbatim under redact:false', () => {
    const meta = { ...META, cwd: '/Users/someone/Git/proj' };
    const msgs: Message[] = [{ role: 'user', content: 'read /Users/someone/Git/proj/src/a.ts' }];
    expect(JSON.parse(serializeJsonl(msgs, meta).split('\n')[0]).title).toBe('read src/a.ts');
    expect(JSON.parse(serializeJsonl(msgs, meta, { redact: false }).split('\n')[0]).title).toBe(
      'read /Users/someone/Git/proj/src/a.ts',
    );
  });
});

describe('saveTranscript', () => {
  it('writes a .jsonl and a .txt with the same base name and returns both paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reika-transcript-'));
    const { jsonlPath, txtPath } = await saveTranscript(dir, ALL_ROLES, META);
    expect(jsonlPath.endsWith('.jsonl')).toBe(true);
    expect(txtPath.endsWith('.txt')).toBe(true);
    expect(jsonlPath.slice(0, -6)).toBe(txtPath.slice(0, -4));
    const files = await readdir(dir);
    expect(files.length).toBe(2);
    const jsonl = await readFile(jsonlPath, 'utf8');
    expect(JSON.parse(jsonl.split('\n')[0]).version).toBe(TRANSCRIPT_VERSION);
    expect(await readFile(txtPath, 'utf8')).toContain('# reika transcript');
  });

  it('creates the history directory if it does not exist', async () => {
    const dir = join(await mkdtemp(join(tmpdir(), 'reika-transcript-')), 'nested', 'history');
    const { jsonlPath } = await saveTranscript(dir, ALL_ROLES, META);
    expect(await readFile(jsonlPath, 'utf8')).toContain('"role"');
  });
});

// The status line's numbers, carried into the file so a shared transcript doesn't need the footer
// pasted next to it (#199).
describe('usage in the saved record', () => {
  const USAGE: TranscriptUsage = {
    turns: 7,
    promptTokens: 1_250_900,
    completionTokens: 34_100,
    cachedTokens: 900_000,
    contextTokens: 45_000,
    contextWindow: 128_000,
    lastCachedTokens: 40_000,
  };

  it('renders turns, sent/received, ctx and cache in the .txt header', () => {
    const txt = renderTxt([], { ...META, usage: USAGE });
    expect(txt).toContain('# turns:    7');
    expect(txt).toContain('# tokens:   1.3M↑ 34k↓ (session total, 900k from cache)');
    expect(txt).toContain('# ctx:      45k/128k (35%)');
    expect(txt).toContain('# cache:    89% of the last prompt (40k)');
  });

  it('marks estimated totals in both the .txt and the JSONL header', () => {
    const usage = { ...USAGE, tokensEstimated: true };
    expect(renderTxt([], { ...META, usage })).toContain('# tokens:   ~1.3M↑ ~34k↓ (session total');
    const meta = JSON.parse(serializeJsonl([], { ...META, usage }).split('\n')[0]);
    expect(meta.usage.tokensEstimated).toBe(true);
  });

  it('carries the raw counts in the JSONL meta line', () => {
    const meta = JSON.parse(serializeJsonl([], { ...META, usage: USAGE }).split('\n')[0]);
    expect(meta.usage).toEqual(USAGE);
  });

  it('omits the whole block when the caller tracked no usage', () => {
    const txt = renderTxt([], META);
    expect(txt).not.toContain('# turns:');
    expect(txt).not.toContain('# tokens:');
    expect(txt).not.toContain('# ctx:');
    expect(JSON.parse(serializeJsonl([], META).split('\n')[0]).usage).toBeUndefined();
  });

  it('drops the ctx and cache lines before the first call, keeping the counts', () => {
    const lines = formatUsageHeader({ turns: 0, promptTokens: 0, completionTokens: 0 });
    expect(lines).toEqual(['# turns:    0', '# tokens:   0↑ 0↓ (session total)']);
  });

  // A provider that reports no cache hits must leave the fields undefined rather than report 0%,
  // so "cache 0%" always means a real cold prompt.
  it('omits the cache figures when the provider reported none', () => {
    const lines = formatUsageHeader({
      turns: 2,
      promptTokens: 8000,
      completionTokens: 400,
      contextTokens: 8000,
      contextWindow: 32_000,
    });
    expect(lines.join('\n')).not.toContain('cache');
    expect(lines).toContain('# ctx:      8.0k/32k (25%)');
  });

  it('shows the bare context size when the window is unknown, and flags an estimate', () => {
    const lines = formatUsageHeader({
      turns: 1,
      promptTokens: 0,
      completionTokens: 0,
      contextTokens: 12_000,
      contextEstimated: true,
    });
    expect(lines).toContain('# ctx:      12k (estimated)');
  });

  it('flags an estimate alongside the fill when the window is known', () => {
    const lines = formatUsageHeader({
      turns: 1,
      promptTokens: 0,
      completionTokens: 0,
      contextTokens: 16_000,
      contextWindow: 32_000,
      contextEstimated: true,
    });
    expect(lines).toContain('# ctx:      16k/32k (50%, estimated)');
  });

  it('measures the percent against the usable ceiling when the file carries one', () => {
    const lines = formatUsageHeader({
      turns: 11,
      promptTokens: 110_740,
      completionTokens: 12_702,
      contextTokens: 15_925,
      contextWindow: 24_000,
      contextUsable: 16_070,
    });
    // Matches the status line: the same state the raw-window gauge showed as 66%.
    expect(lines).toContain('# ctx:      16k/24k (99% of 16k)');
  });

  it('lists shrink counts and the events behind them, stamped by turn', () => {
    const lines = formatUsageHeader({
      turns: 9,
      promptTokens: 90_000,
      completionTokens: 8_000,
      contextTokens: 12_000,
      contextWindow: 24_000,
      contextUsable: 16_070,
      sheds: 2,
      folds: 1,
      shrinkEvents: [
        { kind: 'age', turn: 1, round: 4, marked: 6, bulk: 3, crumbs: 2, kept: 1, short: 0 },
        { kind: 'age', turn: 1, round: 9, marked: 4, bulk: 4, crumbs: 0, kept: 2, short: 812 },
        { kind: 'fold', turn: 1, round: 9, removed: 14, recapChars: 6_120 },
      ],
    });
    expect(lines).toContain('# shrink:   2 sheds · 1 fold');
    expect(lines).toContain('#   turn 1 round 4: shed 6 (bulk 3, crumbs 2, kept 1)');
    // `short` appears only when aging fell short of the watermark — the case that escalates to a
    // fold in the same round, which the next line then shows.
    expect(lines).toContain('#   turn 1 round 9: shed 4 (bulk 4, crumbs 0, kept 2, short 812)');
    expect(lines).toContain('#   turn 1 round 9: fold 14 → 6.1k recap');
  });

  it('omits the shrink block entirely when nothing shrank', () => {
    const lines = formatUsageHeader({
      turns: 1,
      promptTokens: 0,
      completionTokens: 0,
      contextTokens: 8_000,
      contextWindow: 32_000,
    });
    expect(lines.join('\n')).not.toContain('shrink');
  });
});

// A save taken while a turn was in flight (#226) ends at the last completed round. The record
// says so itself, so an agent handed the file reads a snapshot rather than a truncated session.
describe('mid-turn marker in the saved record', () => {
  it('carries midTurn on the jsonl meta line and a state line in the txt header', () => {
    const meta = { ...META, midTurn: true as const };
    expect(JSON.parse(serializeJsonl(MIXED_MODES, meta).split('\n')[0]).midTurn).toBe(true);
    expect(renderTxt(MIXED_MODES, meta)).toContain('# state:    mid-turn');
  });

  it('is absent from a save taken between turns', () => {
    expect(JSON.parse(serializeJsonl(MIXED_MODES, META).split('\n')[0]).midTurn).toBeUndefined();
    expect(renderTxt(MIXED_MODES, META)).not.toContain('# state:');
  });
});

describe('buildTranscriptMeta', () => {
  const base = {
    msgs: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'done' },
    ] as Message[],
    model: 'm',
    baseURL: 'http://localhost:1/v1',
    cwd: '/repo',
    mode: 'agent' as const,
    midTurn: false,
  };
  const status = {
    totals: { promptTokens: 100, completionTokens: 20, cachedTokens: 40 },
    lastUsage: { promptTokens: 60, completionTokens: 5, cachedTokens: 30 },
    estimatedContext: 55,
    shrink: { sheds: 0, folds: 0 },
    shrinkEvents: [],
  };

  it('carries the status line: last call, cache, window and the shed ceiling', () => {
    const meta = buildTranscriptMeta({
      ...base,
      status: { ...status, contextWindow: 10_000, minGenTokens: 2048 },
    });
    expect(meta.usage).toEqual({
      turns: 1,
      promptTokens: 100,
      completionTokens: 20,
      cachedTokens: 40,
      contextTokens: 60,
      contextWindow: 10_000,
      contextUsable: Math.round(compactThreshold(10_000, 2048)),
      lastCachedTokens: 30,
    });
    expect(meta.midTurn).toBeUndefined();
    expect(meta.messageCount).toBe(2);
  });

  it('falls back to the estimate, says so, and records shrink events', () => {
    const events = [{ kind: 'fold' as const, turn: 2, round: 1, removed: 4, recapChars: 900 }];
    const meta = buildTranscriptMeta({
      ...base,
      midTurn: true,
      status: { ...status, lastUsage: null, shrink: { sheds: 0, folds: 1 }, shrinkEvents: events },
    });
    expect(meta.usage).toMatchObject({
      contextTokens: 55,
      contextEstimated: true,
      folds: 1,
      shrinkEvents: events,
    });
    expect(meta.usage).not.toHaveProperty('lastCachedTokens');
    expect(meta.midTurn).toBe(true);
  });
});
