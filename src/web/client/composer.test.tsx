import { parseHTML } from 'linkedom';
import { describe, expect, it, vi } from 'vitest';
import {
  MODE_DETAILS,
  WIRE_MODES,
  type ClientMessage,
  type WireCatalog,
  type WireCompletion,
  type WireMessage,
  type WireState,
} from '../protocol.js';
import { PASTE_LINE_THRESHOLD as n } from '../../display/pastes.js';
import type { SendResult, UploadResult } from './send.js';

const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  HTMLElement: window.HTMLElement,
});
// react-dom checks `'oninput' in document` once at load; without it it takes an old-IE polyfill.
Object.assign(document, { oninput: null });

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { Composer, placeholderFor, sendFailure } = await import('./Composer.js');
const { IMAGES_UNSUPPORTED } = await import('./keys.js');

const session = (over: Partial<WireState> = {}): WireState => ({
  mode: 'agent',
  status: 'idle',
  error: null,
  model: 'local-model',
  profile: 'default',
  cwd: '/repo',
  autoApprove: 'off',
  unattended: false,
  usage: { promptTokens: 0, completionTokens: 0 },
  lastUsage: null,
  estimatedContext: null,
  contextWindow: null,
  contextUsable: null,
  shrink: { sheds: 0, folds: 0 },
  decodeRate: null,
  queue: [],
  approvals: { approved: 0, declined: 0 },
  preparing: false,
  sending: null,
  stage: null,
  modelPinned: false,
  session: null,
  offScreen: [],
  workingWords: false,
  busySince: null,
  pr: null,
  ...over,
});

const catalog: WireCatalog = {
  hints: { issue: '<number>', model: '[name]' },
  models: [
    {
      name: 'default',
      model: 'local-model',
      baseURL: 'http://127.0.0.1:1/v1',
      kind: 'model',
      active: true,
    },
    {
      name: 'kimi',
      model: 'kimi-k3',
      baseURL: 'http://127.0.0.1:2/v1',
      kind: 'profile',
      active: false,
    },
  ],
};

type MountOpts = {
  onBloom?: () => void;
  messages?: WireMessage[];
  reply?: SendResult;
  completions?: (text: string) => WireCompletion;
  session?: Partial<WireState>;
  history?: string[];
  waiting?: boolean;
  locked?: boolean;
  restoreLine?: { current: () => void };
  upload?: (file: Blob, signal?: AbortSignal) => Promise<UploadResult>;
};

