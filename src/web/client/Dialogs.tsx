import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import type { ClientMessage, WireDialog } from '../protocol.js';
import { approvalHeading, diffStat } from './dialogtext.js';
import { sessionMeta } from './sessionlist.js';
import { shortenMiddle } from './statuschips.js';

const WHERE_MAX_CHARS = 48;
import { DiffView } from './DiffView.js';
import { highlightShellLineNodes, toReact } from './highlight.js';
import { digitPick, isComposingKey } from './keys.js';
import type { Send, Upload } from './Composer.js';
import { useDialogField } from './dialogfield.js';
import type { OpenDialog } from './store.js';
import './dialogs.css';
import { tip } from './Tooltip.js';

// The first open dialog, inline above the input box: one neutral card for every kind, a small
// label saying what is asked, the subject, and real buttons carrying their digit (which focuses
// the button; Enter answers). Each kind sends
// exactly the `answer` message protocol.ts parseClientMessage accepts.

type Answer = Extract<ClientMessage, { type: 'answer' }>;
type Of<K extends WireDialog['kind']> = Extract<WireDialog, { kind: K }>;

export const ANSWERED_ELSEWHERE = 'Answered in another tab.';

// One answer in flight at a time. A conflict leaves the buttons off: the dialog is gone on the
// server, and it leaves the page with its `resolved` event.
function useAnswer(send: Send) {
  const [state, setState] = useState<{ busy: boolean; error: string | null; done: boolean }>({
    busy: false,
    error: null,
    done: false,
  });
  const inFlight = useRef(false);
  const answer = async (message: Answer): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setState({ busy: true, error: null, done: false });
    const result = await send(message);
    inFlight.current = false;
    if (result.kind === 'ok') setState({ busy: false, error: null, done: true });
    else if (result.kind === 'conflict')
      setState({ busy: false, error: ANSWERED_ELSEWHERE, done: true });
    else if (result.kind === 'signed-out') {
      setState({ busy: false, error: 'This tab is no longer signed in.', done: false });
    } else setState({ busy: false, error: result.error, done: false });
  };
  return { ...state, disabled: state.busy || state.done, answer };
}

function isTextField(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName);
}

// The numbered choices and the dialog's quiet text buttons ("Don't send", "Skip"), in page order:
// what the arrows step through and the pointer focuses. Only the numbered ones take a digit.
const CHOICES = '.dialog [data-dialog-n], .dialog .dialog-quiet';

function dialogChoices(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>(CHOICES)].filter(b => !b.disabled);
}

// The arrow that steps from the focused choice, or null when focus is not on one.
function arrowStep(key: string, choices: HTMLButtonElement[], from: EventTarget | null) {
  const step =
    key === 'ArrowLeft' || key === 'ArrowUp'
      ? -1
      : key === 'ArrowRight' || key === 'ArrowDown'
        ? 1
        : 0;
  const at = choices.indexOf(from as HTMLButtonElement);
  if (step === 0 || at < 0) return null;
  return choices[Math.min(choices.length - 1, Math.max(0, at + step))]!;
}

