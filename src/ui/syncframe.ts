// Atomic terminal frames (#345).
//
// Ink paints a frame as `eraseLines(N) + output`, and when a message commits to <Static> it is
// three separate writes: erase the live region, write the static rows, redraw the live region.
// The terminal is free to paint between any two of those — or in the middle of one, since the
// pty hands a 10KB frame over in a few reads. Normally the gap is too short to see. Under memory
// pressure it isn't: this process is swapped or descheduled between writes (a 27B model on a
// 16GB machine is the usual cause), the terminal paints the erased state, and the UI flickers.
//
// Two things fix that at the writer, without touching Ink:
//
// 1. Every write inside one tick is coalesced into a single `stream.write`. Ink issues all of
//    a frame's writes synchronously in `onRender`, so the microtask boundary is the frame edge.
// 2. The coalesced write is wrapped in DEC private mode 2026 (synchronized output): the terminal
//    buffers everything between BSU and ESU and paints once. iTerm2, kitty, WezTerm, Ghostty,
//    Alacritty, foot, Windows Terminal, VS Code and tmux ≥ 3.3 honor it; a terminal that doesn't
//    ignores the two unknown sequences, which is the old behavior exactly.
//
// Writes are only queued for a real TTY; a pipe (tests, CI) gets the stream back untouched.
// `REIKA_SYNC_OUTPUT=0` is the kill switch for a terminal that misbehaves on mode 2026.

import { recordFrame } from './framedrops.js';

// Ink gives every code point its own grid cell, so `⏺︎` (U+23FA + VS15) spends two cells on a
// glyph the terminal draws in one, and a bordered row comes up a column short (#450). Components
// write a bare `⏺` — one cell, no phantom — and the selector goes back on here, after Ink has laid
// the row out, so the terminal still picks text presentation over the colored emoji disc (#494).
// The turn-complete `◼` (U+25FC) is the same case.
const BARE_EMOJI_CAPABLE_GLYPH = /[\u23FA\u25FC](?![\uFE0E\uFE0F])/g;

export function restoreTextPresentation(text: string): string {
  return text.replace(BARE_EMOJI_CAPABLE_GLYPH, '$&\uFE0E');
}

export const BEGIN_SYNC = '\x1b[?2026h';
export const END_SYNC = '\x1b[?2026l';

// When a frame last reached the terminal. The stream flush (ui/liveview.ts) paces itself off this:
// Ink throttles its one render path to 32ms, so a publish that lands inside that window is deferred
// to the trailing edge, and the flush's own timer cannot say whether something else — the Working
// spinner, the cursor blink — repainted a moment ago. Only the writer knows.
let lastFrameAt = 0;

export function lastFrameAtMs(): number {
  return lastFrameAt;
}

type FrameWatcher = (at: number) => void;
const frameWatchers = new Set<FrameWatcher>();

// Called with the moment a frame reached the terminal, then dropped: one caller, one frame. The
// stream flush's debug line uses it to say when the frame it published actually painted — the
// publish only schedules React's render, and Ink writes (or defers) afterwards.
export function onNextFrame(watcher: FrameWatcher): () => void {
  frameWatchers.add(watcher);
  return () => frameWatchers.delete(watcher);
}

// Per-test reset: the clock is process-wide, and a stamp left by one test would pace the next.
export function resetLastFrameAt(): void {
  lastFrameAt = 0;
  frameWatchers.clear();
}

// Records that a frame is out and tells whoever is waiting on the next one.
function stampFrame(): void {
  lastFrameAt = Date.now();
  for (const watcher of [...frameWatchers]) {
    frameWatchers.delete(watcher);
    watcher(lastFrameAt);
  }
}

type Chunk = string | Uint8Array;

export type FrameWriter = {
  write: (chunk: Chunk) => boolean;
  // Drain the pending frame now. Idempotent; a no-op when nothing is queued.
  flush: () => void;
  // Flush, then pass every later write straight through. For the process `exit` event, where
  // no further tick will come to run a queued flush — anything written after this point (the
  // focus-report reset, Ink's final frame) must reach the terminal synchronously.
  close: () => void;
};

export function createFrameWriter(
  target: { write: (chunk: Chunk) => boolean },
  onFrame?: (frame: string) => void,
): FrameWriter {
  let pending: string[] = [];
  let scheduled = false;
  let closed = false;

  const flush = (): void => {
    scheduled = false;
    if (pending.length === 0) return;
    const frame = pending.join('');
    pending = [];
    onFrame?.(frame);
    target.write(BEGIN_SYNC + restoreTextPresentation(frame) + END_SYNC);
    // Stamped after the write: Ink renders and writes inside one call, so this is the moment the
    // frame is out, which is what the flush paces itself against.
    stampFrame();
  };

  return {
    write(chunk) {
      if (closed) return target.write(presentable(chunk));
      pending.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(flush);
      }
      return true;
    },
    flush,
    close() {
      flush();
      closed = true;
    },
  };
}

function presentable(chunk: Chunk): Chunk {
  return typeof chunk === 'string' ? restoreTextPresentation(chunk) : chunk;
}

export function syncedOutputEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.REIKA_SYNC_OUTPUT !== '0';
}

// The stream Ink renders to. Everything but `write` — `columns`, `rows`, `isTTY`, the resize
// listeners — is the real stream's, so the components that size themselves off it see the same
// values whichever handle they hold. That is what this wrapper is, here and below.
function proxiedWrite(
  target: NodeJS.WriteStream,
  write: (chunk: Chunk) => boolean,
): NodeJS.WriteStream {
  return new Proxy(target, {
    get(stream, prop) {
      if (prop === 'write') return write;
      const value = Reflect.get(stream, prop);
      return typeof value === 'function' ? value.bind(stream) : value;
    },
  });
}

export function createSyncedStdout(
  target: NodeJS.WriteStream,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.WriteStream {
  if (!target.isTTY) {
    // A pipe is not a frame and gets no batching, but the stream flush still paces itself off a
    // stamp and logs its debug line off the next one, so without this a run with its output piped
    // would write no `stream-frame` line at all and hold one watcher per frame that never fires.
    return proxiedWrite(target, chunk => {
      const ok = target.write(chunk);
      stampFrame();
      return ok;
    });
  }
  // The kill switch drops the frame batching, not the presentation fix: without it the dialog
  // marker would be a bare `⏺` some terminals draw as an emoji.
  let write: (chunk: Chunk) => boolean;
  // Measured per frame only: unbatched, Ink's erase and its reprint arrive as separate writes, and
  // the erase alone would read as a drop.
  const onFrame = env.REIKA_DEBUG ? recordFrame : undefined;
  if (syncedOutputEnabled(env)) {
    const writer = createFrameWriter(target, onFrame);
    process.once('exit', writer.close);
    write = writer.write;
  } else {
    write = chunk => {
      const ok = target.write(presentable(chunk));
      stampFrame();
      return ok;
    };
  }
  return proxiedWrite(target, write);
}
