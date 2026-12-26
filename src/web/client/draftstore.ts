import type { PastedText } from '../../display/pastes.js';

// The unsent line, kept over a reload. In session storage, as the token is: this tab only, gone
// when it closes. Written as the page goes away rather than per keystroke, since a parked paste
// can be megabytes.

export const DRAFT_STORAGE_KEY = 'reika-draft';

export type Draft = { text: string; pastes: PastedText[] };

// An image's upload belongs to the page that sent it, so its marker would name nothing.
const IMAGE_MARKER = / ?\[Image \d+\]/g;

export function saveDraft(storage: () => Storage, draft: Draft): void {
  try {
    const text = draft.text.replace(IMAGE_MARKER, '');
    // First, so a draft too big to store leaves nothing rather than an older one.
    storage().removeItem(DRAFT_STORAGE_KEY);
    if (text.trim()) {
      storage().setItem(DRAFT_STORAGE_KEY, JSON.stringify({ text, pastes: draft.pastes }));
    }
  } catch {}
}

export function loadDraft(storage: () => Storage): Draft {
  try {
    const saved = JSON.parse(storage().getItem(DRAFT_STORAGE_KEY) ?? 'null') as Draft | null;
    if (typeof saved?.text === 'string' && Array.isArray(saved.pastes)) return saved;
  } catch {}
  return { text: '', pastes: [] };
}
