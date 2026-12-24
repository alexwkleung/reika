import React from 'react';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { debugLog } from '../debug.js';
import { render } from 'ink-testing-library';
import { Text, render as renderToStream } from 'ink';
import { createController, emptyLive, type Controller } from '../controller.js';
import type { Session, SubmitOptions } from '../session.js';
import type { Config, Message } from '../types.js';
import {
  STREAM_FLUSH_MS,
  TYPECHECK_LINGER_MS,
  crossesTurnEdge,
  sameView,
  showsEstimateAtOnce,
  startsToolBlock,
  textToShow,
  toolToShow,
  useLiveView,
  viewForLiveChange,
  type LiveViewHandle,
} from './liveview.js';
import { createFrameWriter, createSyncedStdout, resetLastFrameAt } from './syncframe.js';

describe('liveview rules', () => {
  it('shows a continuation on the flush, and a clear or a reset at once', () => {
    expect(textToShow('ab', 'abcd')).toBe('ab');
    expect(textToShow('', 'abcd')).toBe('');
    expect(textToShow('abcd', '')).toBe('');
    expect(textToShow('abcd', 'xy')).toBe('xy');
  });

  it('replaces a tool block under another name at once, and waits on a first one', () => {
    const bash = { name: 'bash', output: 'a' };
    expect(toolToShow(bash, { name: 'bash', output: 'ab' })).toBe(bash);
    expect(toolToShow(bash, { name: 'grep', output: 'x' })).toEqual({ name: 'grep', output: 'x' });
    expect(toolToShow(bash, null)).toBeNull();
    expect(toolToShow(null, bash)).toBeNull();
    expect(toolToShow(bash, { name: 'bash', output: 'z' })).toEqual({ name: 'bash', output: 'z' });
  });

  it('counts a block the controller started as output', () => {
    const bash = { name: 'bash', output: 'a' };
    expect(startsToolBlock(null, bash)).toBe(true);
    expect(startsToolBlock({ name: 'grep', output: 'x' }, bash)).toBe(true);
    expect(startsToolBlock(bash, { name: 'bash', output: 'ab' })).toBe(false);
    expect(startsToolBlock(bash, null)).toBe(false);
  });

  it('finds the turn edges in the phase', () => {
    expect(crossesTurnEdge(null, 'thinking')).toBe(true);
    expect(crossesTurnEdge('tool', null)).toBe(true);
    expect(crossesTurnEdge('thinking', 'tool')).toBe(false);
    expect(crossesTurnEdge(null, null)).toBe(false);
  });

  it('shows only a round’s first estimate at once', () => {
    const est = { promptTokens: 5, completionTokens: 0 };
    expect(showsEstimateAtOnce(null, est)).toBe(true);
    expect(showsEstimateAtOnce(est, { ...est, completionTokens: 3 })).toBe(false);
    expect(showsEstimateAtOnce(est, null)).toBe(false);
  });

  it('takes every other field from the controller, and the running call unmasked', () => {
    const { usage: _u, ...shown } = { ...emptyLive(), content: 'ab' };
    const running = { name: 'bash', since: 1, call: 1 };
    const next = { ...emptyLive(), content: 'abcd', subagent: true, typechecking: true };
    const view = viewForLiveChange(shown, next, running, false);
    expect(view).toMatchObject({ content: 'ab', subagent: true, typechecking: false });
    expect(view.pending).toBe(running);
    expect('usage' in view).toBe(false);
    expect(sameView(view, { ...view })).toBe(true);
    expect(sameView(view, { ...view, content: 'abcd' })).toBe(false);
  });
});

