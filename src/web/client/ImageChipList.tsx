import { useState } from 'react';
import { chipLabel, type ImageChip } from './composerimages.js';
import { ImagePreview } from './ImagePreview.js';
import { tip } from './Tooltip.js';
import './composer.css';

// The chips under a text box that holds images (#979, #1247): the composer's box and a dialog's
// fields draw the same list, with the thumbnail that opens the image at full size.
export function ImageChipList({
  chips,
  onRemove,
  onClosePreview,
}: {
  chips: ImageChip[];
  onRemove(marker: string): void;
  // The field gets focus back when the preview shuts, as the composer's box does.
  onClosePreview?: () => void;
}) {
  const [viewing, setViewing] = useState<string | null>(null);
  if (chips.length === 0) return null;
  const chip = chips.find(c => c.marker === viewing);
  return (
    <>
      <ul className="composer-images" aria-label="Attached images">
        {chips.map(c => {
          const { name, detail } = chipLabel(c);
          return (
            <li key={c.marker} className={`composer-image composer-image-${c.state.kind}`}>
              {c.preview ? (
                <button
                  type="button"
                  className="composer-image-thumb"
                  aria-label={`View ${c.marker}`}
                  {...tip('View', { aria: false })}
                  onClick={() => setViewing(c.marker)}
                >
                  <img src={c.preview} alt="" />
                </button>
              ) : null}
              <span className="composer-image-marker">{c.marker}</span>
              <span className="composer-image-name">{name}</span>
              <span
                className="composer-image-detail"
                role={c.state.kind === 'failed' ? 'alert' : undefined}
              >
                {detail}
              </span>
              <button
                type="button"
                className="composer-image-remove"
                aria-label={`Remove ${c.marker}`}
                {...tip('Remove', { aria: false })}
                onClick={() => onRemove(c.marker)}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                </svg>
              </button>
            </li>
          );
        })}
      </ul>
      {chip?.preview ? (
        <ImagePreview
          src={chip.preview}
          caption={`${chip.marker} ${chipLabel(chip).name}`}
          onClose={() => {
            setViewing(null);
            onClosePreview?.();
          }}
        />
      ) : null}
    </>
  );
}