// Digits (and a dialog's own letters) move focus to that numbered button, from anywhere but a
// text field; Enter or Space then answers. As in the TUI, a key that picks a row never answers:
// one stray `2` on an approval would otherwise turn auto-approve on for the session. The arrows
// step between the choices, and the pointer focuses the one it moves onto, so one accent marks
// what Enter would answer.
function useFocusKeys(count: number, disabled: boolean, letters: Record<string, number> = {}) {
  const latest = useRef(letters);
  latest.current = letters;
  useEffect(() => {
    if (disabled) return;
    // A real move only: a dialog opening under a resting pointer must not move focus off the first
    // choice onto, say, "Always (this session)". Nor is a field being typed in robbed of focus.
    const onMove = (e: globalThis.MouseEvent) => {
      if (e.movementX === 0 && e.movementY === 0) return;
      if (isTextField(document.activeElement)) return;
      const target = (e.target as Element | null)?.closest?.<HTMLButtonElement>(CHOICES);
      if (!target || target.disabled) return;
      if (document.activeElement !== target) target.focus({ preventScroll: true });
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const next = arrowStep(e.key, dialogChoices(), e.target);
      if (next) {
        e.preventDefault();
        next.focus();
        return;
      }
      const inField = isTextField(e.target);
      const index =
        digitPick(e.key, inField, count) ?? (inField ? null : latest.current[e.key.toLowerCase()]);
      if (index === null || index === undefined) return;
      const target = document.querySelector<HTMLButtonElement>(
        `.dialog [data-dialog-n="${index + 1}"]`,
      );
      if (!target) return;
      e.preventDefault();
      target.focus();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousemove', onMove);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousemove', onMove);
    };
  }, [count, disabled]);
}

// Esc cancels the dialogs where cancelling sends nothing, as in the terminal: a confirm (the line
// goes back to the box) and the two pickers. On an approval or a question it stops the turn, as
// Esc does in the input box and ctrl-c in the TUI: the server declines or drops the dialog first.
// (The TUI binds no Esc there because a split arrow sequence arrives as one; a browser's keys
// never split.) Captured, so the box's own Esc does not see it too.
function useEscape(cancel: () => void, disabled: boolean): void {
  const latest = useRef(cancel);
  latest.current = cancel;
  const held = useContext(Held);
  useEffect(() => {
    if (disabled || held) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.ctrlKey || e.metaKey || e.altKey) return;
      // An image at full size over the dialog shuts itself on Esc; the dialog stays.
      if (document.querySelector('.image-preview')) return;
      e.preventDefault();
      e.stopPropagation();
      latest.current();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [disabled, held]);
}

// The dialog opened while the input box was being typed in: it takes no key and no focus until the
// typing pauses (usetypinghold.ts).
const Held = createContext(false);

function useFirstFocus(ref: RefObject<HTMLButtonElement>, autoFocus: boolean | undefined): void {
  const held = useContext(Held);
  useEffect(() => {
    if (!autoFocus || held) return;
    // Clicked into while held, the dialog already has the focus where the user put it.
    if (ref.current?.closest('.dialog')?.contains(document.activeElement)) return;
    ref.current?.focus();
  }, [ref, autoFocus, held]);
}

function Frame({
  kicker,
  title,
  children,
  error,
}: {
  kicker: string;
  title: ReactNode;
  children: ReactNode;
  error: string | null;
}) {
  return (
    <section className="dialog" aria-label={kicker}>
      <div className="dialog-kicker">{kicker}</div>
      <div className="dialog-title">{title}</div>
      {children}
      {error ? (
        <div className="dialog-error" role="alert">
          {error}
        </div>
      ) : null}
    </section>
  );
}

