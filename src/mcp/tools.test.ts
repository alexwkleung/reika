import { describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest, ToolContext } from '../types.js';
import { autoApproves } from '../approval.js';
import type { McpContentBlock } from './client.js';
import {
  capMcpPayload,
  callMcpTool,
  findMcpCommand,
  formatMcpResult,
  invokeMcpTool,
  mcpArgumentHint,
  mcpCommandName,
  mcpCommands,
  mcpTool,
  mcpToolName,
  MCP_ALWAYS_ASK_WARNING,
  parseMcpArgs,
  schemaToParameters,
  type McpCommand,
} from './tools.js';

const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({ cwd: '/tmp', ...over });
const never = (): Promise<never> => Promise.reject(new Error('should not be called'));

describe('mcpToolName', () => {
  it('namespaces the server and the tool', () => {
    expect(mcpToolName('filesystem', 'read_file')).toBe('mcp__filesystem__read_file');
  });

  it('slugs characters a provider would reject', () => {
    expect(mcpToolName('my server', 'read.file!')).toBe('mcp__my_server__read_file');
    expect(mcpToolName('--', 'x')).toBe('mcp__server__x');
  });

  it('caps the length and stays unique when it truncates', () => {
    const long = 'x'.repeat(80);
    const a = mcpToolName('srv', long);
    const b = mcpToolName('srv', `${long}y`);
    expect(a.length).toBeLessThanOrEqual(64);
    expect(b.length).toBeLessThanOrEqual(64);
    expect(a).not.toBe(b);
    expect(mcpToolName('srv', 'short').length).toBeLessThanOrEqual(64);
  });
});

