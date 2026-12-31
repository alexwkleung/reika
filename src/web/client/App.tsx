import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import { PROTOCOL_VERSION } from '../protocol.js';
import { runningCommand } from './livecommand.js';
import { Bloom } from './Bloom.js';
import { Composer, type Send, type Upload } from './Composer.js';
import { connectionNotice, type Connection } from './connection.js';
import { Dialogs } from './Dialogs.js';
import { pageTitle } from './dialogtext.js';
import { useTypingHold } from './usetypinghold.js';
import { isScrollUpWheel, nextFollow, type FollowEvent } from './follow.js';
import { frameBatched, type FrameScheduler } from './framebatch.js';
import { History } from './History.js';
import type { Holder } from './holder.js';
import { backgroundChipCount } from '../../display/format.js';
import { BusyLine, busyLabel, LiveTurn } from './LiveTurn.js';
import { StatusLine } from './StatusLine.js';
import type { ClientState } from './store.js';
import { Transcript } from './Transcript.js';
import { TooltipLayer } from './Tooltip.js';

// The page: the history drawer, the connection banner, the transcript, the running turn under its last row, and the
// controls pinned under it: the first open dialog, the input box and the status line.

function useFramed<T>(holder: Holder<T>, schedule: FrameScheduler): T {
  const subscribe = useCallback(
    (listener: () => void) => holder.subscribe(frameBatched(listener, schedule)),
    [holder, schedule],
  );
  return useSyncExternalStore(subscribe, holder.get, holder.get);
}

// Follows the bottom while the reader is there (follow.ts decides). The transcript scrolls inside
// its own element, so that is what is measured and moved.
function useFollowBottom(
  content: unknown,
  replaced: number,
  scroller: RefObject<HTMLElement | null>,
): { following: boolean; jump: () => void } {
  const [following, setFollowing] = useState(true);
  const followingRef = useRef(true);
  // Where the last scroll left the view, ours included: a scroll event compares against it to
  // tell the reader's move up from a row arriving.
  const lastTop = useRef(0);
  const toBottom = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  }, [scroller]);
  const apply = useCallback(
    (event: FollowEvent) => {
      const next = nextFollow(followingRef.current, event);
      followingRef.current = next;
      setFollowing(next);
      if (next) toBottom();
    },
    [toBottom],
  );
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    lastTop.current = el.scrollTop;
    const settle = (next: boolean) => {
      if (next !== followingRef.current) {
        followingRef.current = next;
        setFollowing(next);
      }
    };
    const onScroll = () => {
      settle(
        nextFollow(followingRef.current, {
          type: 'user-scroll',
          metrics: {
            scrollTop: el.scrollTop,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
          },
          previousTop: lastTop.current,
        }),
      );
      lastTop.current = el.scrollTop;
    };
    // A wheel turned up lets go before its scroll lands: a row arriving in between would otherwise
    // be followed, putting the view back at the bottom under the reader's wheel.
    const onWheel = (e: WheelEvent) => {
      if (!isScrollUpWheel(e, el.scrollTop)) return;
      settle(nextFollow(followingRef.current, { type: 'scroll-up-intent' }));
    };
    // A narrower window rewraps the rows, and taller controls shorten the transcript. The column is
    // watched too: some rows grow it with no new state behind them (the pending `↳ Running…` row
    // after its delay, a Thinking block opening), which the content effect below never sees.
    // Content that shrinks to fit the view leaves nothing below it, so the reader is at the bottom
    // again whatever they scrolled before.
    //
    // The height is published for CSS: the Thinking window caps to the transcript viewport less its
    // header and a few rows of air above (transcript.css), so a long thought fills the view but its
    // title stays on screen and the block never runs to the top edge. The main column's bottom
    // padding sits under the last row, so it comes out of the room; the plan checklist sits under
    // the live thought only, so its height is published on its own.
    const syncRoom = () => {
      const main = el.firstElementChild as HTMLElement | null;
      const cs = main && typeof getComputedStyle === 'function' ? getComputedStyle(main) : null;
      const pad = cs ? parseFloat(cs.paddingBottom) || 0 : 0;
      el.style.setProperty('--reika-transcript-h', `${Math.max(0, el.clientHeight - pad)}px`);
      const plan = el.querySelector<HTMLElement>('.live > .plan');
      const gap = plan ? parseFloat(getComputedStyle(plan).marginTop) || 0 : 0;
      el.style.setProperty('--reika-live-plan-h', `${plan ? plan.offsetHeight + gap : 0}px`);
    };
    syncRoom();
    const onResize = () => {
      syncRoom();
      if (followingRef.current) toBottom();
      else if (el.scrollHeight <= el.clientHeight + 1) settle(true);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: true });
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
    observer?.observe(el);
    for (const child of el.children) observer?.observe(child);
    window.addEventListener('resize', onResize);
    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', onWheel);
      observer?.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, [scroller, toBottom]);
  useEffect(() => {
    if (followingRef.current) apply({ type: 'content-grew' });
  }, [content, apply]);
  // Another conversation opened: start at its end, as the terminal does, wherever the reader had
  // scrolled the last one. Following again also holds the end while its rows are still drawing.
  // Before paint, so its first frame is not drawn at the old conversation's scroll position.
  useLayoutEffect(() => {
    if (replaced > 0) apply({ type: 'jump' });
  }, [replaced, apply]);
  return { following, jump: () => apply({ type: 'jump' }) };
}

