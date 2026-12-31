import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type ServerEvent, type WireLive, type WireState } from '../protocol.js';

// What one update puts on the page in its own commit, before anything can paint or interrupt.
// Run without `act`, which would flush a deferred render too and hide the difference.
const { window, document } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>',
);
Object.assign(globalThis, { window, document });
Object.assign(window, { scrollTo: () => {} });

const live = (content: string): ServerEvent => ({
  type: 'live',
  now: 0,
  live: {
    phase: 'thinking',
    content,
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
  } satisfies WireLive,
});

const busy: ServerEvent = {
  type: 'state',
  seq: 0,
  state: {
    mode: 'agent',
    status: 'busy',
    busySince: 0,
    error: null,
    model: 'test',
    profile: 'default',
    cwd: '/repo',
    autoApprove: 'safe',
    unattended: false,
    usage: { promptTokens: 0, completionTokens: 0 },
    lastUsage: null,
    estimatedContext: null,
    contextWindow: null,
    contextUsable: null,
    shrink: { sheds: 0, folds: 0 },
    decodeRate: null,
    queue: [],
    approvals: { edits: 0, commands: 0 },
    preparing: false,
    stage: null,
    sending: null,
    modelPinned: false,
    session: null,
    offScreen: [],
    workingWords: false,
    pr: null,
  } as unknown as WireState,
};

let unmount = () => {};
afterEach(() => unmount());

async function mountApp() {
  const { createRoot } = await import('react-dom/client');
  const { flushSync } = await import('react-dom');
  const { App } = await import('./App.js');
  const { createHolder } = await import('./holder.js');
  const { foldEvent, initialClientState } = await import('./store.js');
  const state = createHolder(initialClientState);
  const connection = createHolder({ signIn: null, stream: null });
  const root = createRoot(document.getElementById('root')!);
  unmount = () => root.unmount();
  flushSync(() =>
    root.render(
      <App
        state={state}
        connection={connection}
        schedule={cb => cb()}
        send={async () => ({ kind: 'ok' })}
      />,
    ),
  );
  // Effects subscribe the App to the holder; they run in a task of their own.
  await new Promise(resolve => setTimeout(resolve, 20));
  return (...events: ServerEvent[]) =>
    flushSync(() => state.update(s => events.reduce((acc, e) => foldEvent(acc, e), s)));
}

const transcript = () => document.querySelector('.transcript')!.textContent ?? '';

describe('the transcript lands in the commit of the update that carries it', () => {
  it("draws a snapshot's rows at once, so a running stream cannot hold them back", async () => {
    const fold = await mountApp();
    fold(
      { type: 'hello', seq: 0, version: PROTOCOL_VERSION },
      {
        type: 'reset',
        seq: 0,
        messages: [{ role: 'user', content: 'first question' }],
        more: true,
      },
      { type: 'messages', seq: 0, messages: [{ role: 'assistant', content: 'first answer' }] },
      live('streaming'),
    );
    expect(transcript()).toContain('first question');
    expect(transcript()).toContain('first answer');
  });

  it('swaps a finished reply for its row with no commit showing neither', async () => {
    const fold = await mountApp();
    fold({ type: 'hello', seq: 0, version: PROTOCOL_VERSION }, busy, live('the whole reply'));
    expect(document.querySelector('.app-main')!.textContent).toContain('the whole reply');
    fold(
      { type: 'message', seq: 1, message: { role: 'assistant', content: 'the whole reply' } },
      live(''),
    );
    expect(transcript()).toContain('the whole reply');
  });
});