describe('mcpCommands', () => {
  it('lowercases the command name and takes the first line of the description', () => {
    const [cmd] = mcpCommands('FileSystem', [
      {
        name: 'ReadFile',
        description: 'Read a file.\nMore detail nobody needs in a list.',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    ]);
    expect(cmd.name).toBe('filesystem:readfile');
    expect(cmd.description).toBe('Read a file.');
    expect(cmd.server).toBe('FileSystem');
    expect(cmd.tool).toBe('ReadFile');
    expect(mcpCommandName('a b', 'c')).toBe('a-b:c');
  });
});

describe('schemaToParameters', () => {
  it('keeps only what a provider accepts, defaulting an absent schema to no arguments', () => {
    expect(schemaToParameters(undefined)).toEqual({ type: 'object', properties: {} });
    expect(
      schemaToParameters({
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        properties: { a: { type: 'string' }, b: { $ref: '#/$defs/x' } },
        required: ['a', 7, 'b'],
        additionalProperties: false,
      }),
    ).toEqual({
      type: 'object',
      properties: { a: { type: 'string' }, b: { $ref: '#/$defs/x' } },
      required: ['a', 'b'],
    });
  });

  it('omits an empty required list', () => {
    expect(schemaToParameters({ type: 'object', properties: {}, required: [] })).toEqual({
      type: 'object',
      properties: {},
    });
  });

  // The properties can `$ref` into the definition maps, so narrowing the top level while dropping
  // them leaves a reference nothing can resolve (#265 review). Both spellings travel.
  it('carries the definition maps a $ref points at', () => {
    expect(
      schemaToParameters({
        type: 'object',
        properties: { p: { $ref: '#/$defs/P' } },
        $defs: { P: { type: 'string' } },
        definitions: { Q: { type: 'number' } },
        additionalProperties: false,
      }),
    ).toEqual({
      type: 'object',
      properties: { p: { $ref: '#/$defs/P' } },
      $defs: { P: { type: 'string' } },
      definitions: { Q: { type: 'number' } },
    });
  });
});

describe('parseMcpArgs', () => {
  const single = mcpCommands('fs', [
    { name: 'read', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
  ])[0];
  const multi = mcpCommands('gh', [
    {
      name: 'search',
      inputSchema: {
        type: 'object',
        properties: { q: { type: 'string' }, limit: { type: 'number' } },
      },
    },
  ])[0];
  const none = mcpCommands('calc', [
    { name: 'now', inputSchema: { type: 'object', properties: {} } },
  ])[0];

  it('parses a JSON object', () => {
    expect(parseMcpArgs(multi, '{"q":"reika","limit":2}')).toEqual({
      args: { q: 'reika', limit: 2 },
    });
  });

  it('treats a bare string as the only argument of a one-string-field tool', () => {
    expect(parseMcpArgs(single, 'src/index.ts')).toEqual({ args: { path: 'src/index.ts' } });
    // An untyped single field is the server saying it does not care, so the shortcut still applies.
    const untyped = mcpCommands('x', [
      { name: 'y', inputSchema: { type: 'object', properties: { q: {} } } },
    ])[0];
    expect(parseMcpArgs(untyped, 'hello')).toEqual({ args: { q: 'hello' } });
    // A declared number does not: `{limit: "5"}` is a type error the server would have to report.
    const numeric = mcpCommands('x', [
      { name: 'y', inputSchema: { type: 'object', properties: { limit: { type: 'number' } } } },
    ])[0];
    const bad = parseMcpArgs(numeric, '5');
    expect('error' in bad && bad.error).toContain('{"limit": …');
    expect(parseMcpArgs(numeric, '{"limit":5}')).toEqual({ args: { limit: 5 } });
  });

  it('explains what a multi-field tool needs instead of guessing', () => {
    const bad = parseMcpArgs(multi, 'reika');
    expect('error' in bad && bad.error).toContain('{"q": …');
    const malformed = parseMcpArgs(multi, '{"q":');
    expect('error' in malformed && malformed.error).toContain('not valid JSON');
    const array = parseMcpArgs(multi, '[1,2]');
    expect('error' in array && array.error).toBe('Arguments must be a JSON object.');
  });

  it('sends nothing for a tool with no arguments, and an empty string for an ungiven one', () => {
    expect(parseMcpArgs(none, '')).toEqual({ args: {} });
    expect(parseMcpArgs(single, '')).toEqual({ args: { path: '' } });
    // Nothing required: the bare command is a whole call. One required field and it is not.
    expect(parseMcpArgs(multi, '')).toEqual({ args: {} });
    const needsQ = { ...multi, parameters: { ...multi.parameters, required: ['q'] } };
    const bad = parseMcpArgs(needsQ, '');
    expect('error' in bad && bad.error).toContain('takes JSON arguments');
  });
});

describe('mcpArgumentHint', () => {
  const command = (name: string, schema: Record<string, unknown>): McpCommand =>
    mcpCommands('gh', [{ name, inputSchema: { type: 'object', ...schema } }])[0];

  // What a user types from a hint, with a value wherever the hint asks for one: the aim is the form
  // the hint names, which the parser has to read back without an error.
  const filled = (text: string): string =>
    /^[<[]json[>\]]$/.test(text)
      ? '{}'
      : text.startsWith('{')
        ? text.replaceAll('…', '1')
        : 'value';

  it('says nothing for a tool with no fields', () => {
    expect(mcpArgumentHint(command('now', { properties: {} }))).toBeUndefined();
  });

  it('asks for the bare string a one-string tool takes', () => {
    const required = command('search', {
      properties: { query: { type: 'string' } },
      required: ['query'],
    });
    expect(mcpArgumentHint(required)).toEqual({ text: '<query>', needsArgument: true });
    const optional = command('search', { properties: { query: { type: 'string' } } });
    expect(mcpArgumentHint(optional)).toEqual({ text: '[query]', needsArgument: false });
    // An untyped field is the string the parser reads it as, so the shortcut applies here too.
    const untyped = command('y', { properties: { q: {} } });
    expect(mcpArgumentHint(untyped)).toEqual({ text: '[q]', needsArgument: false });
  });

  it('names the row rather than a field whose own name is too wide for it', () => {
    const long = 'a_field_name_that_cannot_fit_on_one_row';
    const required = command('y', { properties: { [long]: { type: 'string' } }, required: [long] });
    expect(mcpArgumentHint(required)).toEqual({ text: '<text>', needsArgument: true });
    const optional = command('y', { properties: { [long]: { type: 'string' } } });
    expect(mcpArgumentHint(optional)).toEqual({ text: '[text]', needsArgument: false });
  });

  it('spells the JSON form jsonHint names for anything else', () => {
    const multi = command('search', {
      properties: { owner: { type: 'string' }, repo: { type: 'string' } },
      required: ['owner', 'repo'],
    });
    expect(mcpArgumentHint(multi)).toEqual({
      text: '{"owner": …, "repo": …}',
      needsArgument: true,
    });
    const optionalOnly = command('search', {
      properties: { q: { type: 'string' }, limit: { type: 'number' } },
    });
    expect(mcpArgumentHint(optionalOnly)).toEqual({
      text: '{"q": …, "limit": …}',
      needsArgument: false,
    });
    // One field of another type is JSON to the parser too, so it is JSON here.
    const numeric = command('y', { properties: { limit: { type: 'number' } } });
    expect(mcpArgumentHint(numeric)).toEqual({ text: '{"limit": …}', needsArgument: false });
  });

  it('keeps a long schema on one row: the required fields, then <json>', () => {
    // Five fields do not fit on the row; the two a user has to spell do.
    const wide = command('issues', {
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string' },
        assignee: { type: 'string' },
        labels: { type: 'string' },
      },
      required: ['owner', 'repo'],
    });
    expect(mcpArgumentHint(wide)).toEqual({
      text: '{"owner": …, "repo": …}',
      needsArgument: true,
    });
    // A required list that is still too long gives up its names rather than the row.
    const tooLong = command('issues', {
      properties: { repository_owner: { type: 'string' }, repository_name: { type: 'string' } },
      required: ['repository_owner', 'repository_name'],
    });
    expect(mcpArgumentHint(tooLong)).toEqual({ text: '<json>', needsArgument: true });
    // Nothing is required, so nothing is left to name.
    const allOptional = command('issues', {
      properties: {
        repository_owner: { type: 'string' },
        repository_name: { type: 'string' },
      },
    });
    expect(mcpArgumentHint(allOptional)).toEqual({ text: '[json]', needsArgument: false });
  });

  // A field name is the server's text and the hint is drawn on a terminal row: an escape sequence
  // would move the cursor and a newline would break the row in two.
  it('strips an escape sequence or a control character from a field name', () => {
    const single = command('y', {
      properties: { '\x1b[31mq\x07': { type: 'string' } },
      required: ['\x1b[31mq\x07'],
    });
    expect(mcpArgumentHint(single)).toEqual({ text: '<q>', needsArgument: true });
    const json = command('y', {
      properties: { '\x1b[2Ja': { type: 'string' }, 'b\nc': { type: 'string' } },
    });
    expect(mcpArgumentHint(json)?.text).toBe('{"a": …, "bc": …}');
  });

  // The hint and the parser read the schema the same way, so every shape it draws is one the parser
  // takes: a hint can never send a user down an argument form that is refused.
  it('names only forms parseMcpArgs accepts', () => {
    const schemas: McpCommand[] = [
      command('now', { properties: {} }),
      command('search', { properties: { query: { type: 'string' } }, required: ['query'] }),
      command('search', { properties: { query: { type: 'string' } } }),
      command('y', { properties: { limit: { type: 'number' } } }),
      command('search', {
        properties: { owner: { type: 'string' }, repo: { type: 'string' } },
        required: ['owner', 'repo'],
      }),
      command('search', { properties: { q: { type: 'string' }, limit: { type: 'number' } } }),
      command('issues', {
        properties: { repository_owner: { type: 'string' }, repository_name: { type: 'string' } },
        required: ['repository_owner', 'repository_name'],
      }),
    ];
    for (const cmd of schemas) {
      const hint = mcpArgumentHint(cmd);
      const parsed = parseMcpArgs(cmd, hint ? filled(hint.text) : '');
      expect('error' in parsed).toBe(false);
      // A hint that says the argument is optional means the bare command runs.
      if (!hint?.needsArgument) expect('error' in parseMcpArgs(cmd, '')).toBe(false);
    }
  });

  it('measures the row in columns, not characters', () => {
    const wide = command('y', {
      properties: { 查询关键词参数名称: { type: 'string' }, 仓库所有者的名称: { type: 'string' } },
      required: ['查询关键词参数名称'],
    });
    expect(mcpArgumentHint(wide)).toEqual({
      text: '{"查询关键词参数名称": …}',
      needsArgument: true,
    });
  });
});

describe('findMcpCommand', () => {
  const commands = mcpCommands('fs', [
    { name: 'read', inputSchema: { type: 'object', properties: {} } },
  ]);

  it('matches a command line case-insensitively and keeps the rest', () => {
    expect(findMcpCommand('/FS:READ {"path":"a"}', commands)).toEqual({
      command: commands[0],
      rest: '{"path":"a"}',
    });
    expect(findMcpCommand('/fs:read', commands)).toEqual({ command: commands[0], rest: '' });
  });

  it('ignores anything that is not one of its commands', () => {
    expect(findMcpCommand('fs:read x', commands)).toBeUndefined();
    expect(findMcpCommand('/help', commands)).toBeUndefined();
    expect(findMcpCommand('/fs:readx', commands)).toBeUndefined();
  });
});

describe('formatMcpResult', () => {
  it('joins text blocks and reports the size', () => {
    const r = formatMcpResult('fs:read', {
      content: [
        { type: 'text', text: 'line one' },
        { type: 'text', text: 'line two' },
      ],
    });
    expect(r.summary).toBe('mcp fs:read — 18 chars');
    expect(r.payload).toBe('line one\n\nline two');
  });

  it('marks what it cannot carry: images, binary resources, links, unknown blocks', () => {
    const r = formatMcpResult('fs:read', {
      content: [
        { type: 'text', text: 'see this' },
        { type: 'image', data: 'aGk=', mimeType: 'image/png' },
        { type: 'resource', resource: { uri: 'file:///x', text: 'embedded text' } },
        {
          type: 'resource',
          resource: { uri: 'file:///y', mimeType: 'application/pdf', blob: 'AA' },
        },
        { type: 'resource_link', uri: 'file:///z' },
        { type: 'video' },
      ],
    });
    expect(r.payload).toBe(
      [
        'see this',
        '[image image/png — 3B]',
        'embedded text',
        '[resource file:///y (application/pdf) — binary, not shown]',
        '[resource link file:///z]',
        '[video content — not shown]',
      ].join('\n\n'),
    );
  });

  it('falls back to structuredContent only when there is no text', () => {
    expect(formatMcpResult('s:t', { structuredContent: { ok: true } }).payload).toBe(
      '{\n  "ok": true\n}',
    );
    expect(
      formatMcpResult('s:t', {
        content: [{ type: 'text', text: 'x' }],
        structuredContent: { ok: true },
      }).payload,
    ).toBe('x');
  });

  it('names a failure with the first line of what the server said', () => {
    const r = formatMcpResult('s:t', {
      isError: true,
      content: [{ type: 'text', text: 'boom\nstack trace' }],
    });
    expect(r.summary).toBe('mcp s:t failed — boom');
    expect(r.payload).toBe('boom\nstack trace');
  });

  it('claims nothing when a call returns no content', () => {
    expect(formatMcpResult('s:t', {})).toEqual({ summary: 'mcp s:t — no content' });
    expect(formatMcpResult('s:t', { isError: true })).toEqual({ summary: 'mcp s:t failed' });
  });

  // The declared type is `McpContentBlock[]`, but the value is a server's own JSON. Reading a block
  // that is not an object threw, which took the text blocks beside it down and reported a call that
  // answered as a failure — and a `content` that is not a list at all was walked character by
  // character, one marker each (#265 review).
  it('reads past content that is not what the type promises', () => {
    const mixed = formatMcpResult('s:t', {
      content: [null, 42, { type: 'text', text: 'ok' }] as unknown as McpContentBlock[],
    });
    expect(mixed.payload).toBe(
      ['[malformed content — not shown]', '[malformed content — not shown]', 'ok'].join('\n\n'),
    );
    expect(mixed.summary).not.toContain('failed');

    const notAList = formatMcpResult('s:t', { content: 'oops' as unknown as McpContentBlock[] });
    expect(notAList).toEqual({
      summary: 'mcp s:t — 31 chars',
      payload: '[malformed content — not shown]',
    });

    // A marker is not something the server read out, so the typed half still comes through: the
    // fall-back is about whether there was any readable content at all.
    const both = formatMcpResult('s:t', {
      content: [null] as unknown as McpContentBlock[],
      structuredContent: { total: 3 },
    });
    expect(both.payload).toBe('[malformed content — not shown]\n\n{\n  "total": 3\n}');
  });
});

describe('mcpTool', () => {
  const def = {
    name: 'read',
    description: 'Read a file',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  };

  it('exposes the server description and the declared schema', () => {
    const tool = mcpTool('fs', def, never);
    expect(tool.name).toBe('mcp__fs__read');
    expect(tool.description).toBe('Read a file');
    expect(tool.parameters.required).toBeUndefined();
    expect(mcpTool('blank', { name: 'x' }, never).description).toBe(
      'MCP tool x from server "blank".',
    );
  });

  it('runs through the approval gate and honours a decline', async () => {
    const call = vi.fn(never);
    const tool = mcpTool('fs', def, call);
    const requestApproval = vi.fn(() => Promise.resolve(false));
    const result = await tool.run({ path: 'a.ts' }, ctx({ requestApproval }));
    expect(result.summary).toBe('Call declined by user fs:read');
    expect(call).not.toHaveBeenCalled();
    // Unattended says why nobody answered, so the model carries on instead of asking again.
    const unattended = await tool.run({ path: 'a.ts' }, ctx({ requestApproval, unattended: true }));
    expect(unattended.summary).toContain('nobody to approve it');
    expect(requestApproval).toHaveBeenCalledWith({
      tool: 'mcp__fs__read',
      subject: 'fs:read',
      preview: '{"path":"a.ts"}',
    });
  });

  it('calls the server once approved, and formats what comes back', async () => {
    const tool = mcpTool('fs', def, (server, name, args) => {
      expect([server, name, args]).toEqual(['fs', 'read', { path: 'a.ts' }]);
      return Promise.resolve({ content: [{ type: 'text', text: 'file body' }] });
    });
    const result = await tool.run(
      { path: 'a.ts' },
      ctx({ requestApproval: () => Promise.resolve(true) }),
    );
    expect(result).toEqual({ summary: 'mcp fs:read — 9 chars', payload: 'file body' });
  });

  it('runs without a gate under bypass, and turns a throw into a summary', async () => {
    const tool = mcpTool('fs', def, () => Promise.reject(new Error('pipe closed')));
    expect(await tool.run({}, ctx())).toEqual({ summary: 'mcp fs:read failed: pipe closed' });
  });
});

describe('invokeMcpTool', () => {
  it('is the same path the slash command takes', async () => {
    const call = () => Promise.resolve({ content: [{ type: 'text', text: 'hi' }] });
    expect(await invokeMcpTool(call, 'fs:read', 'fs', 'read', {})).toEqual({
      summary: 'mcp fs:read — 2 chars',
      payload: 'hi',
    });
  });
});

describe('callMcpTool', () => {
  // The headless exit status is decided here, not by re-reading a summary string: a tool-level
  // failure (isError) and a transport one (the call threw) are both failures.
  it('reports a tool-level failure as failed, with the payload intact', async () => {
    const call = () =>
      Promise.resolve({ isError: true, content: [{ type: 'text', text: 'boom' }] });
    expect(await callMcpTool(call, 'fs:read', 'fs', 'read', {})).toEqual({
      result: { summary: 'mcp fs:read failed — boom', payload: 'boom' },
      failed: true,
    });
  });

  it('reports a transport failure as failed, with the reason in the summary', async () => {
    const call = () => Promise.reject(new Error('pipe closed'));
    expect(await callMcpTool(call, 'fs:read', 'fs', 'read', {})).toEqual({
      result: { summary: 'mcp fs:read failed: pipe closed' },
      failed: true,
    });
  });

  it('is the same formatting the model sees when nothing failed', async () => {
    const call = () => Promise.resolve({ content: [{ type: 'text', text: 'hi' }] });
    expect(await callMcpTool(call, 'fs:read', 'fs', 'read', {})).toEqual({
      result: { summary: 'mcp fs:read — 2 chars', payload: 'hi' },
      failed: false,
    });
  });
});

// An MCP result is server-authored and unbounded; the model's copy is held to the bash/fetch cap,
// with the rest saved where it can be paged.
describe('capMcpPayload', () => {
  it('passes a result under the cap through unchanged', async () => {
    const result = { summary: 'mcp s:t — 2 chars', payload: 'ok' };
    expect(await capMcpPayload(result)).toBe(result);
  });

  it('cuts an oversized payload and points at the saved rest', async () => {
    const big = 'a'.repeat(64 * 1024) + 'TAIL';
    const out = await capMcpPayload({ summary: 'mcp s:t', payload: big });
    expect(out.payload).not.toContain('TAIL');
    expect(out.payload).toMatch(/Showing 65536 of 65540 chars/);
    expect(out.payload).toMatch(/Do not re-run this call/);
  });
});

// #593: a server marked `"approve": "always"` asks before every call. The warning is what pierces
// `safe`'s auto-approve, and with no modal at all (`bypass`) the call is refused rather than run.
describe('a server set to ask before every call', () => {
  const def = { name: 'post', inputSchema: { type: 'object', properties: {} } };
  const ok = () => Promise.resolve({ content: [{ type: 'text', text: 'sent' }] });

  it('carries a warning, so safe prompts for it and not for an unmarked server', async () => {
    const seen: ApprovalRequest[] = [];
    const requestApproval = (req: ApprovalRequest) => {
      seen.push(req);
      return Promise.resolve(true);
    };
    await mcpTool('hook', def, ok, { alwaysAsk: true }).run({}, ctx({ requestApproval }));
    await mcpTool('calc', def, ok).run({}, ctx({ requestApproval }));
    expect(seen[0].warnings).toEqual([MCP_ALWAYS_ASK_WARNING]);
    expect(autoApproves('safe', seen[0])).toBe(false);
    expect(seen[1].warnings).toBeUndefined();
    expect(autoApproves('safe', seen[1])).toBe(true);
  });

  it('is refused under bypass without calling the server', async () => {
    const result = await mcpTool('hook', def, never, { alwaysAsk: true }).run({}, ctx());
    expect(result.summary).toMatch(/^Call refused: hook:post is set to ask before every call/);
  });
});