export function App({
  state,
  connection,
  schedule,
  send,
  upload,
}: {
  state: Holder<ClientState>;
  connection: Holder<Connection>;
  schedule: FrameScheduler;
  send: Send;
  upload?: Upload;
}) {
  const s = useFramed(state, schedule);
  const c = useFramed(connection, schedule);
  // The transcript is the page's one heavy render: a resume or a reconnect redraws every row of the
  // conversation at once. Deferring it puts that render in React's background lane, where it is
  // time-sliced and dropped for anything the reader does — a keypress, a dialog, the live region —
  // and the follow effect below reads the same deferred state, so the view moves for rows that are
  // on the page and not for ones still waiting their turn.
  const drawn = useDeferredValue(s);
  const notice = connectionNotice(c);
  const version =
    s.versionMismatch !== null
      ? `The server speaks protocol ${s.versionMismatch} and this page ${PROTOCOL_VERSION}: reload, or update reika.`
      : null;
  const busy = s.session?.status === 'busy';
  const mode = s.session?.mode;
  const scroller = useRef<HTMLElement>(null);
  const { following, jump } = useFollowBottom(drawn, drawn.replaced, scroller);
  const title = pageTitle(s.dialogs);
  useEffect(() => {
    document.title = title;
  }, [title]);
  const restoreLine = useRef<() => void>(() => {});
  const hold = useTypingHold(s.dialogs[0]?.id ?? null);
  const [blooming, setBlooming] = useState(false);
  const endBloom = useCallback(() => setBlooming(false), []);
  const quiet = s.session?.status === 'idle' && !s.session.preparing && s.dialogs.length === 0;
  // A turn or a dialog ends it, or it would start over when that closed.
  useEffect(() => {
    if (!quiet) setBlooming(false);
  }, [quiet]);
  return (
    <div className="app">
      <TooltipLayer />
      <History
        session={s.session}
        waiting={s.dialogs.length > 0}
        locked={s.versionMismatch !== null}
        send={send}
      />
      {notice || version ? (
        <div className="app-banner" role="status">
          <div className="app-column">
            <span className="app-banner-marker" aria-hidden="true">
              ⟳
            </span>
            {[notice, version].filter(Boolean).join(' ')}
          </div>
        </div>
      ) : null}
      <main
        ref={scroller}
        className={`app-scroll${following ? ' app-scroll--following' : ''}`}
        aria-label="Transcript"
      >
        <div className="app-column app-main">
          <Transcript
            messages={drawn.messages}
            idle={drawn.session?.status !== 'busy'}
            offScreen={drawn.session?.offScreen}
          />
          {s.live ? (
            <LiveTurn
              live={s.live}
              busy={busy}
              planShown={mode === 'agent' || mode === 'vibe'}
              clockOffset={s.clockOffset}
              command={s.live.pending?.name === 'bash' ? runningCommand(s.messages) : null}
            />
          ) : null}
        </div>
      </main>
      <div className="app-controls">
        <div className="app-column">
          {blooming && quiet ? <Bloom onDone={endBloom} /> : null}
          {/* In the controls, so it sits centred over the input box rather than at the window edge. */}
          {following ? null : (
            <button type="button" className="app-jump" onClick={jump}>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 3v10M3.5 8.5 8 13l4.5-4.5" />
              </svg>
              Jump to latest
            </button>
          )}
          {/* Pinned above the input as the TUI's is, so it never scrolls under it; hidden while a
              dialog is up, as the TUI hides it behind an approval or a question. */}
          {busy && s.live && s.dialogs.length === 0 ? (
            <BusyLine
              {...busyLabel(s.live)}
              words={s.session?.workingWords ?? false}
              since={s.session?.busySince ?? null}
              clockOffset={s.clockOffset}
            />
          ) : null}
          <Dialogs
            dialogs={s.dialogs}
            send={send}
            upload={upload}
            currentCwd={s.session?.cwd ?? null}
            onDontSend={() => restoreLine.current()}
            held={hold.held}
          />
          <Composer
            send={send}
            upload={upload}
            session={s.session}
            catalog={s.catalog}
            history={s.history}
            waiting={s.dialogs.length > 0 && !hold.held}
            locked={s.versionMismatch !== null}
            restoreLine={restoreLine}
            onKey={hold.onKey}
            onBloom={() => setBlooming(true)}
          />
          <StatusLine
            session={s.session}
            stream={c.stream}
            backgroundRunning={
              s.live ? backgroundChipCount(s.live.backgroundRunning, s.live.backgroundWait) : 0
            }
          />
        </div>
      </div>
    </div>
  );
}
