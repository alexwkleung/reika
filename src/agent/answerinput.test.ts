import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../types.js';
import type { ImageAttachment } from './attachments.js';

const h = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../ocr/select.js', () => ({ imageReader: () => h.read }));

const { expandTypedAnswer } = await import('./answerinput.js');

const config = { model: 'test' } as Config;
const shot: ImageAttachment = { marker: '[Image 1]', text: 'SCREEN TEXT', source: 'clipboard' };

describe('expandTypedAnswer (#1241)', () => {
  it('prepends an image block for a live marker and leaves the words as typed', async () => {
    const r = await expandTypedAnswer('like [Image 1]', { config, images: [shot], pastes: [] });
    expect(r.expanded).toBe(
      '<image id="1" source="clipboard">\nSCREEN TEXT\n</image>\n\nlike [Image 1]',
    );
    expect(r.notices).toEqual([]);
  });

  it('attaches nothing for a marker the user deleted', async () => {
    const r = await expandTypedAnswer('no image', { config, images: [shot], pastes: [] });
    expect(r.expanded).toBe('no image');
  });

  it('splices a large paste back in', async () => {
    const r = await expandTypedAnswer('see [Pasted text #1 +20 lines]', {
      config,
      images: [],
      pastes: [{ marker: '[Pasted text #1 +20 lines]', text: 'THE LOG' }],
    });
    expect(r.expanded).toBe('see THE LOG');
  });

  // An answer lands in a tool result or a harness note, both text, so bytes cannot ride it.
  it('reads a native image to text, and says so when it cannot', async () => {
    const native = { ...shot, native: { bytes: new Uint8Array([1]), mime: 'image/png' } };
    h.read.mockResolvedValueOnce({ ok: true, text: 'READ ALOUD' });
    const ok = await expandTypedAnswer('[Image 1]', { config, images: [native], pastes: [] });
    expect(ok.expanded).toContain('READ ALOUD');
    expect(ok.expanded).not.toContain('not transcribed');

    h.read.mockResolvedValueOnce({ ok: false, reason: 'failed' });
    const bad = await expandTypedAnswer('[Image 1]', { config, images: [native], pastes: [] });
    expect(bad.expanded).toContain('(image could not be read)');
    expect(bad.notices).toEqual([{ content: expect.stringContaining('[Image 1]'), tone: 'warn' }]);
  });
});
