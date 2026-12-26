import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ignore from 'ignore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionChunk, ChatCompletionRequest } from '../provider/transport.js';
import { PayloadStore } from '../store/payloads.js';
import type { Config, Message, Tool } from '../types.js';

// Only the transport is faked: the mark is set by the client and acted on by the loop.
const h = vi.hoisted(() => ({
  replies: [] as ChatCompletionChunk[][],
  sent: [] as ChatCompletionRequest[],
}));
vi.mock('../provider/transport.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  streamChatCompletion: (opts: { body: ChatCompletionRequest }) => {
    h.sent.push(structuredClone(opts.body));
    const chunks = h.replies.shift() ?? reply([], 'stop', 'done');
    return (async function* () {
      yield* chunks;
    })();
  },
}));

const { runTurn } = await import('./loop.js');

const cwd = mkdtempSync(join(tmpdir(), 'reika-cutoff-'));

const config: Config = {
  baseURL: 'http://localhost',
  apiKey: 'x',
  model: 'test',
  models: ['test'],
  maxTurns: 10,
  repoMapBudget: 1000,
  autoApprove: 'bypass',
  subagentMaxTurns: 5,
  profiles: {},
  minGenTokens: 1024,
  reasoningRounds: 1,
  maxSearchesPerTurn: 0,
  maxFetchesPerTurn: 0,
  bashTimeoutMs: 5000,
  bashIdleMs: 5000,
  pasteFetch: 'off',
  skillAuto: 'off',
  anon: false,
  sandbox: false,
};

function reply(
  calls: { name: string; args: string }[],
  finish: 'length' | 'tool_calls' | 'stop',
  content = '',
): ChatCompletionChunk[] {
  return [
    ...(content ? [{ choices: [{ delta: { content } }] }] : []),
    ...calls.map((c, index) => ({
      choices: [
        {
          delta: {
            tool_calls: [{ index, id: `c${index}`, function: { name: c.name, arguments: c.args } }],
          },
        },
      ],
    })),
    { choices: [{ delta: {}, finish_reason: finish }] },
  ] as ChatCompletionChunk[];
}

async function run(...replies: ChatCompletionChunk[][]) {
  h.replies.push(...replies);
  const ran: string[] = [];
  const approvals: string[] = [];
  const messages: Message[] = [];
  const usage: number[] = [];
  const tool = (name: string): Tool => ({
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
    run: async (args, ctx) => {
      await ctx.requestApproval?.({ tool: name, title: name } as never);
      ran.push(`${name} ${JSON.stringify(args)}`);
      return { summary: `Ran: ${name}` };
    },
  });
  await runTurn({
    userInput: 'go',
    history: [],
    bundle: {
      projectSummary: '',
      repoMap: '',
      instructions: '',
      cwd,
      hash: 'test',
      fileIndex: [],
      ignore: ignore(),
      skills: [],
    },
    config,
    tools: [tool('write'), tool('bash'), tool('read'), tool('subagent')],
    payloads: new PayloadStore(),
    promptMode: 'agent',
    requestApproval: async () => {
      approvals.push('asked');
      return true;
    },
    onMessage: m => messages.push(m),
    onUsage: u => usage.push(u.completionTokens),
  });
  const summaries = messages.flatMap(m => (m.role === 'tool' ? [m.summary] : []));
  return { ran, approvals, summaries, usage };
}

describe('a tool call cut off before it was finished', () => {
  beforeEach(() => {
    h.replies.length = 0;
    h.sent.length = 0;
  });

  it('is not run, not asked about, and is explained to the model', async () => {
    const args = `{"path":"a.ts","content":"${'x'.repeat(9000)}`;
    const { ran, approvals, summaries } = await run(reply([{ name: 'write', args }], 'length'));
    expect(ran).toEqual([]);
    expect(approvals).toEqual([]);
    expect(summaries).toEqual([
      `write not run — cut off at the token limit after ${args.length} characters`,
    ]);
    const next = JSON.stringify(h.sent[1].messages);
    expect(next).toContain('Send a much shorter call');
    expect(next).toContain('a.ts');
    expect(next).not.toContain('x'.repeat(201));
  });

  it('is refused even when the engine closed its JSON', async () => {
    const { ran } = await run(
      reply([{ name: 'bash', args: '{"command":"rm -rf build/"}' }], 'length'),
    );
    expect(ran).toEqual([]);
  });

  it('leaves the finished calls before it to run', async () => {
    const { ran, summaries } = await run(
      reply(
        [
          { name: 'bash', args: '{"command":"ls"}' },
          { name: 'bash', args: '{"command":"grep -v' },
        ],
        'length',
      ),
    );
    expect(ran).toEqual(['bash {"command":"ls"}']);
    expect(summaries[1]).toContain('not run');
  });

  it('does not hold sibling reads when the cut call is a subagent', async () => {
    const { ran } = await run(
      reply(
        [
          { name: 'read', args: '{"path":"a.ts"}' },
          { name: 'subagent', args: '{"task":"trace' },
        ],
        'length',
      ),
    );
    expect(ran).toEqual(['read {"path":"a.ts"}']);
  });

  // Streamed in pieces, as an engine does; the check runs between them.
  function streamed(args: string, first: { name: string; args: string }[] = []) {
    const pieces = args.match(/[\s\S]{1,400}/g) ?? [];
    return [
      ...reply(first, 'tool_calls').slice(0, -1),
      ...pieces.map((piece, n) => ({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: first.length,
                  id: 'long',
                  function: { ...(n === 0 && { name: 'bash' }), arguments: piece },
                },
              ],
            },
          },
        ],
      })),
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ] as ChatCompletionChunk[];
  }
  const runaway = JSON.stringify({
    command: `grep -rn X src ${"| grep -v 'REIKA_MODEL' | grep -v 'REIKA_BASE_URL' ".repeat(400)}`,
  });

  it('is stopped mid-stream when its arguments repeat, and earlier calls still run', async () => {
    const { ran, summaries, usage } = await run(
      streamed(runaway, [{ name: 'read', args: '{"path":"a.ts"}' }]),
    );
    expect(ran).toEqual(['read {"path":"a.ts"}']);
    const stoppedAt = Number(/after (\d+) characters, it was repeating/.exec(summaries[1])?.[1]);
    expect(stoppedAt).toBeGreaterThanOrEqual(6000);
    expect(stoppedAt).toBeLessThan(8000);
    const next = JSON.stringify(h.sent[1].messages);
    expect(next).toContain('kept repeating the same text');
    expect(next).not.toContain('reached the token limit');
    // The stopped call's whole length is billed, not the clipped copy that is kept.
    expect(usage[0]).toBeGreaterThan(stoppedAt / 5);
  });

  it('is stopped once per turn, so a call that must repeat goes through when sent again', async () => {
    const { ran } = await run(streamed(runaway), streamed(runaway));
    expect(ran).toEqual([`bash ${runaway}`]);
  });

  it('runs a long call that does not repeat', async () => {
    const lines = Array.from({ length: 900 }, (_, n) => `export const item${n} = ${n * 7};`);
    const args = JSON.stringify({ command: lines.join('\n') });
    const { ran } = await run(streamed(args));
    expect(ran).toEqual([`bash ${args}`]);
  });

  it('still repairs and runs a malformed call the model finished', async () => {
    const { ran } = await run(reply([{ name: 'bash', args: "{'command': 'ls',}" }], 'tool_calls'));
    expect(ran).toEqual(['bash {"command":"ls"}']);
  });
});