// A controller on a fake session whose turn stays open until `end` is called.
function liveController() {
  const cfg = {
    autoApprove: 'off',
    models: ['local'],
    profiles: { default: { model: 'local', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test' } },
  } as unknown as Config;
  let opts: SubmitOptions | undefined;
  let end: () => void = () => {};
  const session = {
    profile: 'default',
    bundle: { cwd: '/repo/app', skills: [], fileIndex: [] },
    config: cfg,
    shrink: { sheds: 0, folds: 0 },
    lists: { agent: [], plan: [], chat: [], minimal: [], grind: [] },
    getSnapshot: () => ({ config: cfg }),
    subscribe: () => () => {},
    submit: (_text: string, o: SubmitOptions) =>
      new Promise<Message[]>(resolve => {
        opts = o;
        o.onTurnStart?.();
        end = () => {
          o.onTurnEnd?.();
          resolve([]);
        };
      }),
    updateBundle: () => {},
    switchSide: () => {},
    loadHistory: () => {},
    reset: () => {},
    mcp: { call: () => {}, commands: [], list: () => '' },
  };
  const controller = createController({ mode: 'agent', remember: () => {} });
  controller.attachSession(session as unknown as Session, 'default');
  controller.setStatus('idle');
  void controller.runTurn('x', {}, {});
  return {
    controller,
    ev: () => opts!.events!,
    turnOpts: () => opts!,
    end: () => end(),
  };
}

async function mount(controller: Controller) {
  const renders: LiveViewHandle[] = [];
  let latest: LiveViewHandle | undefined;
  function Probe() {
    const handle = useLiveView(controller);
    latest = handle;
    renders.push(handle);
    return <Text>{handle.view.content}</Text>;
  }
  const app = render(<Probe />);
  // The subscription is a passive effect.
  await vi.advanceTimersByTimeAsync(0);
  return { app, renders, now: () => latest! };
}

describe('useLiveView', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
    resetLastFrameAt();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetLastFrameAt();
  });

  it('publishes streamed text on the frame grid, and a live change between frames without it', async () => {
    const { controller, ev } = liveController();
    const { app, renders, now } = await mount(controller);
    await vi.advanceTimersByTimeAsync(0);
    const before = renders.length;
    // No frame has been painted yet, so the grid is already elapsed: the first text shows on the
    // next tick rather than waiting out a window.
    ev().onContentDelta!('a');
    ev().onContentDelta!('b');
    await vi.advanceTimersByTimeAsync(0);
    expect(now().view.content).toBe('ab');
    // A live change inside the window publishes at once, holding the text the frame is keeping.
    ev().onContentDelta!('c');
    ev().onSubagent!(true);
    expect(now().view).toMatchObject({ subagent: true, content: 'ab' });
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_MS);
    expect(now().view.content).toBe('abc');
    // The first flush, the subagent change and the second flush.
    expect(renders.length - before).toBe(3);
    app.unmount();
  });

  it('anchors each frame to the last one, so the cadence does not stretch', async () => {
    const { controller, ev } = liveController();
    const { app, now } = await mount(controller);
    ev().onContentDelta!('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(now().view.content).toBe('a');
    // A burst inside the window coalesces into the next grid frame, not into a frame of its own.
    ev().onContentDelta!('b');
    await vi.advanceTimersByTimeAsync(10);
    ev().onContentDelta!('c');
    expect(now().view.content).toBe('a');
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_MS - 10);
    expect(now().view.content).toBe('abc');
    app.unmount();
  });

  // The grid is a deadline, not a gap: a frame that lands 17ms past its slot does not push the next
  // one 33ms out from there, or every late frame would carry its lateness into the cadence.
  it('pays a late frame back out of the next interval', async () => {
    const { controller, ev } = liveController();
    const { app, now } = await mount(controller);
    ev().onContentDelta!('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(now().view.content).toBe('a');
    // A slow model: the next token lands 17ms after the slot it belonged to.
    await vi.advanceTimersByTimeAsync(50);
    ev().onContentDelta!('b');
    await vi.advanceTimersByTimeAsync(0);
    expect(now().view.content).toBe('ab');
    // The slot it missed is not carried forward: the frame after it is due at 66ms from the first,
    // 16ms from here — not 33ms from here.
    ev().onContentDelta!('c');
    await vi.advanceTimersByTimeAsync(15);
    expect(now().view.content).toBe('ab');
    await vi.advanceTimersByTimeAsync(1);
    expect(now().view.content).toBe('abc');
    app.unmount();
  });

  // Ink throttles its one render path to 32ms, leading and trailing: a publish inside that window
  // is deferred to the trailing edge, which reads as a 60ms stall in the stream followed by two
  // frames a millisecond apart. Anything else that repaints opens that window, so the flush waits
  // it out.
  it('waits for Ink’s render window to clear before publishing', async () => {
    const writer = createFrameWriter({ write: () => true });
    const { controller, ev } = liveController();
    const { app, now } = await mount(controller);
    ev().onContentDelta!('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(now().view.content).toBe('a');
    // The Working spinner repaints 20ms into the window, before the next delta arrives.
    await vi.advanceTimersByTimeAsync(20);
    writer.write('spinner frame');
    await vi.advanceTimersByTimeAsync(0);
    ev().onContentDelta!('b');
    // The grid slot is 13ms away, but Ink's window has not cleared: publishing there would be
    // deferred by Ink instead of painted.
    await vi.advanceTimersByTimeAsync(31);
    expect(now().view.content, 'the window is still open').toBe('a');
    await vi.advanceTimersByTimeAsync(1);
    expect(now().view.content).toBe('ab');
    app.unmount();
  });

  it('re-checks the window when the timer fires, not only when it is armed', async () => {
    const writer = createFrameWriter({ write: () => true });
    const { controller, ev } = liveController();
    const { app, now } = await mount(controller);
    ev().onContentDelta!('a');
    await vi.advanceTimersByTimeAsync(0);
    // The delta arms the flush for the slot 33ms on; the spinner repaints 20ms into that wait, so
    // by the time the timer fires the window is open again.
    ev().onContentDelta!('b');
    await vi.advanceTimersByTimeAsync(20);
    writer.write('spinner frame');
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_MS - 20);
    expect(now().view.content, 'armed before the spinner repainted').toBe('a');
    await vi.advanceTimersByTimeAsync(18);
    expect(now().view.content).toBe('a');
    await vi.advanceTimersByTimeAsync(1);
    expect(now().view.content).toBe('ab');
    app.unmount();
  });

  // A repaint faster than the window itself would otherwise defer the stream forever.
  it('gives up on the window after MAX_FLUSH_DEFERRALS waits', async () => {
    const writer = createFrameWriter({ write: () => true });
    const { controller, ev } = liveController();
    const { app, now } = await mount(controller);
    ev().onContentDelta!('a');
    await vi.advanceTimersByTimeAsync(0);
    ev().onContentDelta!('b');
    let repaints = 0;
    while (now().view.content === 'a' && repaints < 40) {
      writer.write('x');
      repaints++;
      await vi.advanceTimersByTimeAsync(8);
    }
    expect(now().view.content, 'held out by a repaint every 8ms').toBe('ab');
    app.unmount();
  });

  it('publishes at once when the grid has already elapsed', async () => {
    const { controller, ev } = liveController();
    const { app, now } = await mount(controller);
    ev().onContentDelta!('a');
    await vi.advanceTimersByTimeAsync(0);
    // A slow model: the next token lands well after the frame was due, so it draws on that tick.
    await vi.advanceTimersByTimeAsync(500);
    ev().onContentDelta!('b');
    await vi.advanceTimersByTimeAsync(0);
    expect(now().view.content).toBe('ab');
    app.unmount();
  });

  it('publishes a clear at once', async () => {
    const { controller, ev } = liveController();
    const { app, now } = await mount(controller);
    ev().onReasoningDelta!('thinking');
    ev().onContentDelta!('reply');
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_MS);
    expect(now().view).toMatchObject({ content: 'reply', reasoning: 'thinking' });
    ev().onMessage!({ role: 'assistant', content: 'reply' });
    expect(now().view).toMatchObject({ content: '', reasoning: '' });
    app.unmount();
  });

  it('does not render for a live change that moves only throttled fields', async () => {
    const { controller, ev } = liveController();
    const { app, renders } = await mount(controller);
    await vi.advanceTimersByTimeAsync(0);
    const before = renders.length;
    ev().onLiveUsage!({ promptTokens: 5, completionTokens: 0 });
    const afterFirst = renders.length;
    ev().onLiveUsage!({ promptTokens: 5, completionTokens: 1 });
    ev().onLiveUsage!({ promptTokens: 5, completionTokens: 2 });
    expect(afterFirst - before).toBe(1);
    expect(renders.length).toBe(afterFirst);
    app.unmount();
  });

  it('starts a fresh tool block at once when another tool’s output arrives', async () => {
    const { controller, ev } = liveController();
    const { app, now } = await mount(controller);
    ev().onToolProgress!('a', 'bash');
    expect(now().view.tool).toBeNull();
    await vi.advanceTimersByTimeAsync(STREAM_FLUSH_MS);
    expect(now().view.tool).toEqual({ name: 'bash', output: 'a' });
    ev().onToolProgress!('b', 'grep');
    expect(now().view.tool).toEqual({ name: 'grep', output: 'b' });
    app.unmount();
  });

  it('stamps streamed output, a first tool chunk included', async () => {
    const { controller, ev } = liveController();
    const { app, now } = await mount(controller);
    expect(now().lastOutputAtRef.current).toBe(0);
    ev().onToolProgress!('a', 'bash');
    expect(now().lastOutputAtRef.current).toBe(Date.now());
    await vi.advanceTimersByTimeAsync(500);
    ev().onToolProgress!('b', 'bash');
    expect(now().lastOutputAtRef.current).toBe(Date.now());
    await vi.advanceTimersByTimeAsync(500);
    ev().onContentDelta!('c');
    expect(now().lastOutputAtRef.current).toBe(Date.now());
    app.unmount();
  });

  it('pairs the first estimate with the total at once, takes later ones on the tick, and drops it at the end', async () => {
    const { controller, ev, end } = liveController();
    const { app, now } = await mount(controller);
    ev().onLiveUsage!({ promptTokens: 5000, completionTokens: 0 });
    expect(now().usage).toEqual({
      usage: { promptTokens: 5000, completionTokens: 0 },
      base: controller.getSnapshot().usage,
    });
    ev().onLiveUsage!({ promptTokens: 5000, completionTokens: 200 });
    expect(now().usage?.usage.completionTokens).toBe(0);
    now().tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(now().usage?.usage.completionTokens).toBe(200);
    // A clear waits for the tick (or the real count's new total).
    ev().onLiveUsage!(undefined);
    expect(now().usage).not.toBeNull();
    now().tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(now().usage).toBeNull();
    ev().onLiveUsage!({ promptTokens: 6000, completionTokens: 0 });
    expect(now().usage?.usage.promptTokens).toBe(6000);
    end();
    await vi.advanceTimersByTimeAsync(0);
    expect(now().usage).toBeNull();
    app.unmount();
  });

  it('shows a check at once and lingers once it settles', async () => {
    const { controller, ev } = liveController();
    const { app, now } = await mount(controller);
    ev().onTypecheck!(true);
    expect(now().view.typechecking).toBe(true);
    ev().onTypecheck!(false);
    await vi.advanceTimersByTimeAsync(TYPECHECK_LINGER_MS - 1);
    expect(now().view.typechecking).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(now().view.typechecking).toBe(false);
    app.unmount();
  });

  it('keeps back-to-back checks continuous', async () => {
    const { controller, ev } = liveController();
    const { app, now } = await mount(controller);
    ev().onTypecheck!(true);
    ev().onTypecheck!(false);
    await vi.advanceTimersByTimeAsync(TYPECHECK_LINGER_MS - 100);
    ev().onTypecheck!(true);
    await vi.advanceTimersByTimeAsync(TYPECHECK_LINGER_MS * 2);
    expect(now().view.typechecking).toBe(true);
    app.unmount();
  });

  it('ends the linger for a prefill worth naming, and keeps it for one that is not (#914)', async () => {
    const { controller, ev } = liveController();
    const { app, now } = await mount(controller);
    ev().onTypecheck!(true);
    ev().onTypecheck!(false);
    ev().onPromptProgress!({ total: 20000, cached: 19900, processed: 19900, elapsedMs: 0 });
    expect(now().view.typechecking).toBe(true);
    ev().onPromptProgress!({ total: 20000, cached: 0, processed: 0, elapsedMs: 0 });
    expect(now().view.typechecking).toBe(false);
    // A check still running keeps its label.
    ev().onTypecheck!(true);
    ev().onPromptProgress!({ total: 20000, cached: 0, processed: 10, elapsedMs: 0 });
    expect(now().view.typechecking).toBe(true);
    app.unmount();
  });

  it('clears a lingering check un-lingered at the turn’s end', async () => {
    const { controller, ev, end } = liveController();
    const { app, now } = await mount(controller);
    ev().onTypecheck!(true);
    ev().onTypecheck!(false);
    end();
    expect(now().view.typechecking).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    app.unmount();
  });

  it('clears its timers on unmount', async () => {
    const { controller, ev } = liveController();
    const { app } = await mount(controller);
    ev().onContentDelta!('a');
    ev().onTypecheck!(true);
    ev().onTypecheck!(false);
    expect(vi.getTimerCount()).toBe(2);
    app.unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads the running call unmasked while an approval is open', async () => {
    const { controller, ev, turnOpts } = liveController();
    const { app, now } = await mount(controller);
    ev().onToolStart!('bash');
    void turnOpts().requestApproval!({ tool: 'bash', subject: 'Run', preview: 'ls' });
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.live.pending).toBeNull();
    expect(now().view.pending).toMatchObject({ name: 'bash', call: 1 });
    controller.answerApproval(true);
    app.unmount();
  });

  it('logs one stream-frame line per painted frame, with the cadence it achieved', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reika-streamframe-'));
    const log = join(dir, 'debug.log');
    process.env.REIKA_DEBUG = '1';
    process.env.REIKA_DEBUG_FILE = log;
    process.env.REIKA_DEBUG_FRAMES = '1';
    try {
      // The line is written when the frame reaches the terminal, so the test paints each frame
      // through a real frame writer: that write is the paint the line reports.
      const writer = createFrameWriter({ write: () => true });
      const { controller, ev } = liveController();
      const { app } = await mount(controller);
      // First frame: no earlier frame to measure a gap against.
      ev().onContentDelta!('a');
      await vi.advanceTimersByTimeAsync(0);
      writer.write('frame');
      await vi.advanceTimersByTimeAsync(0);
      // A burst inside the window is painted on the grid, so it waited the cadence.
      ev().onContentDelta!('bc');
      await vi.advanceTimersByTimeAsync(STREAM_FLUSH_MS);
      writer.write('frame');
      await vi.advanceTimersByTimeAsync(0);
      const frames = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(l => l.includes('stream-frame '));
      expect(frames).toHaveLength(2);
      expect(frames[0]).toMatch(/stream-frame gap=\? cost=0 lag=0 chars=1$/);
      expect(frames[1]).toMatch(
        new RegExp(`stream-frame gap=${STREAM_FLUSH_MS} cost=0 lag=${STREAM_FLUSH_MS} chars=2$`),
      );
      app.unmount();
    } finally {
      delete process.env.REIKA_DEBUG;
      delete process.env.REIKA_DEBUG_FILE;
      delete process.env.REIKA_DEBUG_FRAMES;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The line is the terminal's cadence, not the flush's: a frame published on the grid that takes
  // 7ms to reach the screen shows that 7ms in its own cost and in the gap the next one measures.
  it('reports the gap between paints rather than between publishes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reika-streamframe-'));
    const log = join(dir, 'debug.log');
    process.env.REIKA_DEBUG = '1';
    process.env.REIKA_DEBUG_FILE = log;
    process.env.REIKA_DEBUG_FRAMES = '1';
    try {
      const writer = createFrameWriter({ write: () => true });
      const { controller, ev } = liveController();
      const { app } = await mount(controller);
      ev().onContentDelta!('a');
      await vi.advanceTimersByTimeAsync(0);
      writer.write('frame');
      await vi.advanceTimersByTimeAsync(0);
      ev().onContentDelta!('b');
      await vi.advanceTimersByTimeAsync(STREAM_FLUSH_MS);
      await vi.advanceTimersByTimeAsync(7);
      writer.write('frame');
      await vi.advanceTimersByTimeAsync(0);
      const frames = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(l => l.includes('stream-frame '));
      expect(frames).toHaveLength(2);
      expect(frames[1]).toMatch(
        new RegExp(
          `stream-frame gap=${STREAM_FLUSH_MS + 7} cost=7 lag=${STREAM_FLUSH_MS} chars=1$`,
        ),
      );
      app.unmount();
    } finally {
      delete process.env.REIKA_DEBUG;
      delete process.env.REIKA_DEBUG_FILE;
      delete process.env.REIKA_DEBUG_FRAMES;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Watched from before the publish, not after: a legacy root commits a setState synchronously, and
  // with the batching switched off (`REIKA_SYNC_OUTPUT=0`) Ink's write lands inside that commit. A
  // watcher registered after the publish would miss this frame and report the next one's paint, so
  // every line would read a full cadence of `cost` — the number the report reads as "Ink deferred
  // this frame".
  it('logs a frame written inside the publish against that frame, not the next one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reika-streamframe-'));
    const log = join(dir, 'debug.log');
    process.env.REIKA_DEBUG = '1';
    process.env.REIKA_DEBUG_FILE = log;
    process.env.REIKA_DEBUG_FRAMES = '1';
    try {
      const tty = new EventEmitter() as EventEmitter & {
        isTTY: boolean;
        columns: number;
        rows: number;
        write: (chunk: string) => boolean;
      };
      tty.isTTY = true;
      tty.columns = 120;
      tty.rows = 40;
      tty.write = () => true;
      const stdout = createSyncedStdout(tty as never, { REIKA_SYNC_OUTPUT: '0' });
      const { controller, ev } = liveController();
      let latest: LiveViewHandle | undefined;
      function Probe() {
        latest = useLiveView(controller);
        return <Text>{latest.view.content}</Text>;
      }
      const app = renderToStream(<Probe />, { stdout, patchConsole: false });
      await vi.advanceTimersByTimeAsync(0);
      ev().onContentDelta!('a');
      await vi.advanceTimersByTimeAsync(STREAM_FLUSH_MS);
      expect(latest!.view.content).toBe('a');
      ev().onContentDelta!('b');
      await vi.advanceTimersByTimeAsync(STREAM_FLUSH_MS);
      const frames = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(l => l.includes('stream-frame '));
      expect(frames).toHaveLength(2);
      expect(frames[0]).toMatch(/stream-frame gap=\? cost=0 .*chars=1$/);
      expect(frames[1]).toMatch(
        new RegExp(`stream-frame gap=${STREAM_FLUSH_MS} cost=0 .*chars=1$`),
      );
      app.unmount();
    } finally {
      delete process.env.REIKA_DEBUG;
      delete process.env.REIKA_DEBUG_FILE;
      delete process.env.REIKA_DEBUG_FRAMES;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes no stream-frame line under REIKA_DEBUG alone (#1342)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reika-streamframe-'));
    const log = join(dir, 'debug.log');
    process.env.REIKA_DEBUG = '1';
    process.env.REIKA_DEBUG_FILE = log;
    try {
      const { controller, ev } = liveController();
      const { app, now } = await mount(controller);
      ev().onContentDelta!('a');
      await vi.advanceTimersByTimeAsync(STREAM_FLUSH_MS);
      expect(now().view.content).toBe('a');
      debugLog('still on');
      const text = readFileSync(log, 'utf8');
      expect(text).toContain('still on');
      expect(text).not.toContain('stream-frame');
      app.unmount();
    } finally {
      delete process.env.REIKA_DEBUG;
      delete process.env.REIKA_DEBUG_FILE;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
