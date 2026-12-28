import { parseHTML } from 'linkedom';
import { describe, expect, it, vi } from 'vitest';
import { resumeFolderConfirmSpec, toggleConfirmSpec } from '../../ui/dialogspecs.js';
import { confirmDialog, type ClientMessage, type WireDialog } from '../protocol.js';
import type { SendResult, UploadResult } from './send.js';
import type { OpenDialog } from './store.js';
import type { Upload } from './Composer.js';

const { window, document } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>',
);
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
const { ANSWERED_ELSEWHERE, Dialogs } = await import('./Dialogs.js');

type Pending = { message: ClientMessage; resolve: (r: SendResult) => void };

async function mount(
  dialog: WireDialog,
  opts: { reply?: SendResult; hold?: boolean; upload?: Upload } = {},
) {
  const sent: ClientMessage[] = [];
  const pending: Pending[] = [];
  const send = (message: ClientMessage) => {
    sent.push(message);
    if (opts.hold) return new Promise<SendResult>(resolve => pending.push({ message, resolve }));
    return Promise.resolve<SendResult>(opts.reply ?? { kind: 'ok' });
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const dialogs: OpenDialog[] = [{ id: 'd1', dialog }];
  const counts = { restored: 0 };
  await act(async () =>
    root.render(
      <Dialogs
        dialogs={dialogs}
        send={send}
        upload={opts.upload}
        onDontSend={() => void counts.restored++}
      />,
    ),
  );
  const buttons = () => [...container.querySelectorAll('button')] as HTMLButtonElement[];
  const button = (label: string) => {
    const b = buttons().find(x => x.textContent!.includes(label));
    if (!b)
      throw new Error(
        `no button ${label}: ${buttons()
          .map(x => x.textContent)
          .join(' | ')}`,
      );
    return b;
  };
  const click = (label: string) =>
    act(async () => {
      button(label).dispatchEvent(new window.Event('click', { bubbles: true }));
    });
  const type = (value: string, label?: string) =>
    act(async () => {
      const input = container.querySelector(
        label ? `input[aria-label="${label}"]` : 'input',
      ) as HTMLInputElement;
      setValue(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  const key = (
    k: string,
    target: EventTarget = document.body,
    extra: Record<string, unknown> = {},
  ) =>
    act(async () => {
      const e = new window.Event('keydown', { bubbles: true, cancelable: true });
      for (const [name, value] of Object.entries({ key: k, ...extra })) {
        Object.defineProperty(e, name, { value });
      }
      target.dispatchEvent(e);
    });
  const field = (label: string) =>
    container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  const transfer = (files: File[]) => ({
    files,
    items: files.map(f => ({ kind: 'file', type: f.type })),
    getData: () => '',
  });
  const paste = (label: string, files: File[]) =>
    act(async () => {
      const e = new window.Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'clipboardData', { value: transfer(files) });
      field(label).dispatchEvent(e);
    });
  const drop = (label: string, files: File[]) =>
    act(async () => {
      const e = new window.Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(e, 'dataTransfer', { value: transfer(files) });
      field(label).dispatchEvent(e);
    });
  return {
    sent,
    pending,
    get restored() {
      return counts.restored;
    },
    container,
    field,
    paste,
    drop,
    button,
    click,
    type,
    key,
    unmount: () => act(async () => root.unmount()),
  };
}

// React tracks an input's value through the prototype setter; going around it is how a test types.
function setValue(input: HTMLInputElement, value: string) {
  const proto = Object.getPrototypeOf(input);
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
}

const approval: WireDialog = {
  kind: 'approval',
  tool: 'bash',
  subject: '/repo',
  preview: 'rm -rf build',
  warnings: ['Recursive delete'],
};

describe('approval', () => {
  it('Approve, Always and Decline send exactly the approval answers', async () => {
    for (const [label, expected] of [
      ['Approve', { type: 'answer', id: 'd1', kind: 'approval', answer: true }],
      [
        'Always (this session)',
        { type: 'answer', id: 'd1', kind: 'approval', answer: true, always: true },
      ],
      ['Decline', { type: 'answer', id: 'd1', kind: 'approval', answer: false }],
    ] as const) {
      const m = await mount(approval);
      expect(m.container.textContent).toContain('rm -rf build');
      expect(m.container.textContent).toContain('Recursive delete');
      await m.click(label);
      expect(m.sent).toEqual([expected]);
      await m.unmount();
    }
  });

  it('No with a typed reason declines with feedback', async () => {
    const m = await mount(approval);
    await m.type('  use the clean script  ');
    expect(m.button('Decline, with reason')).toBeDefined();
    await m.click('Decline');
    expect(m.sent).toEqual([
      { type: 'answer', id: 'd1', kind: 'approval', answer: { feedback: 'use the clean script' } },
    ]);
    await m.unmount();
  });

  it('an Enter that commits an IME composition sends neither a reason nor an own answer', async () => {
    const question: WireDialog = {
      kind: 'question',
      question: 'Which?',
      options: [{ label: 'A' }],
    };
    for (const [dialog, label] of [
      [approval, 'Reason for declining'],
      [question, 'Something else'],
    ] as const) {
      const m = await mount(dialog);
      await m.type('ni', label);
      await m.key('Enter', m.field(label), { isComposing: true });
      // Safari's: the composition has already ended, and only the key code says so.
      await m.key('Enter', m.field(label), { isComposing: false, keyCode: 229 });
      expect(m.sent).toEqual([]);
      await m.key('Enter', m.field(label));
      expect(m.sent).toHaveLength(1);
      await m.unmount();
    }
  });

  it('a diff-shaped preview draws as a diff; a bash one as text', async () => {
    const edit = await mount({
      kind: 'approval',
      tool: 'edit',
      subject: 'a.ts',
      preview: '- old\n+ new',
      startLine: 4,
    });
    expect(edit.container.querySelector('.diff-row--added')).not.toBeNull();
    await edit.unmount();
    const bash = await mount(approval);
    expect(bash.container.querySelector('pre.dialog-preview')).not.toBeNull();
    await bash.unmount();
  });

  it('highlights a bash preview by the TUI rules: each heredoc body as what it holds (#1280)', async () => {
    const preview = ["cat > a.py <<'EOF'", "# it's a comment", 'x = 1', 'EOF', 'echo done'].join(
      '\n',
    );
    const m = await mount({ ...approval, preview });
    const pre = m.container.querySelector('pre.dialog-preview')!;
    expect(pre.textContent).toBe(preview);
    expect(pre.querySelector('.hljs-comment')!.textContent).toBe("# it's a comment");
    expect(pre.querySelector('.hljs-number')!.textContent).toBe('1');
    const strings = [...pre.querySelectorAll('.hljs-string')].map(s => s.textContent);
    expect(strings).toContain('EOF');
    expect(strings.some(s => s!.includes('done'))).toBe(false);
    expect([...pre.querySelectorAll('.hljs-built_in')].at(-1)!.textContent).toBe('echo');
    await m.unmount();
  });

  it('says what will happen: the command and where, or the file with its +/- count', async () => {
    const bash = await mount(approval);
    expect(bash.container.querySelector('.dialog-title')!.textContent).toBe(
      'Run a commandin /repo',
    );
    expect(bash.container.querySelector('.dialog-kicker')!.textContent).toBe('Approval needed');
    await bash.unmount();
    const edit = await mount({
      kind: 'approval',
      tool: 'edit',
      subject: 'src/a.ts',
      preview: '  keep\n- old\n+ new\n+ more',
    });
    expect(edit.container.querySelector('.dialog-title')!.textContent).toBe('Editsrc/a.ts+2 −1');
    await edit.unmount();
  });

  it('a double click answers once', async () => {
    const m = await mount(approval, { hold: true });
    await m.click('Approve');
    await m.click('Approve');
    await m.click('Decline');
    expect(m.sent).toHaveLength(1);
    expect(m.button('Approve').disabled).toBe(true);
    await act(async () => m.pending[0]!.resolve({ kind: 'ok' }));
    await m.unmount();
  });

  it('a conflict says another tab answered and keeps the buttons off', async () => {
    const m = await mount(approval, {
      reply: { kind: 'conflict', error: 'no open approval dialog d1' },
    });
    await m.click('Approve');
    expect(m.container.textContent).toContain(ANSWERED_ELSEWHERE);
    expect(m.button('Decline').disabled).toBe(true);
    await m.unmount();
  });

  it('another failure shows its text and leaves the dialog answerable', async () => {
    const m = await mount(approval, {
      reply: { kind: 'failed', status: 400, error: 'bad answer' },
    });
    await m.click('Approve');
    expect(m.container.textContent).toContain('bad answer');
    expect(m.button('Approve').disabled).toBe(false);
    await m.unmount();
  });

  it('a digit or y/n focuses a button and never answers; not from a text field', async () => {
    const focused: string[] = [];
    const proto = window.HTMLElement.prototype as { focus: () => void };
    const original = proto.focus;
    proto.focus = function (this: HTMLElement) {
      focused.push(this.textContent ?? '');
    };
    try {
      const m = await mount(approval);
      focused.length = 0;
      await m.key('3', m.container.querySelector('input')!);
      await m.key('n', m.container.querySelector('input')!);
      expect(focused).toEqual([]);
      await m.key('2');
      await m.key('3');
      await m.key('y');
      await m.key('n');
      // Digits ride in the button's own <kbd>.
      expect(focused).toEqual(['Decline2', 'Always (this session)3', 'Approve1', 'Decline2']);
      expect(m.sent).toEqual([]);
      await m.unmount();
    } finally {
      proto.focus = original;
    }
  });

  it('the arrows step between the buttons and a pointer move focuses one; neither answers', async () => {
    const focused: string[] = [];
    const proto = window.HTMLElement.prototype as { focus: () => void };
    const original = proto.focus;
    proto.focus = function (this: HTMLElement) {
      focused.push(this.textContent ?? '');
    };
    const move = (target: EventTarget, moved: boolean) =>
      act(async () => {
        const e = new window.Event('mousemove', { bubbles: true });
        Object.defineProperty(e, 'movementX', { value: moved ? 3 : 0 });
        Object.defineProperty(e, 'movementY', { value: 0 });
        target.dispatchEvent(e);
      });
    try {
      const m = await mount(approval);
      focused.length = 0;
      await m.key('ArrowRight', m.button('Approve'));
      await m.key('ArrowLeft', m.button('Decline'));
      await m.key('ArrowRight', m.button('Always'));
      await m.key('ArrowLeft', m.container.querySelector('input')!);
      expect(focused).toEqual(['Decline2', 'Approve1', 'Always (this session)3']);
      await m.unmount();
      // The quiet text button is one more stop: a confirm's "Don't send" is reached from its rows.
      const c = await mount({
        kind: 'confirm',
        title: 'Pasted link',
        subtitle: 'fetch it?',
        details: [],
        options: ['Send as typed', 'Fetch the link'],
        initial: 0,
      });
      focused.length = 0;
      await c.key('ArrowDown', c.button('Fetch the link'));
      expect(focused.at(-1)).toContain('Don’t send');
      expect(c.sent).toEqual([]);
      await c.unmount();
      const m2 = await mount(approval);
      focused.length = 0;
      // A dialog opening under a resting pointer reports no movement, and must not move focus.
      await move(m2.button('Always'), false);
      await move(m2.button('Decline'), true);
      expect(focused).toEqual(['Decline2']);
      expect(m2.sent).toEqual([]);
      await m2.unmount();
    } finally {
      proto.focus = original;
    }
  });

  it('the buttons run in the TUI order: Approve, Decline, Always', async () => {
    const m = await mount(approval);
    const labels = [...m.container.querySelectorAll('.dialog-actions button')].map(
      b => b.textContent,
    );
    expect(labels).toEqual(['Approve1', 'Decline2', 'Always (this session)3']);
    await m.unmount();
  });
});

describe('question', () => {
  const question: WireDialog = {
    kind: 'question',
    question: 'Which one?',
    options: [
      { label: 'A', description: 'the first' },
      { label: 'B', recommended: true },
    ],
  };

  it('an option, a typed answer and cancel', async () => {
    let m = await mount(question);
    expect(m.container.textContent).toContain('the first');
    expect(m.container.textContent).toContain('Recommended');
    await m.click('B');
    expect(m.sent).toEqual([
      { type: 'answer', id: 'd1', kind: 'question', answer: { text: 'B', index: 1 } },
    ]);
    await m.unmount();
    m = await mount(question);
    await m.type('neither', 'Something else');
    await m.click('Send answer');
    expect(m.sent).toEqual([
      { type: 'answer', id: 'd1', kind: 'question', answer: { text: 'neither' } },
    ]);
    await m.unmount();
    m = await mount(question);
    await m.click('Skip question');
    expect(m.sent).toEqual([{ type: 'answer', id: 'd1', kind: 'question', answer: null }]);
    await m.unmount();
  });

  it('a note rides the picked option, trimmed, as the TUI sends it', async () => {
    const m = await mount(question);
    await m.type('  but keep the old flag  ', 'Note for the option you pick');
    await m.click('A');
    expect(m.sent).toEqual([
      {
        type: 'answer',
        id: 'd1',
        kind: 'question',
        answer: { text: 'A', index: 0, notes: 'but keep the old flag' },
      },
    ]);
    await m.unmount();
  });
});

describe('confirm, model and session', () => {
  it('confirm picks a row or aborts, with the initial row marked', async () => {
    const d: WireDialog = {
      kind: 'confirm',
      title: 'Skill',
      subtitle: '/review — review a PR',
      details: ['matched: review'],
      options: ['Send as typed', 'Apply /review'],
      accept: 'apply',
      initial: 1,
    };
    let m = await mount(d);
    expect(m.button('Apply /review').className).toContain('dialog-button--current');
    expect(m.container.textContent).toContain('matched: review');
    await m.click('Send as typed');
    expect(m.sent).toEqual([{ type: 'answer', id: 'd1', kind: 'confirm', choice: 0 }]);
    await m.unmount();
    m = await mount(d);
    await m.click('Don’t send');
    expect(m.sent).toEqual([{ type: 'answer', id: 'd1', kind: 'confirm', choice: 'abort' }]);
    expect(m.restored).toBe(1);
    await m.unmount();
  });

  it('a question no prompt waits on is headed by its title and cancels as Cancel', async () => {
    const m = await mount(
      confirmDialog(resumeFolderConfirmSpec({ title: 'fix it', last: '/a', current: '/b' })),
    );
    expect(m.container.querySelector('.dialog-kicker')!.textContent).toBe('Resume');
    expect(m.container.textContent).not.toContain('send');
    await m.click('Cancel');
    expect(m.sent).toEqual([{ type: 'answer', id: 'd1', kind: 'confirm', choice: 'abort' }]);
    expect(m.restored).toBe(0);
    await m.unmount();
  });

  it('an on/off dialog shows one Cancel, and Esc still cancels it', async () => {
    const m = await mount(
      confirmDialog(toggleConfirmSpec({ title: 'Approvals', subtitle: 'approve edits?' })),
    );
    expect(m.container.querySelector('.dialog-kicker')!.textContent).toBe('Approvals');
    expect([...m.container.querySelectorAll('button')].map(b => b.textContent)).toEqual([
      'on1',
      'off2',
      'Cancel3',
    ]);
    await m.key('Escape');
    expect(m.sent).toEqual([{ type: 'answer', id: 'd1', kind: 'confirm', choice: 'abort' }]);
    expect(m.restored).toBe(0);
    await m.unmount();
  });

  it('y and n focus the yes and the no of a confirm, wherever they sit, and never answer', async () => {
    const focused: string[] = [];
    const proto = window.HTMLElement.prototype as { focus: () => void };
    const original = proto.focus;
    proto.focus = function (this: HTMLElement) {
      focused.push(this.textContent ?? '');
    };
    const ask = async (over: Partial<Extract<WireDialog, { kind: 'confirm' }>>) => {
      const m = await mount({
        kind: 'confirm',
        title: 'Pasted link',
        subtitle: 'fetch before the turn?',
        details: [],
        options: ['Send as typed', 'Fetch the link', 'Keep it closed'],
        initial: 0,
        ...over,
      });
      focused.length = 0;
      await m.key('y');
      await m.key('n');
      expect(m.sent).toEqual([]);
      await m.unmount();
      return [...focused];
    };
    try {
      expect(await ask({ accept: 'fetch', decline: 2 })).toEqual([
        'Fetch the link2',
        'Keep it closed3',
      ]);
      expect(await ask({ accept: 'apply' })).toEqual(['Fetch the link2', 'Send as typed1']);
      // A pick among peers has no yes.
      expect(await ask({})).toEqual([]);
    } finally {
      proto.focus = original;
    }
  });

  it('Esc cancels a confirm and the pickers, and stops the turn on an approval or a question', async () => {
    const confirm: WireDialog = {
      kind: 'confirm',
      title: 'Pasted link',
      subtitle: 'fetch it?',
      details: [],
      options: ['Send as typed', 'Fetch the link'],
      initial: 0,
    };
    let m = await mount(confirm);
    await m.key('Escape');
    expect(m.sent).toEqual([{ type: 'answer', id: 'd1', kind: 'confirm', choice: 'abort' }]);
    expect(m.restored).toBe(1);
    await m.unmount();
    m = await mount({ kind: 'model', targets: [] });
    await m.key('Escape');
    expect(m.sent).toEqual([{ type: 'answer', id: 'd1', kind: 'model', name: null }]);
    await m.unmount();
    m = await mount({ kind: 'session', heading: 'Sessions', entries: [] });
    await m.key('Escape');
    expect(m.sent).toEqual([{ type: 'answer', id: 'd1', kind: 'session', session: null }]);
    await m.unmount();
    m = await mount(approval);
    await m.key('Escape');
    expect(m.sent).toEqual([{ type: 'abort' }]);
    await m.unmount();
    m = await mount({ kind: 'question', question: 'Which?', options: [{ label: 'A' }] });
    await m.key('Escape');
    expect(m.sent).toEqual([{ type: 'abort' }]);
    await m.unmount();
  });

  it('model picks a target by name or cancels', async () => {
    const d: WireDialog = {
      kind: 'model',
      targets: [
        {
          name: 'default',
          model: 'local',
          baseURL: 'http://127.0.0.1:1/v1',
          kind: 'profile',
          active: true,
        },
        {
          name: 'big',
          model: 'big-model',
          baseURL: 'http://127.0.0.1:2/v1',
          kind: 'profile',
          active: false,
        },
      ],
    };
    let m = await mount(d);
    await m.click('big');
    expect(m.sent).toEqual([{ type: 'answer', id: 'd1', kind: 'model', name: 'big' }]);
    await m.unmount();
    m = await mount(d);
    await m.click('Cancel');
    expect(m.sent).toEqual([{ type: 'answer', id: 'd1', kind: 'model', name: null }]);
    await m.unmount();
  });

  it('session picks an entry by id or cancels', async () => {
    const d: WireDialog = {
      kind: 'session',
      heading: 'Sessions in this project',
      entries: [
        {
          id: 's1.jsonl',
          title: 'Fix the parser',
          savedAt: '2026-11-01 10:00',
          messageCount: 12,
        },
      ],
    };
    let m = await mount(d);
    expect(m.container.textContent).toContain('12 msgs');
    await m.click('Fix the parser');
    expect(m.sent).toEqual([{ type: 'answer', id: 'd1', kind: 'session', session: 's1.jsonl' }]);
    await m.unmount();
    m = await mount(d);
    await m.click('Cancel');
    expect(m.sent).toEqual([{ type: 'answer', id: 'd1', kind: 'session', session: null }]);
    await m.unmount();
  });
});

describe('images in answers (#1247)', () => {
  const shot = (type = 'image/png') => new File([new Uint8Array(2048)], 'shot.png', { type });
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const uploading = () => {
    let answer!: (r: UploadResult) => void;
    const upload = vi.fn(
      () =>
        new Promise<UploadResult>(resolve => {
          answer = resolve;
        }),
    );
    return { upload, answer: (r: UploadResult) => act(async () => answer(r)) };
  };
  const question: WireDialog = {
    kind: 'question',
    question: 'Which one?',
    options: [{ label: 'A' }],
  };

  it('a pasted image in the decline reason rides the decline as an upload id', async () => {
    const u = uploading();
    const m = await mount(approval, { upload: u.upload });
    await m.paste('Reason for declining', [shot()]);
    expect(m.field('Reason for declining').value).toBe('[Image 1] ');
    expect(m.container.textContent).toContain('Reading…');
    // Answering while it is read is held back, with the composer's line.
    await m.click('Decline, with reason');
    expect(m.sent).toEqual([]);
    expect(m.container.textContent).toContain('An image is still being read.');
    await u.answer({ kind: 'ok', upload: { id, chars: 812 } });
    expect(m.container.querySelector('.composer-image-ready')?.textContent).toContain('812 chars');
    await m.click('Decline, with reason');
    expect(m.sent).toEqual([
      {
        type: 'answer',
        id: 'd1',
        kind: 'approval',
        answer: { feedback: '[Image 1]' },
        images: [{ marker: '[Image 1]', id }],
      },
    ]);
    await m.unmount();
  });

  it('a dropped image in the note rides the picked option', async () => {
    const u = uploading();
    const m = await mount(question, { upload: u.upload });
    await m.drop('Note for the option you pick', [shot()]);
    expect(m.field('Note for the option you pick').value).toBe('[Image 1] ');
    await u.answer({ kind: 'ok', upload: { id, chars: 40 } });
    await m.click('A');
    expect(m.sent).toEqual([
      {
        type: 'answer',
        id: 'd1',
        kind: 'question',
        answer: { text: 'A', index: 0, notes: '[Image 1]' },
        images: [{ marker: '[Image 1]', id }],
      },
    ]);
    await m.unmount();
  });

  it('a pasted image in the answer itself rides the own answer', async () => {
    const u = uploading();
    const m = await mount(question, { upload: u.upload });
    await m.type('see ', 'Something else');
    await m.paste('Something else', [shot()]);
    expect(m.field('Something else').value).toBe('see [Image 1] ');
    await u.answer({ kind: 'ok', upload: { id, chars: 9 } });
    await m.click('Send answer');
    expect(m.sent).toEqual([
      {
        type: 'answer',
        id: 'd1',
        kind: 'question',
        answer: { text: 'see [Image 1]' },
        images: [{ marker: '[Image 1]', id }],
      },
    ]);
    await m.unmount();
  });

  it('each field numbers its own markers and names only its own upload', async () => {
    const u = uploading();
    const ids = ['0f8fad5b-d9cb-469f-a165-70867728950e', '0f8fad5b-d9cb-469f-a165-70867728950f'];
    const upload = vi
      .fn<(f: Blob) => Promise<UploadResult>>()
      .mockResolvedValueOnce({ kind: 'ok', upload: { id: ids[0]!, chars: 3 } })
      .mockResolvedValueOnce({ kind: 'ok', upload: { id: ids[1]!, chars: 4 } });
    const m = await mount(question, { upload });
    await m.paste('Note for the option you pick', [shot()]);
    await m.paste('Something else', [shot()]);
    await act(async () => {});
    expect(m.field('Note for the option you pick').value).toBe('[Image 1] ');
    expect(m.field('Something else').value).toBe('[Image 1] ');
    await m.click('Send answer');
    expect(m.sent).toEqual([
      {
        type: 'answer',
        id: 'd1',
        kind: 'question',
        answer: { text: '[Image 1]' },
        images: [{ marker: '[Image 1]', id: ids[1] }],
      },
    ]);
    expect(u.upload).not.toHaveBeenCalled();
    await m.unmount();
  });

  it('a refused image says why, inserts nothing, and a failed read takes its marker out', async () => {
    const upload = vi.fn<(f: Blob) => Promise<UploadResult>>(async () => ({
      kind: 'failed',
      error: 'No text found in the pasted image.',
    }));
    const m = await mount(approval, { upload });
    await m.paste('Reason for declining', [shot('image/svg+xml')]);
    expect(m.container.textContent).toContain('Only PNG, JPEG, WebP and GIF');
    expect(m.field('Reason for declining').value).toBe('');
    expect(upload).not.toHaveBeenCalled();
    await m.paste('Reason for declining', [shot()]);
    expect(m.container.textContent).toContain('No text found in the pasted image.');
    expect(m.field('Reason for declining').value).toBe('');
    expect(m.container.querySelector('.composer-image-failed')).not.toBeNull();
    await m.unmount();
  });

  it('removing a chip discards the upload and its marker, and a closed dialog hands its uploads back', async () => {
    const u = uploading();
    const m = await mount(approval, { upload: u.upload });
    await m.paste('Reason for declining', [shot()]);
    await u.answer({ kind: 'ok', upload: { id, chars: null } });
    const remove = m.container.querySelector(
      'button[aria-label="Remove [Image 1]"]',
    ) as HTMLButtonElement;
    await act(async () => {
      remove.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
    expect(m.sent).toEqual([{ type: 'discard', ids: [id] }]);
    expect(m.field('Reason for declining').value).toBe('');
    await m.unmount();

    // A dialog that closes with a ready upload still held hands it back.
    const n = await mount(approval, {
      upload: async () => ({ kind: 'ok', upload: { id, chars: 5 } }),
    });
    await n.paste('Reason for declining', [shot()]);
    await n.unmount();
    expect(n.sent).toEqual([{ type: 'discard', ids: [id] }]);
  });
});