async function mount(opts: MountOpts = {}) {
  const sent: ClientMessage[] = [];
  // Kept apart from `sent`: every typed prompt opens with one (#998).
  const typing: string[] = [];
  const send = (m: ClientMessage) => {
    if (m.type === 'typing') {
      typing.push(m.text);
      return Promise.resolve<SendResult>({ kind: 'ok' });
    }
    if (m.type === 'complete') {
      return Promise.resolve<SendResult>({ kind: 'ok', reply: opts.completions?.(m.text) ?? null });
    }
    sent.push(m);
    return Promise.resolve<SendResult>(opts.reply ?? { kind: 'ok' });
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (over: MountOpts = {}) =>
    act(async () =>
      root.render(
        <Composer
          send={send}
          upload={opts.upload}
          session={session({ ...opts.session, ...over.session })}
          catalog={catalog}
          history={over.history ?? opts.history ?? []}
          waiting={over.waiting ?? opts.waiting ?? false}
          locked={over.locked ?? opts.locked ?? false}
          restoreLine={opts.restoreLine}
          onBloom={opts.onBloom}
          messages={over.messages ?? opts.messages}
        />,
      ),
    );
  await render();
  const box = () => container.querySelector('textarea') as HTMLTextAreaElement;
  const type = (value: string) =>
    act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box()), 'value')!.set!;
      setter.call(box(), value);
      box().dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  const press = (key: string, extra: Record<string, unknown> = {}) =>
    act(async () => {
      const e = new window.Event('keydown', { bubbles: true, cancelable: true });
      for (const [k, v] of Object.entries({ key, shiftKey: false, isComposing: false, ...extra })) {
        Object.defineProperty(e, k, { value: v });
      }
      box().dispatchEvent(e);
    });
  const paste = (data: { types?: string[]; text?: string; files?: File[] }) =>
    act(async () => {
      const e = new window.Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'clipboardData', {
        value: {
          files: data.files ?? [],
          items: [...(data.types ?? []), ...(data.files ?? []).map(f => f.type)].map(type => ({
            kind: 'file',
            type,
          })),
          getData: (t: string) => (t === 'text/plain' ? (data.text ?? '') : ''),
        },
      });
      box().dispatchEvent(e);
    });
  const button = (label: string) =>
    container.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;
  const click = (el: Element) =>
    act(async () => {
      el.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
  return {
    sent,
    typing,
    container,
    box,
    type,
    press,
    paste,
    button,
    click,
    render,
    unmount: () => act(async () => root.unmount()),
  };
}

describe('Composer', () => {
  it('keeps /reika to the page, and in the box while a turn runs', async () => {
    const onBloom = vi.fn();
    const m = await mount({ onBloom, session: { status: 'busy' } });
    await m.type('/reika');
    await m.press('Enter');
    expect(onBloom).not.toHaveBeenCalled();
    expect(m.box().value).toBe('/reika');
    await m.render({ session: { status: 'idle' } });
    await m.press('Enter');
    expect(onBloom).toHaveBeenCalledTimes(1);
    expect(m.box().value).toBe('');
    expect(m.sent).toEqual([]);
    await m.unmount();
  });

  it('blooms for the bare name before a conversation, and sends it otherwise', async () => {
    const onBloom = vi.fn();
    const m = await mount({ onBloom });
    const enter = async () => {
      await m.type('reika');
      await m.press('Enter');
    };
    await enter();
    expect(onBloom).toHaveBeenCalledTimes(1);
    expect(m.sent).toEqual([]);
    await m.render({ messages: [{ role: 'user', content: 'name the package' }] });
    await enter();
    await m.render({ session: { mode: 'shell' } });
    await enter();
    await m.render({ session: { status: 'busy' } });
    await enter();
    expect(onBloom).toHaveBeenCalledTimes(1);
    expect(m.sent).toHaveLength(3);
    await m.unmount();
  });

  it('tells the server once when the box becomes a prompt (#998)', async () => {
    const m = await mount();
    await m.type('/mo');
    await m.type('h');
    await m.type('he');
    await m.type('');
    await m.type('x');
    expect(m.typing).toEqual(['h', 'x']);
  });

  it('Enter submits with the mode it was typed in and clears; Shift+Enter and composition do not', async () => {
    const m = await mount({ session: { mode: 'plan' } });
    await m.type('hello');
    await m.press('Enter', { shiftKey: true });
    await m.press('Enter', { isComposing: true });
    expect(m.sent).toEqual([]);
    await m.press('Enter');
    expect(m.sent).toEqual([{ type: 'submit', text: 'hello', mode: 'plan' }]);
    expect(m.box().value).toBe('');
    await m.unmount();
  });

  it('names the project folder before Send, the full path on hover', async () => {
    const m = await mount({ session: { cwd: '/Users/octocat/Git/app/' } });
    const folder = m.container.querySelector('.composer-folder')!;
    expect(folder.textContent).toBe('app');
    expect(folder.getAttribute('data-tip')).toBe('/Users/octocat/Git/app/');
    expect(folder.nextElementSibling?.getAttribute('aria-label')).toBe('Send');
    await m.unmount();
  });

  it('Send sends, and is off for an empty box', async () => {
    const m = await mount();
    expect(m.button('Send')!.disabled).toBe(true);
    await m.type('via the button');
    await m.click(m.button('Send')!);
    expect(m.sent).toEqual([{ type: 'submit', text: 'via the button', mode: 'agent' }]);
    await m.unmount();
  });

  it('keeps the text and shows why on a failed send', async () => {
    const m = await mount({
      reply: { kind: 'conflict', error: 'the mode is now shell, not agent' },
    });
    await m.type('keep me');
    await m.press('Enter');
    expect(m.box().value).toBe('keep me');
    expect(m.container.textContent).toContain('the mode is now shell, not agent');
    await m.unmount();
  });

  it('a signed-out send uses the banner’s wording', async () => {
    expect(sendFailure({ kind: 'signed-out' })).toMatch(/no longer accepts this tab/);
    expect(sendFailure({ kind: 'failed', status: null, error: 'offline' })).toBe(
      'Cannot reach the server: offline',
    );
    expect(sendFailure({ kind: 'ok' })).toBeNull();
  });

  it('blank text sends nothing', async () => {
    const m = await mount();
    await m.type('   ');
    await m.press('Enter');
    expect(m.sent).toEqual([]);
    await m.unmount();
  });

  it('a trailing backslash and Enter break the line, as in the TUI', async () => {
    const m = await mount();
    await m.type('first\\');
    await m.press('Enter');
    expect(m.box().value).toBe('first\n');
    expect(m.sent).toEqual([]);
    await m.unmount();
  });

  it('while busy: Stop for an empty box, the queue, Escape aborts, typed text is queued', async () => {
    const m = await mount({
      session: { status: 'busy', queue: [{ content: 'next thing', images: 0 }] },
    });
    expect(m.container.textContent).toContain('Queued');
    expect(m.container.textContent).toContain('next thing');
    expect(m.box().placeholder).toBe('Queue a message · Esc stops');
    await m.press('Escape');
    await m.click(m.button('Stop')!);
    expect(m.sent).toEqual([{ type: 'abort' }, { type: 'abort' }]);
    await m.type('queue this');
    expect(m.button('Stop')).toBeNull();
    await m.press('Enter');
    expect(m.sent.at(-1)).toEqual({ type: 'submit', text: 'queue this', mode: 'agent' });
    await m.unmount();
  });

  it('shows what a submit is waiting on', async () => {
    const m = await mount({ session: { stage: 'Fetching 1 pasted link' } });
    expect(m.container.querySelector('[role="status"]')?.textContent).toBe(
      'Fetching 1 pasted link…',
    );
    await m.unmount();
  });

  it('an image paste is refused with a message and inserts nothing', async () => {
    const m = await mount();
    await m.paste({ types: ['image/png'] });
    expect(m.container.textContent).toContain(IMAGES_UNSUPPORTED);
    expect(m.box().value).toBe('');
    await m.unmount();
  });

  describe('images (#979)', () => {
    const shot = (type = 'image/png') => new File([new Uint8Array(2048)], 'shot.png', { type });
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const uploading = () => {
      const answers: ((r: UploadResult) => void)[] = [];
      const upload = vi.fn(
        (_file: Blob, _signal?: AbortSignal) =>
          new Promise<UploadResult>(resolve => {
            answers.push(resolve);
          }),
      );
      // The newest upload unless one is named.
      return {
        upload,
        answer: (r: UploadResult, nth = answers.length - 1) => act(async () => answers[nth](r)),
      };
    };

    it('uploads a pasted image, shows its chip, and sends it with the line', async () => {
      const u = uploading();
      const m = await mount({ upload: u.upload, history: ['old [Image 2]'] });
      await m.type('what is');
      await m.paste({ files: [shot()] });
      expect(m.box().value).toBe('what is [Image 3] ');
      expect(m.container.textContent).toContain('Reading…');
      await m.press('Enter');
      expect(m.sent).toEqual([]);
      expect(m.container.textContent).toContain('An image is still being read.');
      await u.answer({ kind: 'ok', upload: { id, chars: 812 } });
      expect(m.container.textContent).toContain('812 chars');
      await m.press('Enter');
      expect(m.sent).toEqual([
        {
          type: 'submit',
          text: 'what is [Image 3] ',
          mode: 'agent',
          images: [{ marker: '[Image 3]', id }],
        },
      ]);
      expect(m.container.querySelector('.composer-images')).toBeNull();
      await m.unmount();
    });

    it('a failed read keeps its chip and takes the marker out of the box', async () => {
      const u = uploading();
      const m = await mount({ upload: u.upload });
      await m.paste({ files: [shot()] });
      await u.answer({ kind: 'failed', error: 'No text found in the pasted image.' });
      expect(m.box().value).toBe('');
      expect(m.container.querySelector('.composer-image-failed')?.textContent).toContain(
        'No text found',
      );
      await m.unmount();
    });

    it('removing a chip discards the upload and its marker', async () => {
      const u = uploading();
      const m = await mount({ upload: u.upload });
      await m.paste({ files: [shot()] });
      await u.answer({ kind: 'ok', upload: { id, chars: null } });
      expect(m.container.textContent).toContain('sent as an image');
      await m.click(m.button('Remove [Image 1]')!);
      expect(m.sent).toEqual([{ type: 'discard', ids: [id] }]);
      expect(m.box().value).toBe('');
      expect(m.container.querySelector('.composer-images')).toBeNull();
      await m.unmount();
    });

    it('removing a chip while its image is read ends the upload, late answer included', async () => {
      const u = uploading();
      const m = await mount({ upload: u.upload });
      await m.paste({ files: [shot()] });
      const signal = u.upload.mock.calls[0][1]!;
      expect(signal.aborted).toBe(false);
      await m.click(m.button('Remove [Image 1]')!);
      expect(signal.aborted).toBe(true);
      // The marker is free again: the first upload's late failure must not take the new one's.
      await m.paste({ files: [shot()] });
      expect(m.box().value).toBe('[Image 1] ');
      await u.answer({ kind: 'failed', error: 'aborted' }, 0);
      expect(m.box().value).toBe('[Image 1] ');
      expect(m.container.textContent).toContain('Reading…');
      await m.unmount();
    });

    it('shows the line a wait is for, until the wait ends', async () => {
      const m = await mount();
      const sending = 'read ./shot.png';
      await m.render({ session: { preparing: true, sending, stage: 'Describing image with vis' } });
      expect(m.container.querySelector('.composer')?.textContent).toContain(`Sending${sending}`);
      await m.render({ session: { preparing: false } });
      expect(m.container.querySelector('.composer')?.textContent).not.toContain(sending);
      await m.unmount();
    });

    it('Escape while a line is prepared stops it and brings the line and its image back', async () => {
      const u = uploading();
      const m = await mount({ upload: u.upload });
      await m.paste({ files: [shot()] });
      await u.answer({ kind: 'ok', upload: { id, chars: 40 } });
      await m.press('Enter');
      await m.render({ session: { preparing: true } });
      expect(m.box().value).toBe('');
      await m.press('Escape');
      expect(m.sent.at(-1)).toEqual({ type: 'abort' });
      await m.render({ session: { preparing: false } });
      expect(m.box().value).toBe('[Image 1] ');
      expect(m.container.querySelector('.composer-image-ready')?.textContent).toContain('40 chars');
      await m.unmount();
    });

    it("a line sent back by Don't send brings its image chips back", async () => {
      const u = uploading();
      const restoreLine = { current: () => {} };
      const m = await mount({ upload: u.upload, restoreLine });
      await m.paste({ files: [shot()] });
      await u.answer({ kind: 'ok', upload: { id, chars: 40 } });
      await m.press('Enter');
      expect(m.container.querySelector('.composer-images')).toBeNull();
      await act(async () => restoreLine.current());
      expect(m.box().value).toBe('[Image 1] ');
      expect(m.container.querySelector('.composer-image-ready')?.textContent).toContain('40 chars');
      await m.press('Enter');
      expect(m.sent.at(-1)).toMatchObject({ images: [{ marker: '[Image 1]', id }] });
      await m.unmount();
    });

    it('shows a thumbnail that opens the image, and lets its URL go with the chip', async () => {
      const made = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:thumb-1');
      const revoked = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const u = uploading();
      const m = await mount({ upload: u.upload });
      await m.paste({ files: [shot()] });
      await u.answer({ kind: 'ok', upload: { id, chars: 9 } });
      const thumb = m.button('View [Image 1]')!;
      expect(thumb.querySelector('img')?.getAttribute('src')).toBe('blob:thumb-1');
      await m.click(thumb);
      const dialog = m.container.querySelector('.image-preview');
      expect(dialog?.getAttribute('aria-label')).toBe('[Image 1] shot.png · 2 KB');
      expect(dialog?.querySelector('img')?.getAttribute('src')).toBe('blob:thumb-1');
      await act(async () => {
        const e = new window.Event('keydown', { bubbles: true, cancelable: true });
        Object.defineProperty(e, 'key', { value: 'Escape' });
        document.dispatchEvent(e);
      });
      expect(m.container.querySelector('.image-preview')).toBeNull();
      expect(revoked).not.toHaveBeenCalled();
      await m.click(m.button('Remove [Image 1]')!);
      expect(revoked).toHaveBeenCalledWith('blob:thumb-1');
      made.mockRestore();
      revoked.mockRestore();
      await m.unmount();
    });

    it('refuses a type the server does not take, and anything in shell mode', async () => {
      const u = uploading();
      const m = await mount({ upload: u.upload });
      await m.paste({ files: [shot('image/svg+xml')] });
      expect(m.container.textContent).toContain('Only PNG, JPEG, WebP and GIF');
      const sh = await mount({ upload: u.upload, session: { mode: 'shell' } });
      await sh.paste({ files: [shot()] });
      expect(sh.container.textContent).toContain("Can't attach an image in shell mode.");
      expect(u.upload).not.toHaveBeenCalled();
      await m.unmount();
      await sh.unmount();
    });
  });

  it('parks a large paste as a marker numbered above the history, and sends it beside the text', async () => {
    const m = await mount({ history: [`old [Pasted text #3 +${n} lines]`] });
    const log = 'line\n'.repeat(n);
    await m.type('why? ');
    await m.paste({ text: log });
    const marker = `[Pasted text #4 +${n} lines]`;
    expect(m.box().value).toBe(`why? ${marker}`);
    await m.press('Enter');
    expect(m.sent).toEqual([
      { type: 'submit', text: `why? ${marker}`, mode: 'agent', pastes: [{ marker, text: log }] },
    ]);
    await m.unmount();
  });

  it('a small paste goes in as text', async () => {
    const m = await mount();
    await m.paste({ text: 'short' });
    expect(m.sent).toEqual([]);
    await m.unmount();
  });

  it('↑ recalls the shared history and ↓ brings the draft back', async () => {
    const m = await mount({ history: ['first', 'second'] });
    await m.type('draft');
    await m.press('ArrowUp');
    expect(m.box().value).toBe('second');
    await m.press('ArrowUp');
    expect(m.box().value).toBe('first');
    await m.press('ArrowDown');
    await m.press('ArrowDown');
    expect(m.box().value).toBe('draft');
    await m.unmount();
  });

  it('asks the server for completions and applies one; Enter on a complete line sends it', async () => {
    const asked: string[] = [];
    const m = await mount({
      completions: text => {
        asked.push(text);
        return text.startsWith('/mo')
          ? {
              kind: 'command',
              partial: text,
              items: [
                { value: '/model', display: '/model  —  pick a model' },
                { value: '/mode', display: '/mode  —  made up' },
              ],
            }
          : null;
      },
    });
    await m.type('plain');
    await m.type('/mo');
    expect(asked).toEqual(['/mo']);
    const options = () => [...m.container.querySelectorAll('[role="option"]')];
    expect(options().map(o => o.textContent)).toEqual(['/modelpick a model', '/modemade up']);
    await m.press('ArrowDown');
    expect(options()[1]!.getAttribute('aria-selected')).toBe('true');
    await m.press('ArrowUp');
    await m.press('Tab');
    expect(m.box().value).toBe('/model');
    expect(options()).toEqual([]);

    await m.type('/model');
    await m.press('Enter');
    expect(m.sent).toEqual([{ type: 'submit', text: '/model', mode: 'agent' }]);
    await m.unmount();
  });

  it('Escape closes the completion list without stopping a turn', async () => {
    const m = await mount({
      session: { status: 'busy' },
      completions: () => ({
        kind: 'file',
        partial: '@',
        items: [{ value: '@a.ts', display: 'a.ts' }],
      }),
    });
    await m.type('@');
    await m.press('Escape');
    expect(m.container.querySelector('[role="listbox"]')).toBeNull();
    expect(m.sent).toEqual([]);
    await m.unmount();
  });

  it('draws what a command takes after its space, and never sends it', async () => {
    const m = await mount();
    const hint = () => m.container.querySelector('.composer-hint')?.textContent ?? null;
    await m.type('/issue');
    expect(hint()).toBeNull();
    await m.type('/issue ');
    expect(hint()).toBe('<number>');
    expect(m.box().value).toBe('/issue ');
    expect(m.box().getAttribute('aria-description')).toBe('<number>');
    await m.type('/issue 4');
    expect(hint()).toBeNull();
    expect(m.box().getAttribute('aria-description')).toBeNull();
    await m.press('Enter');
    expect(m.sent).toEqual([expect.objectContaining({ type: 'submit', text: '/issue 4' })]);
    await m.unmount();
  });

  it('Enter on a full command sends it even when it wants an argument; a partial one is filled in', async () => {
    const m = await mount({
      completions: text => ({
        kind: 'command',
        partial: text,
        items: [{ value: '/issue', display: '/issue <number>', needsArgument: true }],
      }),
    });
    await m.type('/iss');
    await m.press('Enter');
    expect(m.box().value).toBe('/issue ');
    expect(m.sent).toEqual([]);
    await m.type('/issue');
    await m.press('Enter');
    expect(m.sent).toEqual([expect.objectContaining({ type: 'submit', text: '/issue' })]);
    await m.unmount();
  });

  it('attach starts an @ mention and opens file completion', async () => {
    const asked: string[] = [];
    const m = await mount({
      completions: text => {
        asked.push(text);
        return null;
      },
    });
    await m.type('look at');
    await m.click(m.button('Attach a file')!);
    expect(m.box().value).toBe('look at @');
    expect(asked.at(-1)).toBe('look at @');
    await m.unmount();
  });

  it('the mode pill switches through the server, and is off while a prompt runs', async () => {
    const m = await mount();
    await m.click(m.button('Mode: agent')!);
    const items = [...m.container.querySelectorAll('[role="menuitemradio"]')];
    // Each mode carries what it is for, since the page shows no banner line for a switch.
    expect(items.map(i => i.querySelector('.pill-option-label')?.textContent)).toEqual([
      ...WIRE_MODES,
    ]);
    expect(items.map(i => i.querySelector('.pill-option-hint')?.textContent)).toEqual(
      WIRE_MODES.map(mode => MODE_DETAILS[mode]),
    );
    const plan = items.find(o => o.querySelector('.pill-option-label')?.textContent === 'plan')!;
    await m.click(plan);
    expect(m.sent).toEqual([{ type: 'mode', mode: 'plan' }]);
    for (const over of [
      { status: 'busy' as const },
      { preparing: true },
      { queue: [{ content: 'x', images: 0 }] },
    ]) {
      await m.render({ session: over });
      expect(m.button('Mode: agent')!.disabled).toBe(true);
      expect(m.button('Model: local-model')!.disabled).toBe(true);
    }
    await m.unmount();
  });

  it('the model pill lists the catalog and picks one', async () => {
    const m = await mount();
    await m.click(m.button('Model: local-model')!);
    const items = [...m.container.querySelectorAll('[role="menuitemradio"]')];
    expect(items.map(i => [i.textContent, i.getAttribute('aria-checked')])).toEqual([
      ['defaultlocal-model', 'true'],
      ['kimikimi-k3', 'false'],
    ]);
    await m.click(items[1]!);
    expect(m.sent).toEqual([{ type: 'model', name: 'kimi' }]);
    await m.unmount();
  });

  it('is disabled with a line while a dialog waits', async () => {
    const m = await mount({ waiting: true });
    expect(m.box().disabled).toBe(true);
    expect(m.container.textContent).toContain('Answer above to continue.');
    expect(m.button('Mode: agent')!.disabled).toBe(true);
    await m.unmount();
  });

  it("takes back its own line on a confirm's Don't send, and only once", async () => {
    const restoreLine = { current: () => {} };
    const m = await mount({ restoreLine });
    await m.type('verify the change');
    await m.press('Enter');
    expect(m.box().value).toBe('');
    await act(async () => restoreLine.current());
    expect(m.box().value).toBe('verify the change');
    await m.type('');
    await act(async () => restoreLine.current());
    expect(m.box().value).toBe('');
    await m.unmount();
  });

  it('does not take back a line it queued behind a running turn', async () => {
    const restoreLine = { current: () => {} };
    const m = await mount({ restoreLine, session: { status: 'busy' } });
    await m.type('later');
    await m.press('Enter');
    await act(async () => restoreLine.current());
    expect(m.box().value).toBe('');
    await m.unmount();
  });

  it('is locked when the server speaks another version', async () => {
    const m = await mount({ locked: true });
    expect(m.box().disabled).toBe(true);
    expect(m.box().placeholder).toBe('Reload the page to keep going');
    expect(m.button('Mode: agent')!.disabled).toBe(true);
    await m.unmount();
  });

  it('places the TUI’s hint, a shell mode prompt and nothing about images', () => {
    expect(placeholderFor('agent', false, false)).toBe('Type / for commands, @ to attach files');
    expect(placeholderFor('shell', false, false)).toBe('Run a shell command');
    expect(placeholderFor('shell', true, false)).toBe('Queue a message · Esc stops');
  });
});
