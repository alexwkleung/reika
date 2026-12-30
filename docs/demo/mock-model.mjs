// The scripted model behind `record.mjs --mock`: read, edit, add a test, run it, reply. It answers by
// how many tool results the request holds, so a warm-up or a retry cannot shift it.
import { createServer } from 'node:http';

const call = (name, args) => ({ name, arguments: JSON.stringify(args) });
const STEPS = [
  { reasoning: 'Let me look at withRetry first.', call: call('read', { path: 'src/fetch.js' }) },
  {
    reasoning: 'The delay is fixed. Doubling it on each attempt makes it exponential.',
    call: call('edit', {
      path: 'src/fetch.js',
      old_string: '      if (attempt < retries) await sleep(baseDelayMs);',
      new_string: '      if (attempt < retries) await sleep(baseDelayMs * 2 ** attempt);',
    }),
  },
  { reasoning: 'Now the existing tests.', call: call('read', { path: 'src/fetch_test.js' }) },
  {
    reasoning: 'sleep is injectable, so a test can record the delays.',
    call: call('edit', {
      path: 'src/fetch_test.js',
      old_string: '    /down/,\n  );\n  assert.equal(calls, 3);\n});\n',
      new_string:
        "    /down/,\n  );\n  assert.equal(calls, 3);\n});\n\ntest('doubles the delay between retries', async () => {\n  const delays = [];\n  const down = async () => {\n    throw new Error('down');\n  };\n  const sleep = async ms => delays.push(ms);\n  await assert.rejects(withRetry(down, { retries: 3, baseDelayMs: 100, sleep }), /down/);\n  assert.deepEqual(delays, [100, 200, 400]);\n});\n",
    }),
  },
  { reasoning: 'Run them.', call: call('bash', { command: 'node --test src/fetch_test.js' }) },
  {
    reasoning: 'All three pass.',
    content:
      '`withRetry` now backs off exponentially:\n\n- **src/fetch.js** waits `baseDelayMs * 2 ** attempt` between attempts\n- **src/fetch_test.js** records the delays and checks `[100, 200, 400]`\n\nAll 3 tests pass.',
  },
];

const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] }));
    return;
  }
  let raw = '';
  for await (const part of req) raw += part;
  const body = JSON.parse(raw || '{}');
  const probe = (body.max_tokens ?? 999) <= 4;
  const done = (body.messages ?? []).filter(m => m.role === 'tool').length;
  const step = STEPS[Math.min(done, STEPS.length - 1)];
  const send = (delta, finish_reason = null) =>
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  const stream = async (field, text = '') => {
    for (const word of text.match(/\s*\S+\s*$|\s*\S+/g) ?? []) {
      send({ [field]: word });
      await sleep(40);
    }
  };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (!probe) {
    await sleep(800);
    await stream('reasoning_content', step.reasoning);
    await stream('content', step.content);
    if (step.call) {
      send({
        tool_calls: [{ index: 0, id: `call_${done}`, type: 'function', function: step.call }],
      });
    }
  }
  send({}, step.call && !probe ? 'tool_calls' : 'stop');
  const prompt_tokens = 4200 + 400 * done;
  const usage = {
    prompt_tokens,
    completion_tokens: 60,
    prompt_tokens_details: { cached_tokens: prompt_tokens - 400 },
  };
  res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
  res.end('data: [DONE]\n\n');
});
server.listen(0, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/v1`));
