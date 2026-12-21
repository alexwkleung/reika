import {
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import type { SubmittedImage } from '../protocol.js';
import type { Send, Upload } from './Composer.js';
import { useImageChips, type ImageFieldText } from './imagechips.js';
import { ImageChipList } from './ImageChipList.js';
import { carriesImage } from './keys.js';

// One dialog field with image attachments (#1247): the composer's markers, chips and upload path
// in the single-line input a dialog asks its question with. Each field keeps its own text and
// uploads; an answer names the ones its own typed text still holds.
export type DialogField = {
  text: string;
  // An image that could not go up, or an answer held back while one is still being read.
  error: string | null;
  setError(message: string | null): void;
  // What the answer carries: the ready uploads the typed text still names.
  images(): SubmittedImage[];
  // A marker pasted here is still being read.
  reading(): boolean;
  input: RefObject<HTMLInputElement>;
  onChange(e: ChangeEvent<HTMLInputElement>): void;
  onPaste(e: ClipboardEvent<HTMLInputElement>): void;
  onDragOver(e: DragEvent<HTMLInputElement>): void;
  onDrop(e: DragEvent<HTMLInputElement>): void;
  // The chips under the field, and what a refused image said.
  chips: ReactNode;
};

export function useDialogField(send: Send, upload: Upload | undefined): DialogField {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);
  // Released when the field goes: a dialog closing answers elsewhere or skips, and the uploads
  // its field still held are nobody's.
  const attached = useImageChips({ send, upload, setError, releaseOnUnmount: true });
  // The caret after a marker just inserted, as the composer's box puts it.
  useLayoutEffect(() => {
    const el = input.current;
    if (el && caret.current !== null && typeof el.setSelectionRange === 'function') {
      el.setSelectionRange(caret.current, caret.current);
    }
    caret.current = null;
  }, [text]);
  const fieldText = (): ImageFieldText => {
    const el = input.current;
    const value = el?.value ?? text;
    const end = value.length;
    return {
      value,
      start: el?.selectionStart ?? end,
      end: el?.selectionEnd ?? end,
      replace: (next, at) => {
        caret.current = at ?? next.length;
        setText(next);
      },
      edit: fn => setText(fn),
    };
  };
  const add = (files: File[]): void => attached.addImages(files, fieldText(), []);
  return {
    text,
    error,
    setError,
    images: () => attached.imagesFor(text),
    reading: () => attached.stillReading(),
    input,
    onChange: e => {
      const value = e.target.value;
      // Deleting a marker lets its image go, as in the composer's box; a failed one stays.
      attached.markersGone(value);
      setText(value);
    },
    onPaste: e => {
      const items = e.clipboardData?.items;
      if (!carriesImage(items ? [...items] : null)) return;
      e.preventDefault();
      add([...(e.clipboardData?.files ?? [])]);
    },
    onDragOver: e => e.preventDefault(),
    onDrop: e => {
      const items = e.dataTransfer?.items;
      if (!carriesImage(items ? [...items] : null)) return;
      e.preventDefault();
      add([...(e.dataTransfer?.files ?? [])]);
    },
    chips: (
      <>
        <ImageChipList
          chips={attached.chips}
          onRemove={marker => {
            attached.removeChip(marker, fieldText());
            input.current?.focus();
          }}
        />
        {error ? (
          <div className="dialog-error" role="alert">
            {error}
          </div>
        ) : null}
      </>
    ),
  };
}
