import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { MAX_SUBMIT_IMAGES, type SubmittedImage } from '../protocol.js';
import type { Send, Upload } from './Composer.js';
import {
  imageRefusal,
  imagesFor,
  nextImageMarker,
  stillReading,
  withoutMarker,
  type ImageChip,
} from './composerimages.js';
import { IMAGES_UNSUPPORTED } from './keys.js';

// Images attached to one text field (#979, #1247): each pasted or dropped image is an `[Image N]`
// marker in the text and a chip under it. The bytes go up as soon as the image arrives, so the
// chip can say what came out before Enter; the line names the uploads its markers stand for. The
// composer's box and the dialog fields keep their own text and share this.

// What the image rules need from a text field: what it holds, where the caret is, and the two ways
// a marker is written into it.
export type ImageFieldText = {
  value: string;
  start: number;
  end: number;
  // The whole value, the caret put at `caret` once it renders.
  replace(next: string, caret?: number): void;
  // An edit that lands later (an upload that failed): the caret stays where the user left it.
  edit(fn: (text: string) => string): void;
};

export type ImageChipsOptions = {
  // `discard` for images this field drops, as the TUI's box hands its own back.
  send: Send;
  // Absent: images are refused with a line saying so, as before uploads existed.
  upload?: Upload;
  // A field that cannot take an image at all, and the line saying why (shell mode).
  refusal?: string | null;
  setError(message: string | null): void;
  // The field is going away for good (a dialog closed): its uploads are nobody's.
  releaseOnUnmount?: boolean;
};

export type ImageChips = {
  chips: ImageChip[];
  setChips: Dispatch<SetStateAction<ImageChip[]>>;
  // The page's own copies of these chips are no longer shown: their thumbnail URLs are let go.
  letGo(gone: ImageChip[]): void;
  // The server's copies are no longer needed by a line that named them.
  discard(gone: ImageChip[]): void;
  // Files pasted or dropped: each goes up now, and its marker lands at the caret.
  addImages(files: File[], field: ImageFieldText, seen: string[]): void;
  removeChip(marker: string, field: ImageFieldText): void;
  // Markers deleted from the text let their images go; a failed one stays until removed.
  markersGone(text: string): void;
  // What a send names: the ready uploads whose marker the text still holds.
  imagesFor(text: string): SubmittedImage[];
  stillReading(): boolean;
};

export function useImageChips({
  send,
  upload,
  refusal = null,
  setError,
  releaseOnUnmount = false,
}: ImageChipsOptions): ImageChips {
  const [chips, setChips] = useState<ImageChip[]>([]);
  // Every thumbnail URL not yet let go: revoked when its chip is gone for good, and on unmount.
  const previews = useRef(new Set<string>());
  const latest = useRef<ImageChip[]>(chips);
  latest.current = chips;
  // The field is still on the page: an upload landing after it went is the server's to discard.
  const alive = useRef(true);
  // Uploads still going, by marker: a chip removed while its image is read ends the read, which
  // has no time limit on the server.
  const uploading = useRef(new Map<string, AbortController>());
  const letGo = useCallback((gone: ImageChip[]): void => {
    for (const c of gone) {
      if (c.preview && previews.current.delete(c.preview)) URL.revokeObjectURL(c.preview);
    }
  }, []);
  const discard = (gone: ImageChip[]): void => {
    const ids = gone.flatMap(c => (c.state.kind === 'ready' ? [c.state.id] : []));
    if (ids.length > 0) void send({ type: 'discard', ids });
  };
  useEffect(() => {
    alive.current = true;
    const urls = previews.current;
    const going = uploading.current;
    return () => {
      alive.current = false;
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
      for (const up of going.values()) up.abort();
      going.clear();
      // Ids the server already took are gone; a discard for one is a no-op.
      if (!releaseOnUnmount) return;
      const ids = latest.current.flatMap(c => (c.state.kind === 'ready' ? [c.state.id] : []));
      if (ids.length > 0) void send({ type: 'discard', ids });
    };
    // `send` is the page's one sender for its whole life: a changed prop is not a reason to discard.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const markersGone = (text: string): void => {
    const dropped = chips.filter(c => c.state.kind === 'ready' && !text.includes(c.marker));
    if (dropped.length === 0) return;
    discard(dropped);
    letGo(dropped);
    setChips(cs => cs.filter(c => !dropped.includes(c)));
  };

  const removeChip = (marker: string, field: ImageFieldText): void => {
    const chip = chips.find(c => c.marker === marker);
    if (chip) {
      uploading.current.get(marker)?.abort();
      uploading.current.delete(marker);
      discard([chip]);
      letGo([chip]);
    }
    setChips(cs => cs.filter(c => c.marker !== marker));
    field.edit(t => withoutMarker(t, marker));
  };

  const addImages = (files: File[], field: ImageFieldText, seen: string[]): void => {
    if (!upload) {
      setError(IMAGES_UNSUPPORTED);
      return;
    }
    if (refusal) {
      setError(refusal);
      return;
    }
    const taken: ImageChip[] = [];
    for (const file of files) {
      const refused = imageRefusal(file);
      if (refused) {
        setError(refused);
        continue;
      }
      if (chips.length + taken.length >= MAX_SUBMIT_IMAGES) {
        setError(`At most ${MAX_SUBMIT_IMAGES} images per message.`);
        break;
      }
      const marker = nextImageMarker([...chips, ...taken], [field.value, ...seen]);
      const preview = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : null;
      if (preview) previews.current.add(preview);
      taken.push({
        marker,
        name: file.name || 'Pasted image',
        size: file.size,
        preview,
        state: { kind: 'reading' },
      });
      const going = new AbortController();
      uploading.current.set(marker, going);
      void upload(file, going.signal).then(result => {
        if (going.signal.aborted) {
          // The marker may name another image by now, so nothing here may touch the field. One the
          // server finished first is still held there.
          if (result.kind === 'ok') void send({ type: 'discard', ids: [result.upload.id] });
          return;
        }
        uploading.current.delete(marker);
        const state: ImageChip['state'] =
          result.kind === 'ok'
            ? { kind: 'ready', id: result.upload.id, chars: result.upload.chars }
            : {
                kind: 'failed',
                error: result.kind === 'signed-out' ? 'Signed out' : result.error,
              };
        if (state.kind === 'failed') field.edit(t => withoutMarker(t, marker));
        if (!alive.current) {
          if (state.kind === 'ready') void send({ type: 'discard', ids: [state.id] });
          return;
        }
        setChips(cs => {
          const live = cs.some(c => c.marker === marker);
          // Removed while it was read: the server's copy goes too.
          if (!live && state.kind === 'ready') void send({ type: 'discard', ids: [state.id] });
          return cs.map(c => (c.marker === marker ? { ...c, state } : c));
        });
      });
    }
    if (taken.length === 0) return;
    setChips(cs => [...cs, ...taken]);
    const { value, start, end } = field;
    const before = value.slice(0, start);
    const lead = before === '' || /\s$/.test(before) ? '' : ' ';
    const inserted = `${lead}${taken.map(c => c.marker).join(' ')} `;
    field.replace(before + inserted + value.slice(end), start + inserted.length);
  };

  return {
    chips,
    setChips,
    letGo,
    discard,
    addImages,
    removeChip,
    markersGone,
    imagesFor: text => imagesFor(text, chips),
    stillReading: () => stillReading(chips),
  };
}
