import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { WireLive } from '../protocol.js';
import { WORKING_WORDS } from '../../display/workingwords.js';
import { ReasoningBlock } from './blocks.js';
import { BusyLine, busyLabel, LiveTurn } from './LiveTurn.js';

const live = (over: Partial<WireLive> = {}): WireLive => ({
  phase: 'thinking',
  content: '',
  reasoning: '',
  tool: null,
  pending: null,
  plan: null,
  subagent: false,
  subagents: null,
  note: false,
  typechecking: false,
  recovering: false,
  backgroundWait: 0,
  backgroundRunning: 0,
  promptProgress: null,
  callProgress: null,
  rateLimitWait: 0,
  streamStall: 0,
  streamStallOffline: false,
  streamStallNoData: 0,
  looping: false,
  ...over,
});

const draw = (l: WireLive, busy = true, planShown = true, clockOffset: number | null = null) =>
  renderToStaticMarkup(
    <LiveTurn live={l} busy={busy} planShown={planShown} clockOffset={clockOffset} />,
  );
const text = (html: string) => html.replace(/<[^>]+>/g, '');

describe('LiveTurn', () => {
  it('streams reasoning and content as markdown; the busy line is pinned by App, not here', () => {
    const html = draw(live({ reasoning: 'hmm', content: 'A **bold** start' }));
    expect(text(html)).toContain('Thinking');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).not.toContain('class="busy');
  });

  it('draws bash output under the command indent, other tools flush', () => {
    expect(draw(live({ tool: { name: 'bash', output: 'x' } }))).toContain(
      'live-tool live-tool--under-row output-lines',
    );
    expect(draw(live({ tool: { name: '', output: 'x' } }))).toContain(
      'class="live-tool output-lines',
    );
  });

  it('holds a new call back for the delay, its streamed output included', () => {
    const pending = { name: 'bash', since: Date.now(), call: 1 };
    expect(text(draw(live({ pending })))).not.toContain('Running…');
    const early = text(draw(live({ pending, tool: { name: 'bash', output: 'early-out' } })));
    expect(early).not.toContain('Running…');
    expect(early).not.toContain('early-out');
    const due = { ...pending, since: Date.now() - 1000 };
    const late = text(draw(live({ pending: due, tool: { name: 'bash', output: 'late-out' } })));
    expect(late).toContain('↳Running…');
    expect(late).toContain('late-out');
  });

  it('times a call from its server start, for a tab that joined mid-call', () => {
    // The server's clock runs a minute ahead of this tab's; the call started 7s ago on it.
    const offset = 60_000;
    const pending = { name: 'bash', since: Date.now() + offset - 7000, call: 1 };
    expect(text(draw(live({ pending }), true, true, offset))).toMatch(/Running….*7s/);
  });

  // A read of an image goes to the vision model, which can take a minute (#1235) — the same chip,
  // and the same silence, as a long command. Everything else is a second's wait and gets nothing.
  it('ages a read the same way and leaves other tools alone', () => {
    const since = Date.now() - 60_000;
    const read = text(draw(live({ pending: { name: 'read', since, call: 1 } })));
    expect(read).toMatch(/Reading….*1m 00s/);
    const edit = text(draw(live({ pending: { name: 'edit', since, call: 1 } })));
    expect(edit).toContain('Editing…');
    expect(edit).not.toContain('·');
  });

  it('draws a compaction note stream as a note', () => {
    const html = draw(live({ note: true, reasoning: 'r', content: 'Established: x' }));
    expect(html).toContain('class="note"');
    expect(text(html)).toContain('Compaction note');
  });

  it('draws a row per parallel subagent in the pending row’s place, on the server’s clock', () => {
    const skew = 3_600_000;
    const now = Date.now() + skew;
    const row = { task: 'trace the gate', calls: 2, since: now - 8000 };
    const read = { name: 'read', target: 'loop.ts' };
    const subagents = [
      { ...row, call: read, ended: { at: now - 4000, failed: false } },
      { ...row, call: read, ended: { at: now - 4000, failed: true } },
      { ...row, call: read },
    ];
    const pending = { name: 'subagent', since: now - 8000, call: 1 };
    const html = draw(live({ subagents, pending }), true, true, skew);
    expect(html.match(/Delegating…/g)).toHaveLength(1);
    expect(text(html)).toContain('Delegating… 2/3 finished in parallel');
    expect(text(html)).toContain('✓trace the gate2 calls · 4s · done');
    expect(text(html)).toContain('2trace the gate2 calls · 4s · failed');
    expect(text(html)).toContain('3trace the gate2 calls · 8s · Reading loop.ts');
    expect(html).toContain('subagents--under-block');
    expect(draw(live({ subagents: subagents.slice(2) }))).not.toContain('under-block');
    // A dialog hides the pending call, not the others still running.
    expect(draw(live({ subagents }))).toContain('subagent-row--running');
    expect(draw(live({ subagents }), false)).toBe('');
    expect(busyLabel(live({ subagents })).text).toBe('Subagents working');
  });

  it('indents a subagent’s stream', () => {
    expect(draw(live({ subagent: true, content: 'x' }))).toContain('class="live nest"');
  });

  it('folds a long plan by the TUI rule and offers every step', () => {
    const plan = Array.from({ length: 12 }, (_, i) => ({
      n: i + 1,
      text: `step ${i + 1}`,
      done: i < 3,
      waived: false,
    })) as unknown as NonNullable<WireLive['plan']>;
    const t = text(draw(live({ plan }), false));
    expect(t).toContain('steps 1–3 done');
    expect(t).toContain('4. step 4');
    expect(t).not.toContain('10. step 10');
    expect(t).toContain('… 3 more');
    expect(t).toContain('Show all 12 steps');
  });

  it('keeps the plan checklist when idle, and draws nothing else', () => {
    const plan = [
      { n: 1, text: 'Edit `a.ts`', paths: [], commands: [], snippets: [], done: true },
      { n: 2, text: 'Run tests', paths: [], commands: [], snippets: [], done: false },
      { n: 3, text: 'Skip', paths: [], commands: [], snippets: [], done: false, waived: true },
    ] as unknown as NonNullable<WireLive['plan']>;
    const html = draw(live({ plan, content: 'x' }), false);
    expect(text(html)).toContain('Plan 1/3 · 1 waived');
    expect(html).toContain('plan-step--done');
    expect(html).toContain('plan-step--next');
    expect(html).toContain('plan-step--waived');
    expect(html).not.toContain('busy');
    expect(draw(live({ plan }), true, false)).not.toContain('Plan 1/3');
    expect(draw(live(), false)).toBe('');
  });
});

