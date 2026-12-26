import { describe, expect, it } from 'vitest';
import { loadDraft, saveDraft } from './draftstore.js';

function memory(): Storage {
  const items = new Map<string, string>();
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    removeItem: (k: string) => void items.delete(k),
  } as Storage;
}

describe('the draft kept over a reload', () => {
  const pastes = [{ marker: '[Pasted text #1 +20 lines]', text: 'a\nb' }];

  it('comes back with its parked pastes, without an image that cannot', () => {
    const s = memory();
    saveDraft(() => s, { text: 'look [Image 1] at [Pasted text #1 +20 lines]', pastes });
    expect(loadDraft(() => s)).toEqual({ text: 'look at [Pasted text #1 +20 lines]', pastes });
  });

  it('is cleared by an empty box', () => {
    const s = memory();
    saveDraft(() => s, { text: 'one', pastes: [] });
    saveDraft(() => s, { text: '', pastes: [] });
    expect(loadDraft(() => s)).toEqual({ text: '', pastes: [] });
  });

  it('leaves nothing, never an older draft, when the new one does not fit', () => {
    const s = memory();
    saveDraft(() => s, { text: 'old', pastes: [] });
    s.setItem = () => {
      throw new Error('quota');
    };
    saveDraft(() => s, { text: 'new', pastes: [] });
    expect(loadDraft(() => s).text).toBe('');
  });

  it('survives storage that throws or holds something else', () => {
    const none = () => {
      throw new Error('no storage');
    };
    saveDraft(none, { text: 'x', pastes: [] });
    expect(loadDraft(none).text).toBe('');
    const s = memory();
    s.setItem('reika-draft', '{"text":3}');
    expect(loadDraft(() => s).text).toBe('');
  });
});
