import { parseHTML } from 'linkedom';
import { describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION, type ServerEvent } from '../protocol.js';
import type * as MessageRowModule from './MessageRow.js';
import type * as TooltipModule from './Tooltip.js';

// react-dom's client renderer on a linkedom document: the one test here that needs updates, which
// renderToStaticMarkup cannot show.
const { window, document } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>',
);
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
Object.assign(window, { scrollTo: () => {} });

const renders = vi.hoisted(() => ({ rows: 0 }));
vi.mock('./MessageRow.js', async importOriginal => {
  const { memo } = await import('react');
  const real = await importOriginal<typeof MessageRowModule>();
  const Counted = memo(function Counted(props: Parameters<typeof real.MessageRow>[0]) {
    renders.rows++;
    return <real.MessageRow {...props} />;
  });
  return { MessageRow: Counted };
});

// Counts executions of History's own body, not a wrapper around it: the rail's show button calls
// `tip('Show history', …)` once per render and nothing below History does. A non-memoised History
// re-executes on every App render; a memoised one does not.
const history = vi.hoisted(() => ({ renders: 0 }));
vi.mock('./Tooltip.js', async importOriginal => {
  const real = await importOriginal<typeof TooltipModule>();
  return {
    ...real,
    tip: (text: Parameters<typeof real.tip>[0], opts?: Parameters<typeof real.tip>[1]) => {
      if (text === 'Show history') history.renders++;
      return real.tip(text, opts);
    },
  };
});

describe('committed rows are memoised', () => {
  it('a live update re-renders no row, and a new message renders only itself', async () => {
    const { act } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { App } = await import('./App.js');
    const { createHolder } = await import('./holder.js');
    const { foldEvent, initialClientState } = await import('./store.js');
    const state = createHolder(initialClientState);
    const connection = createHolder({ signIn: null, stream: null });
    const send = (e: ServerEvent) => act(async () => state.update(s => foldEvent(s, e)));
    const root = createRoot(document.getElementById('root')!);
    await act(async () =>
      root.render(
        <App
          state={state}
          connection={connection}
          schedule={cb => cb()}
          send={async () => ({ kind: 'ok' })}
        />,
      ),
    );
    await send({ type: 'hello', seq: 0, version: PROTOCOL_VERSION });
    await send({
      type: 'reset',
      seq: 0,
      messages: [
        { role: 'user', content: 'one' },
        { role: 'assistant', content: 'two' },
      ],
    });
    await send({
      type: 'live',
      now: 0,
      live: {
        phase: 'thinking',
        content: 'streaming',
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
      },
    });
    const historyAfterSnapshot = history.renders;
    await send({ type: 'delta', channel: 'content', text: ' more' });
    expect(renders.rows).toBe(2);
    // The sidebar is not redrawn by any of it: only a change to the session itself reaches it.
    expect(history.renders).toBe(historyAfterSnapshot);
    await send({ type: 'message', seq: 1, message: { role: 'system', content: 'three' } });
    expect(renders.rows).toBe(3);
    expect(history.renders).toBe(historyAfterSnapshot);
    expect(document.querySelectorAll('.row').length).toBeGreaterThanOrEqual(3);
    await act(async () => root.unmount());
  });
});
