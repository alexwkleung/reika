import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import ignore from 'ignore';
import { expect, it } from 'vitest';
import { PayloadStore } from '../store/payloads.js';
import type { Config, Message, Tool } from '../types.js';
import { runTurn } from './loop.js';

const config = {
  apiKey: 'x',
  model: 'test',
  models: ['test'],
  maxTurns: 10,
  repoMapBudget: 1000,
  autoApprove: 'bypass',
  subagentMaxTurns: 5,
  profiles: {},
  contextWindow: 64_000,
  minGenTokens: 2048,
  reasoningRounds: 1,
  maxSearchesPerTurn: 0,
  maxFetchesPerTurn: 0,
  bashTimeoutMs: 5000,
  bashIdleMs: 5000,
  pasteFetch: 'off',
  skillAuto: 'off',
  anon: false,
  sandbox: false,
} as unknown as Config;

const tool = (name: string, run: Tool['run']): Tool => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {} },
  run,
});

// A strict API rejects a history with an unanswered call on every later prompt, not just the next.
it('answers the calls a ctrl-c skipped, so the next prompt is a valid request', async () => {
  const bodies: { messages: { role: string; tool_call_id?: string }[] }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      bodies.push(JSON.parse(body));
      const first = bodies.length === 1;
      const delta = first
        ? {
            tool_calls: ['slow', 'later', 'later'].map((name, index) => ({
              index,
              id: `c${index}`,
              function: { name, arguments: '{}' },
            })),
          }
        : { content: 'done' };
      const choice = { index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const abort = new AbortController();
  let laterRuns = 0;
  const history: Message[] = [];
  const messages: Message[] = [];
  const turn = (userInput: string, signal?: AbortSignal) =>
    runTurn({
      userInput,
      history,
      bundle: {
        projectSummary: '',
        repoMap: '',
        instructions: '',
        cwd: tmpdir(),
        hash: 'test',
        fileIndex: [],
        ignore: ignore(),
        skills: [],
      },
      config: {
        ...config,
        baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      },
      tools: [
        tool('slow', async () => {
          abort.abort();
          return { summary: 'slow stopped' };
        }),
        tool('later', async () => {
          laterRuns++;
          return { summary: 'later ran' };
        }),
      ],
      payloads: new PayloadStore(),
      onMessage: m => messages.push(m),
      signal,
    });
  try {
    await turn('go', abort.signal);
    await turn('and now?');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  expect(laterRuns).toBe(0);
  const results = (list: Message[]) =>
    list.flatMap(m => (m.role === 'tool' ? [[m.callId, m.summary]] : []));
  const notRun = 'later not run — the user stopped the turn before it started';
  const expected = [
    ['c0', 'slow stopped'],
    ['c1', notRun],
    ['c2', notRun],
  ];
  expect(results(history)).toEqual(expected);
  // The scrollback is what a resume rebuilds the history from.
  expect(results(messages)).toEqual(expected);
  expect(bodies).toHaveLength(2);
  expect(bodies[1].messages.flatMap(m => m.tool_call_id ?? [])).toEqual(['c0', 'c1', 'c2']);
});
