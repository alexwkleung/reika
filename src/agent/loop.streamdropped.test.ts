import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import ignore from 'ignore';
import { beforeEach, describe, expect, it } from 'vitest';
import { PayloadStore } from '../store/payloads.js';
import type { Config, ContextBundle, Message, Tool, Usage } from '../types.js';
import { noticeLead } from '../display/scrollbackrules.js';
import { resetStreamEnd } from '../provider/streamend.js';
import { runTurn } from './loop.js';

// What each endpoint has sent before outlives a test; a reused port would carry it over.
beforeEach(() => resetStreamEnd());

// A real server and socket: the drop is undici's own error, not a scripted one.
const bundle: ContextBundle = {
  projectSummary: '',
  repoMap: '',
  instructions: '',
  cwd: tmpdir(),
  hash: 'test',
  fileIndex: [],
  ignore: ignore(),
  skills: [],
};

const config: Config = {
  baseURL: '',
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
};

type Reply = (res: ServerResponse) => void;
const send = (res: ServerResponse, delta: object, finish?: string): void => {
  res.write(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`,
  );
};
const call = (name: string) => ({
  tool_calls: [{ index: 0, id: 'c1', function: { name, arguments: '{}' } }],
});
const drop = (res: ServerResponse): void => void setTimeout(() => res.destroy(), 20);
const whole =
  (content: string): Reply =>
  res => {
    send(res, { content }, 'stop');
    res.end('data: [DONE]\n\n');
  };
const dropped =
  (delta: object): Reply =>
  res => {
    send(res, delta);
    drop(res);
  };
// A server or proxy closing the body cleanly: no error, and no finish_reason or [DONE] either.
const short =
  (delta: object): Reply =>
  res => {
    send(res, delta);
    res.end();
  };

async function turn(replies: Reply[], extra: Partial<Parameters<typeof runTurn>[0]> = {}) {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      bodies.push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      (replies.shift() ?? whole('unscripted'))(res);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const history: Message[] = [];
  const messages: Message[] = [];
  const usage: Usage[] = [];
  let resets = 0;
  let error: Error | undefined;
  try {
    await runTurn({
      userInput: 'go',
      history,
      bundle,
      config: {
        ...config,
        baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      },
      tools: [],
      payloads: new PayloadStore(),
      onMessage: m => messages.push(m),
      onUsage: u => usage.push(u),
      onReasoningReset: () => resets++,
      ...extra,
    });
  } catch (e) {
    error = e as Error;
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  const notices = messages.flatMap(m =>
    m.role === 'system' && m.content.includes('asking again') ? [m.content] : [],
  );
  const warns = messages.flatMap(m =>
    m.role === 'system' && m.tone === 'warn' ? [m.content] : [],
  );
  return { bodies, history, usage, resets, error, notices, warns };
}

describe('a connection lost mid-reply', () => {
  it('asks for the same reply again, and says so', async () => {
    const t = await turn([dropped({ content: 'half a rep' }), whole('the whole reply')]);
    expect(t.error).toBeUndefined();
    expect(t.bodies).toHaveLength(2);
    expect(t.bodies[1]).toBe(t.bodies[0]);
    expect(t.history.at(-1)).toMatchObject({ role: 'assistant', content: 'the whole reply' });
    expect(JSON.stringify(t.history)).not.toContain('half a rep');
    expect(t.notices).toHaveLength(1);
    // Short enough to be drawn in the warning color.
    expect(noticeLead(t.notices[0])).toBe('Connection dropped mid-reply');
    expect(t.resets).toBe(1);
    // The lost half was billed.
    expect(t.usage).toHaveLength(1);
    expect(t.usage[0]?.estimated).toBe(true);
  });

  it('gives up after one retry, keeping the text on screen', async () => {
    const t = await turn([dropped({ content: 'one' }), dropped({ content: 'two' })]);
    expect(t.bodies).toHaveLength(2);
    expect(t.error?.message).toContain('dropped part-way through the reply');
    expect(t.notices).toHaveLength(1);
    expect(t.resets).toBe(2);
  });

  it('runs a tool call once when the reply carrying it was dropped and sent again', async () => {
    let runs = 0;
    const tool: Tool = {
      name: 'probe',
      description: 'probe',
      parameters: { type: 'object', properties: {} },
      run: async () => {
        runs++;
        return { summary: 'probed' };
      },
    };
    const t = await turn(
      [
        dropped(call('probe')),
        res => {
          send(res, call('probe'), 'tool_calls');
          res.end('data: [DONE]\n\n');
        },
        whole('done'),
      ],
      { tools: [tool] },
    );
    expect(t.error).toBeUndefined();
    expect(runs).toBe(1);
  });

  it('keeps a reply that had finished before the connection went', async () => {
    const t = await turn([
      res => {
        send(res, { content: 'finished' }, 'stop');
        drop(res);
      },
    ]);
    expect(t.bodies).toHaveLength(1);
    expect(t.notices).toHaveLength(0);
    expect(t.history.at(-1)).toMatchObject({ role: 'assistant', content: 'finished' });
  });

  it('stops at once when the user aborts during the wait', async () => {
    const abort = new AbortController();
    const t = await turn([dropped({ content: 'half' })], {
      signal: abort.signal,
      onReasoningReset: () => setTimeout(() => abort.abort(), 20),
    });
    expect(t.error).toBeUndefined();
    expect(t.bodies).toHaveLength(1);
    expect(t.history.at(-1)).toMatchObject({ role: 'assistant', interrupted: true });
  });
});

describe('a stream closed cleanly mid-reply', () => {
  const probe: Tool = {
    name: 'probe',
    description: 'probe',
    parameters: { type: 'object', properties: {} },
    run: async () => ({ summary: 'probed' }),
  };
  // A reply that ended with a finish_reason and [DONE]: this endpoint ends streams the documented
  // way, so one that merely stops is a cut-off.
  const called =
    (name: string): Reply =>
    res => {
      send(res, call(name), 'tool_calls');
      res.end('data: [DONE]\n\n');
    };

  it('asks again when the endpoint has ended a stream properly before', async () => {
    const t = await turn(
      [called('probe'), short({ content: 'half a rep' }), whole('the whole reply')],
      { tools: [probe] },
    );
    expect(t.error).toBeUndefined();
    expect(t.bodies).toHaveLength(3);
    expect(t.bodies[2]).toBe(t.bodies[1]);
    expect(t.history.at(-1)).toMatchObject({ role: 'assistant', content: 'the whole reply' });
    expect(JSON.stringify(t.history)).not.toContain('half a rep');
    expect(t.notices).toHaveLength(1);
    expect(noticeLead(t.notices[0])).toBe('The server ended the stream early');
  });

  it('keeps the text and warns when the retry ends short too', async () => {
    const t = await turn([called('probe'), short({ content: 'one' }), short({ content: 'two' })], {
      tools: [probe],
    });
    expect(t.error).toBeUndefined();
    expect(t.bodies).toHaveLength(3);
    expect(t.history.at(-1)).toMatchObject({ role: 'assistant', content: 'two' });
    expect(t.notices).toHaveLength(1);
    expect(noticeLead(t.warns.at(-1)!)).toBe('Reply ended with no finish signal');
  });

  it('gives up when the retry ends short inside a tool call, without running it', async () => {
    let runs = 0;
    const counted: Tool = {
      ...probe,
      run: async () => {
        runs++;
        return { summary: 'probed' };
      },
    };
    const t = await turn([called('probe'), short(call('probe')), short(call('probe'))], {
      tools: [counted],
    });
    expect(runs).toBe(1);
    expect(t.bodies).toHaveLength(3);
    expect(t.error?.message).toContain('ended the stream part-way through the reply');
    expect(t.notices).toHaveLength(1);
  });

  it('keeps the reply and warns on an endpoint that never sends a finish_reason or [DONE]', async () => {
    const t = await turn([short({ content: 'maybe cut off' })]);
    expect(t.error).toBeUndefined();
    expect(t.bodies).toHaveLength(1);
    expect(t.history.at(-1)).toMatchObject({ role: 'assistant', content: 'maybe cut off' });
    expect(t.notices).toHaveLength(0);
    expect(t.warns).toHaveLength(1);
    expect(noticeLead(t.warns[0])).toBe('Reply ended with no finish signal');
  });

  it('warns once, not every round, on an endpoint that never sends either', async () => {
    const t = await turn(
      [short(call('probe')), short(call('probe')), short({ content: 'the answer' })],
      { tools: [probe] },
    );
    expect(t.error).toBeUndefined();
    expect(t.bodies).toHaveLength(3);
    expect(t.warns).toHaveLength(1);
  });
});