describe('busyLabel', () => {
  it('ranks harness actions over the soft hint', () => {
    expect(busyLabel(live({ typechecking: true, looping: true })).text).toBe('Typechecking');
    expect(busyLabel(live({ backgroundWait: 2, looping: true })).text).toBe(
      'Waiting for 2 background tasks — /bg stops them',
    );
    expect(
      busyLabel(
        live({
          recovering: true,
          promptProgress: { total: 10000, cached: 0, processed: 4100, elapsedMs: 1000 },
        }),
      ).text,
    ).toMatch(/^Processing context 41%/);
    expect(busyLabel(live({ recovering: true, looping: true })).text).toBe(
      'Recovering from a loop',
    );
    expect(busyLabel(live({ rateLimitWait: 12_000, looping: true }))).toEqual({
      text: 'Rate limited, retrying in 12s',
      tone: 'info',
    });
    expect(busyLabel(live({ rateLimitWait: 12_000, typechecking: true })).text).toBe(
      'Typechecking',
    );
    expect(busyLabel(live({ looping: true })).text).toBe('Thinking — may be looping');
    const callProgress = { name: 'bash', chars: 4200 };
    expect(busyLabel(live({ callProgress, looping: true, subagent: true }))).toEqual({
      text: 'Writing tool call (bash) · 4.2k chars',
      tone: 'subagent',
    });
    expect(busyLabel(live({ streamStall: 3000, callProgress, looping: true }))).toEqual({
      text: 'Waiting 3s for the API',
      tone: 'info',
    });
    expect(
      busyLabel(
        live({ streamStall: 45_000, streamStallNoData: 45_000, callProgress, looping: true }),
      ),
    ).toEqual({
      text: 'Connection may be lost — no data for 45s',
      tone: 'info',
    });
    expect(
      busyLabel(live({ streamStall: 45_000, streamStallNoData: 45_000, streamStallOffline: true })),
    ).toEqual({
      text: 'Offline — no data for 45s',
      tone: 'info',
    });
    // The ordinary turn, thinking or running tools, rotates the working verbs.
    expect(busyLabel(live({ phase: 'tool' }))).toEqual({ text: null, tone: 'accent' });
  });
});

