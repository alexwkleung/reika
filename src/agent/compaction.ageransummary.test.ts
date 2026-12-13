import { describe, expect, it, vi } from 'vitest';
import type { Message } from '../types.js';

vi.hoisted(() => {
  process.env.REIKA_AGE_RAN_SUMMARY = '1';
});

const { batchAgePayloads, compactThreshold } = await import('./compaction.js');
const { agedArgEcho, agedRanSummary, messagesToChatParams } =
  await import('../provider/toolcall.js');
const { estimateRequestTokens } = await import('../provider/tokens.js');

type Tool = Extract<Message, { role: 'tool' }>;

const HEREDOC = `cat > src/gen.ts <<'EOF'\n${'export const row = [1, 2, 3];\n'.repeat(80)}EOF`;
const ran = (cmd: string, status = ''): string => `Ran: ${cmd} (${status}0 bytes output)`;

function tool(over: Partial<Tool> = {}): Tool {
  return {
    role: 'tool',
    callId: 'b1',
    summary: ran(HEREDOC),
    payload: '',
    command: { text: HEREDOC, outputTail: '', outputTruncated: false },
    commandSource: { kind: 'file', path: 'src/gen.ts' },
    commandAged: true,
    ...over,
  };
}

describe('agedRanSummary', () => {
  it('stubs the command and points at the file the heredoc wrote', () => {
    expect(agedRanSummary(tool())).toBe(
      `Ran: cat > src/gen.ts <<'EOF' …[${HEREDOC.length} chars, sent earlier] — wrote ` +
        'src/gen.ts; read that file for its current contents (0 bytes output)',
    );
  });

  it('points at the spill copy, and keeps a non-zero exit', () => {
    const msg = tool({
      summary: ran(HEREDOC, 'exit 1, '),
      commandSource: { kind: 'spill', path: '/tmp/reika-abc123/cmd-1.txt' },
    });
    expect(agedRanSummary(msg)).toMatch(
      / — the full command is saved at \/tmp\/reika-abc123\/cmd-1\.txt \(exit 1, 0 bytes output\)$/,
    );
  });

  it('leaves the summary alone until marked, without a source, or when it is not a plain run', () => {
    expect(agedRanSummary(tool({ commandAged: undefined }))).toBe(ran(HEREDOC));
    expect(agedRanSummary(tool({ commandSource: undefined }))).toBe(ran(HEREDOC));
    const timeout = `Bash timeout: ${HEREDOC} (killed after 30s)`;
    expect(agedRanSummary(tool({ summary: timeout }))).toBe(timeout);
  });

  it('has a placeholder the echo guard refuses when copied into a new call', () => {
    const copied = agedRanSummary(tool()).split(' — ')[0].slice('Ran: '.length);
    expect(agedArgEcho({ command: copied })).toBe(true);
  });
});

function session(): Message[] {
  return [
    { role: 'user', content: 'generate it' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'b1', name: 'bash', args: { command: HEREDOC } }],
    },
    tool({ commandAged: undefined }),
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'r1', name: 'read', args: { path: 'src/b.ts' } }],
    },
    {
      role: 'tool',
      callId: 'r1',
      summary: 'Read src/b.ts lines 1-80 of 80',
      payload: 'y'.repeat(12000),
      rendered: `Read src/b.ts lines 1-80 of 80\n\n${'y'.repeat(12000)}`,
    },
    // The active round: never touched.
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'b2', name: 'bash', args: { command: HEREDOC } }],
    },
    tool({ callId: 'b2', commandAged: undefined }),
  ];
}

const estimateOf = (history: Message[], window: number) => () =>
  estimateRequestTokens('system', history, [], {
    contextWindow: window,
    minGenTokens: 0,
    prefixStable: true,
  });

// The smallest window where the payloads alone fall short and stubbing arguments closes the gap.
function windowNeedingArgs(): number {
  for (let w = 1000; w < 100000; w += 50) {
    const h = session();
    if (estimateOf(h, w)() <= compactThreshold(w, 0)) continue;
    if (batchAgePayloads(h, estimateOf(h, w), w, 0, true, false).short === 0) continue;
    const g = session();
    if (batchAgePayloads(g, estimateOf(g, w), w, 0, true, true).short === 0) return w;
  }
  throw new Error('no window found');
}

describe('batchAgePayloads with REIKA_AGE_RAN_SUMMARY', () => {
  it("marks the stubbed call's bash result and sends the heredoc nowhere but the active round", () => {
    const w = windowNeedingArgs();
    const history = session();
    batchAgePayloads(history, estimateOf(history, w), w, 0, true, true);
    expect((history[2] as Tool).commandAged).toBe(true);
    expect((history[6] as Tool).commandAged).toBeUndefined();
    const sent = messagesToChatParams('system', history, { prefixStable: true });
    const text = sent.map(m =>
      m.role === 'tool'
        ? String(m.content)
        : m.role === 'assistant'
          ? (m.tool_calls ?? [])
              .map(tc => String(JSON.parse(tc.function.arguments).command ?? ''))
              .join('\n')
          : '',
    );
    const body = 'export const row = [1, 2, 3];\n'.repeat(80);
    const carries = text.map(t => t.includes(body));
    // The old call and its result carry the stubs; the active round carries the heredoc twice.
    expect(carries).toEqual([false, false, false, false, false, false, true, true]);
    expect(text[3]).toContain('wrote src/gen.ts; read that file for its current contents');
  });

  it('never marks a result whose call keeps its arguments', () => {
    const w = windowNeedingArgs();
    const history = session();
    batchAgePayloads(history, estimateOf(history, w), w, 0, true, false);
    expect(history.some(m => m.role === 'tool' && m.commandAged)).toBe(false);
  });
});