function Action({
  n,
  label,
  onPick,
  disabled,
  primary,
  current,
  autoFocus,
  title,
}: {
  n: number;
  label: string;
  onPick: () => void;
  disabled: boolean;
  primary?: boolean;
  current?: boolean;
  autoFocus?: boolean;
  title?: string;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useFirstFocus(ref, autoFocus);
  const kind = primary ? ' dialog-button--primary' : current ? ' dialog-button--current' : '';
  return (
    <button
      ref={ref}
      type="button"
      className={`dialog-button${kind}`}
      data-dialog-n={n}
      disabled={disabled}
      {...tip(title)}
      onClick={onPick}
    >
      {label}
      <kbd className="dialog-key" aria-hidden="true">
        {n}
      </kbd>
    </button>
  );
}

// A choice with something to read under it: a question's option, a model, a saved session.
function Row({
  n,
  label,
  detail,
  tag,
  onPick,
  disabled,
  current,
  autoFocus,
}: {
  n: number;
  label: string;
  detail?: string | null;
  tag?: string | null;
  onPick: () => void;
  disabled: boolean;
  current?: boolean;
  autoFocus?: boolean;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useFirstFocus(ref, autoFocus);
  return (
    <li>
      <button
        ref={ref}
        type="button"
        className={`dialog-row${current ? ' dialog-row--current' : ''}`}
        data-dialog-n={n}
        disabled={disabled}
        onClick={onPick}
      >
        <span className="dialog-row-n" aria-hidden="true">
          {n}
        </span>
        <span className="dialog-row-body">
          <span className="dialog-row-label">
            {label}
            {tag ? <span className="dialog-row-tag">{tag}</span> : null}
          </span>
          {detail ? <span className="dialog-row-detail">{detail}</span> : null}
        </span>
        {current ? (
          <svg className="dialog-row-check" viewBox="0 0 12 12" aria-label="current">
            <path d="m2.5 6.5 2.5 2.5 4.5-5" />
          </svg>
        ) : null}
      </button>
    </li>
  );
}

function Quiet({
  onClick,
  disabled,
  label,
}: {
  onClick: () => void;
  disabled: boolean;
  label: string;
}) {
  return (
    <button type="button" className="dialog-quiet" disabled={disabled} onClick={onClick}>
      {label}
    </button>
  );
}

function CommandPreview({ command }: { command: string }) {
  const rows = useMemo(() => highlightShellLineNodes(command.split('\n')), [command]);
  return (
    <pre className="dialog-preview">
      {rows.map((row, i) => (
        <Fragment key={i}>
          {i > 0 && '\n'}
          {toReact(row, `${i}.`)}
        </Fragment>
      ))}
    </pre>
  );
}

// The TUI draws a bash command as a command, a fetch as a URL, and anything else as the diff it is.
function Preview({ d }: { d: Of<'approval'> }) {
  if (d.tool === 'fetch_url') return <pre className="dialog-preview">{d.preview}</pre>;
  if (d.tool === 'bash') return <CommandPreview command={d.preview} />;
  return (
    <div className="dialog-preview-diff">
      <DiffView diff={d.preview} path={d.subject} startLine={d.startLine} />
    </div>
  );
}

function ApprovalDialog({
  id,
  d,
  send,
  upload,
}: {
  id: string;
  d: Of<'approval'>;
  send: Send;
  upload?: Upload;
}) {
  const a = useAnswer(send);
  const reason = useDialogField(send, upload);
  const heading = approvalHeading(d.tool, d.subject);
  const stat = d.tool === 'bash' || d.tool === 'fetch_url' ? null : diffStat(d.preview);
  const said = reason.text.trim();
  // The TUI's order: Approve, Decline, Always. Its fourth row (decline and say why) is the reason
  // field under the buttons, which turns No into a decline with feedback.
  const answers: [string, () => Answer][] = [
    ['Approve', () => ({ type: 'answer', id, kind: 'approval', answer: true })],
    [
      said ? 'Decline, with reason' : 'Decline',
      () => {
        // An image in the reason rides the typed text, as in the TUI's box (#1241, #1247).
        const images = said ? reason.images() : [];
        return {
          type: 'answer',
          id,
          kind: 'approval',
          answer: said ? { feedback: said } : false,
          ...(images.length > 0 ? { images } : {}),
        };
      },
    ],
    // Approves this one and turns the session's auto-approve on; a warning still prompts after it.
    [
      'Always (this session)',
      () => ({ type: 'answer', id, kind: 'approval', answer: true, always: true }),
    ],
  ];
  const pick = (i: number) => {
    if (i === 1 && said && reason.reading()) {
      reason.setError('An image is still being read.');
      return;
    }
    void a.answer(answers[i]![1]());
  };
  // y and n focus Approve and Decline; unlike the TUI's y/n, they do not answer, as the digits do not.
  useFocusKeys(answers.length, a.disabled, { y: 0, n: 1 });
  useEscape(() => void send({ type: 'abort' }), a.disabled);
  return (
    <Frame
      kicker="Approval needed"
      error={a.error}
      title={
        <>
          <span className="dialog-verb">{heading.verb}</span>
          {heading.target ? <span className="dialog-target">{heading.target}</span> : null}
          {heading.where ? (
            <span
              className="dialog-where"
              {...(shortenMiddle(heading.where, WHERE_MAX_CHARS) === heading.where
                ? {}
                : tip(heading.where))}
            >
              in {shortenMiddle(heading.where, WHERE_MAX_CHARS)}
            </span>
          ) : null}
          {stat ? (
            <span className="dialog-stat">
              <span className="dialog-stat-added">+{stat.added}</span>{' '}
              <span className="dialog-stat-removed">−{stat.removed}</span>
            </span>
          ) : null}
        </>
      }
    >
      <Preview d={d} />
      {(d.warnings ?? []).length > 0 ? (
        <ul className="dialog-warnings" aria-label="Warnings">
          {d.warnings!.map((w, i) => (
            <li key={i} className="dialog-warning">
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 2.5 14 13H2L8 2.5Z" />
                <path d="M8 6.5v3M8 11.2v.1" />
              </svg>
              {w}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="dialog-actions">
        {answers.map(([label], i) => (
          <Action
            key={i}
            n={i + 1}
            label={label}
            primary={i === 0}
            disabled={a.disabled}
            autoFocus={i === 0}
            title={
              i === 2
                ? 'Approve this and every ordinary action for the rest of the session. A warning still asks.'
                : undefined
            }
            onPick={() => pick(i)}
          />
        ))}
      </div>
      <div className="dialog-field">
        <input
          ref={reason.input}
          className="dialog-input"
          type="text"
          aria-label="Reason for declining"
          placeholder="Tell the model why (optional, sent with Decline)"
          value={reason.text}
          disabled={a.disabled}
          onChange={reason.onChange}
          onPaste={reason.onPaste}
          onDragOver={reason.onDragOver}
          onDrop={reason.onDrop}
          onKeyDown={e => {
            if (e.key === 'Enter' && !isComposingKey(e.nativeEvent) && reason.text.trim()) pick(1);
          }}
        />
        {reason.chips}
      </div>
    </Frame>
  );
}

function QuestionDialog({
  id,
  d,
  send,
  upload,
}: {
  id: string;
  d: Of<'question'>;
  send: Send;
  upload?: Upload;
}) {
  const a = useAnswer(send);
  const note = useDialogField(send, upload);
  const free = useDialogField(send, upload);
  // A note rides the picked option, as the TUI's Tab on an option adds one: the model gets both.
  const pick = (index: number) => {
    const said = note.text.trim();
    if (said && note.reading()) {
      note.setError('An image is still being read.');
      return;
    }
    const images = said ? note.images() : [];
    void a.answer({
      type: 'answer',
      id,
      kind: 'question',
      answer: {
        text: d.options[index]!.label,
        index,
        ...(said ? { notes: said } : {}),
      },
      ...(images.length > 0 ? { images } : {}),
    });
  };
  const sendFree = () => {
    const said = free.text.trim();
    if (!said) return;
    if (free.reading()) {
      free.setError('An image is still being read.');
      return;
    }
    const images = free.images();
    void a.answer({
      type: 'answer',
      id,
      kind: 'question',
      answer: { text: said },
      ...(images.length > 0 ? { images } : {}),
    });
  };
  useFocusKeys(d.options.length, a.disabled);
  useEscape(() => void send({ type: 'abort' }), a.disabled);
  return (
    <Frame kicker="The model asks" error={a.error} title={<span>{d.question}</span>}>
      <ol className="dialog-rows">
        {d.options.map((o, i) => (
          <Row
            key={i}
            n={i + 1}
            label={o.label}
            detail={o.description}
            tag={o.recommended ? 'Recommended' : null}
            disabled={a.disabled}
            autoFocus={i === 0}
            onPick={() => pick(i)}
          />
        ))}
      </ol>
      <div className="dialog-field">
        <input
          ref={note.input}
          className="dialog-input"
          type="text"
          aria-label="Note for the option you pick"
          placeholder="Add a note to the option you pick (optional)"
          value={note.text}
          disabled={a.disabled}
          onChange={note.onChange}
          onPaste={note.onPaste}
          onDragOver={note.onDragOver}
          onDrop={note.onDrop}
        />
        {note.chips}
      </div>
      <div className="dialog-free">
        <div className="dialog-field">
          <input
            ref={free.input}
            className="dialog-input"
            type="text"
            aria-label="Something else"
            placeholder="Something else…"
            value={free.text}
            disabled={a.disabled}
            onChange={free.onChange}
            onPaste={free.onPaste}
            onDragOver={free.onDragOver}
            onDrop={free.onDrop}
            onKeyDown={e => {
              if (e.key === 'Enter' && !isComposingKey(e.nativeEvent)) sendFree();
            }}
          />
          {free.chips}
        </div>
        <button
          type="button"
          className="dialog-button"
          disabled={a.disabled || !free.text.trim()}
          onClick={sendFree}
        >
          Send answer
        </button>
      </div>
      {/* Not on Escape, as in the TUI: skipping tells the model to go on without you. */}
      <div className="dialog-footer">
        <Quiet
          label="Skip question"
          disabled={a.disabled}
          onClick={() => void a.answer({ type: 'answer', id, kind: 'question', answer: null })}
        />
      </div>
    </Frame>
  );
}

function ConfirmDialog({
  id,
  d,
  send,
  onDontSend,
}: {
  id: string;
  d: Of<'confirm'>;
  send: Send;
  onDontSend: () => void;
}) {
  const a = useAnswer(send);
  const pick = (choice: number) => void a.answer({ type: 'answer', id, kind: 'confirm', choice });
  // As in the TUI, only for a yes/no ask: a pick among peers has no "yes".
  useFocusKeys(d.options.length, a.disabled, d.accept ? { y: 1, n: d.decline ?? 0 } : {});
  const dontSend = () => {
    // Before the answer: the line's preparation ends with it, and the box decides whether the
    // line was its own while that is still known.
    if (!d.sendsNothing) onDontSend();
    void a.answer({ type: 'answer', id, kind: 'confirm', choice: 'abort' });
  };
  useEscape(dontSend, a.disabled);
  return (
    <Frame
      kicker={d.sendsNothing ? d.title : 'Before sending'}
      error={a.error}
      title={
        d.sendsNothing ? (
          <span>{d.subtitle}</span>
        ) : (
          <>
            <span className="dialog-verb">{d.title}</span>
            <span className="dialog-subtitle">{d.subtitle}</span>
          </>
        )
      }
    >
      {d.details.length > 0 ? (
        <ul className="dialog-details">
          {d.details.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      ) : null}
      <div className="dialog-actions">
        {d.options.map((label, i) => (
          <Action
            key={i}
            n={i + 1}
            label={label}
            current={i === d.initial}
            disabled={a.disabled}
            autoFocus={i === d.initial}
            onPick={() => pick(i)}
          />
        ))}
        {/* The on/off dialogs number their own Cancel row; a second one beside it says nothing. */}
        {d.options.includes('Cancel') ? null : (
          <Quiet
            label={d.sendsNothing ? 'Cancel' : 'Don’t send'}
            disabled={a.disabled}
            onClick={dontSend}
          />
        )}
      </div>
    </Frame>
  );
}

function ModelDialog({ id, d, send }: { id: string; d: Of<'model'>; send: Send }) {
  const a = useAnswer(send);
  useEscape(() => void a.answer({ type: 'answer', id, kind: 'model', name: null }), a.disabled);
  const pick = (i: number) =>
    void a.answer({ type: 'answer', id, kind: 'model', name: d.targets[i]!.name });
  useFocusKeys(d.targets.length, a.disabled);
  const active = Math.max(
    0,
    d.targets.findIndex(t => t.active),
  );
  return (
    <Frame kicker="Switch model" error={a.error} title={<span>Pick a model for this session</span>}>
      <ol className="dialog-rows">
        {d.targets.map((t, i) => (
          <Row
            key={t.name}
            n={i + 1}
            label={t.name}
            detail={t.group ?? (t.name === t.model.toLowerCase() ? null : t.model)}
            tag={t.adhoc ? 'not in config' : null}
            current={t.active}
            disabled={a.disabled}
            autoFocus={i === active}
            onPick={() => pick(i)}
          />
        ))}
      </ol>
      <div className="dialog-footer">
        <Quiet
          label="Cancel"
          disabled={a.disabled}
          onClick={() => void a.answer({ type: 'answer', id, kind: 'model', name: null })}
        />
      </div>
    </Frame>
  );
}

function SessionDialog({
  id,
  d,
  send,
  currentCwd,
}: {
  id: string;
  d: Of<'session'>;
  send: Send;
  currentCwd?: string | null;
}) {
  const a = useAnswer(send);
  useEscape(
    () => void a.answer({ type: 'answer', id, kind: 'session', session: null }),
    a.disabled,
  );
  const pick = (i: number) =>
    void a.answer({ type: 'answer', id, kind: 'session', session: d.entries[i]!.id });
  useFocusKeys(d.entries.length, a.disabled);
  const now = Date.now();
  return (
    <Frame kicker="Resume" error={a.error} title={<span>{d.heading}</span>}>
      {d.entries.length === 0 ? <div className="dialog-empty">No saved sessions.</div> : null}
      <ol className="dialog-rows dialog-rows--scroll">
        {d.entries.map((e, i) => (
          <Row
            key={e.id}
            n={i + 1}
            label={e.title ?? 'untitled'}
            detail={sessionMeta(e, now, currentCwd)}
            tag={[e.chat && 'chat', e.basic && 'basic'].filter(Boolean).join(' · ') || null}
            disabled={a.disabled}
            autoFocus={i === 0}
            onPick={() => pick(i)}
          />
        ))}
      </ol>
      <div className="dialog-footer">
        <Quiet
          label="Cancel"
          disabled={a.disabled}
          onClick={() => void a.answer({ type: 'answer', id, kind: 'session', session: null })}
        />
      </div>
    </Frame>
  );
}

type DialogsProps = {
  dialogs: OpenDialog[];
  send: Send;
  // Images pasted into an answer or a decline reason go up the composer's way (#1247).
  upload?: Upload;
  // The folder the session is in: a session row from another one says which (#1426).
  currentCwd?: string | null;
  // A confirm's "Don't send": the input box takes its line back if it was this tab's.
  onDontSend?: () => void;
};

export function Dialogs(props: DialogsProps & { held?: boolean }) {
  return (
    <Held.Provider value={props.held ?? false}>
      <OpenDialogView {...props} />
    </Held.Provider>
  );
}

function OpenDialogView({
  dialogs,
  send,
  upload,
  currentCwd,
  onDontSend = () => {},
}: DialogsProps) {
  const first = dialogs[0];
  if (!first) return null;
  const { id, dialog: d } = first;
  // Keyed by id, so a new dialog starts with fresh answer state.
  switch (d.kind) {
    case 'approval':
      return <ApprovalDialog key={id} id={id} d={d} send={send} upload={upload} />;
    case 'question':
      return <QuestionDialog key={id} id={id} d={d} send={send} upload={upload} />;
    case 'confirm':
      return <ConfirmDialog key={id} id={id} d={d} send={send} onDontSend={onDontSend} />;
    case 'model':
      return <ModelDialog key={id} id={id} d={d} send={send} />;
    case 'session':
      return <SessionDialog key={id} id={id} d={d} send={send} currentCwd={currentCwd} />;
  }
}