describe('BusyLine', () => {
  const label = (html: string) => /class="busy-label"[^>]*>([^<]*)</.exec(html)?.[1];

  it('draws the TUI spinner and a working verb for the ordinary turn', () => {
    const html = renderToStaticMarkup(<BusyLine text={null} tone="accent" words />);
    expect(html).toContain('class="busy-spinner"');
    expect(html).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
    const shown = label(html)!;
    expect(shown.endsWith('…')).toBe(true);
    expect(WORKING_WORDS).toContain(shown.slice(0, -1));
  });

  it('says Working with the verbs off, and keeps a harness state’s own words', () => {
    expect(label(renderToStaticMarkup(<BusyLine text={null} tone="accent" words={false} />))).toBe(
      'Working…',
    );
    expect(label(renderToStaticMarkup(<BusyLine text="Typechecking" tone="info" words />))).toBe(
      'Typechecking…',
    );
  });

  it('times the turn from the server’s clock, outside what a screen reader is told', () => {
    const now = Date.now();
    const html = renderToStaticMarkup(
      // This tab's clock runs a minute behind the server's.
      <BusyLine text="Typechecking" tone="info" words since={now + 18_000} clockOffset={60_000} />,
    );
    expect(html).toContain('<span class="busy-elapsed" aria-hidden="true">· 42s</span>');
    expect(renderToStaticMarkup(<BusyLine text={null} tone="accent" words />)).not.toContain(
      'busy-elapsed',
    );
  });

  it('sweeps at the TUI’s pace for the label’s length', () => {
    const html = renderToStaticMarkup(<BusyLine text="Typechecking" tone="info" words={false} />);
    // (13 chars + 6 pause) × 2 ticks × 80ms.
    expect(html).toContain('animation-duration:3040ms');
  });
});

describe('ReasoningBlock', () => {
  it('keeps the whole thought in one window, as markdown with its line breaks', () => {
    const html = renderToStaticMarkup(
      <ReasoningBlock text={'one\n\n\ntwo\nthree **bold**\n- item'} live />,
    );
    expect(html).toContain('reasoning-window');
    expect(html).toContain(
      '<p>one</p><p>two\nthree <strong>bold</strong></p><ul><li><span>item</span></li></ul>',
    );
    expect(html).not.toContain('**');
  });

  it('live and committed, the whole thought sits in the same window', () => {
    const long = Array.from({ length: 33 }, (_, i) => `line ${i + 1}`).join('\n');
    // The cap is the viewport, not a row count: SSR has no layout to measure the overflow with,
    // so the toggle is exercised in reasoningwindow.test.tsx; here the preview itself is checked.
    expect(renderToStaticMarkup(<ReasoningBlock text={long} live />)).not.toContain('<details');
    const done = renderToStaticMarkup(<ReasoningBlock text={long} />);
    expect(done).toMatch(/reasoning-window reasoning-tail/);
    // The preview carries no title of its own; the label above is the title.
    expect(done).not.toContain('title=');
  });
  it('committed and short, the window carries no toggle', () => {
    const short = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'].join('\n');
    expect(renderToStaticMarkup(<ReasoningBlock text={short} />)).not.toContain('<details');
  });
});
