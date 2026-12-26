import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TYPING_PAUSE_MS } from '../../display/typinghold.js';
import type { ClientMessage } from '../protocol.js';
import type { SendResult } from './send.js';
import type { OpenDialog } from './store.js';

// The input box and a dialog wired as App.tsx wires them: a dialog that opens mid-word leaves the
// box live and takes no focus and no key until the typing pauses.

const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  HTMLElement: window.HTMLElement,
});
Object.assign(document, { oninput: null });

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { Composer } = await import('./Composer.js');
const { Dialogs } = await import('./Dialogs.js');
const { useTypingHold } = await import('./usetypinghold.js');

const APPROVAL: OpenDialog = {
  id: 'd1',
  dialog: { kind: 'approval', tool: 'bash', subject: '/repo', preview: 'ls' },
};

let sent: ClientMessage[] = [];
const send = (m: ClientMessage) => {
  sent.push(m);
  return Promise.resolve<SendResult>({ kind: 'ok' });
};

function Wired({ dialogs }: { dialogs: OpenDialog[] }) {
  const hold = useTypingHold(dialogs[0]?.id ?? null);
  return (
    <>
      <Dialogs dialogs={dialogs} send={send} held={hold.held} />
      <Composer
        send={send}
        session={null}
        catalog={null}
        history={[]}
        waiting={dialogs.length > 0 && !hold.held}
        locked={false}
        onKey={hold.onKey}
      />
    </>
  );
}

let focused: string[] = [];
const proto = window.HTMLElement.prototype as { focus: () => void };
const originalFocus = proto.focus;

async function mount() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (dialogs: OpenDialog[]) =>
    act(async () => root.render(<Wired dialogs={dialogs} />));
  await render([]);
  const box = () => container.querySelector('textarea') as HTMLTextAreaElement;
  const key = (k: string, target: EventTarget = box()) =>
    act(async () => {
      const e = new window.Event('keydown', { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'key', { value: k });
      target.dispatchEvent(e);
    });
  const wait = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
  focused = [];
  return { render, box, key, wait, unmount: () => act(async () => root.unmount()) };
}

describe('a dialog that opens while the input box is being typed in', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    proto.focus = function (this: HTMLElement) {
      focused.push(this.textContent ?? '');
    };
  });
  afterEach(() => {
    proto.focus = originalFocus;
    vi.useRealTimers();
  });

  it('leaves the box live and unfocused until the typing pauses, then takes the focus', async () => {
    const m = await mount();
    await m.key('a');
    await m.render([APPROVAL]);
    expect(m.box().disabled).toBe(false);
    // Each key restarts the pause.
    await m.wait(TYPING_PAUSE_MS - 100);
    await m.key(' ');
    await m.wait(TYPING_PAUSE_MS - 100);
    expect(m.box().disabled).toBe(false);
    expect(focused).toEqual([]);
    await m.wait(200);
    expect(m.box().disabled).toBe(true);
    expect(focused).toEqual(['Approve1']);
    await m.unmount();
  });

  it('counts the key typed on the page that moved the focus to the box', async () => {
    const m = await mount();
    await m.key('a', document.body);
    await m.render([APPROVAL]);
    expect(m.box().disabled).toBe(false);
    await m.unmount();
  });

  it('takes the focus at once when nothing is being typed, or the line was just sent', async () => {
    for (const keys of [[], ['a', 'Enter']]) {
      const m = await mount();
      for (const k of keys) await m.key(k);
      await m.render([APPROVAL]);
      expect(m.box().disabled).toBe(true);
      expect(focused).toContain('Approve1');
      await m.unmount();
    }
  });

  it('Escape in the box does not stop the turn from under the draft', async () => {
    const m = await mount();
    await m.key('a');
    await m.render([APPROVAL]);
    await m.key('Escape');
    expect(sent.filter(s => s.type === 'abort')).toEqual([]);
    await m.unmount();
  });
});
