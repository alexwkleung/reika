import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../types.js';

const systemOcr = vi.fn((..._a: unknown[]) => 'system');
const visionOcr = vi.fn((..._a: unknown[]) => 'vision');
vi.mock('./system.js', () => ({ systemOcr }));
vi.mock('./vision.js', () => ({ visionOcr, FIGURE_PROMPT: 'figures' }));

const { figureReader, imageReader, pasteIsNative, describeWithText, OCR_TEXT_HEADER } =
  await import('./select.js');

const base = {
  baseURL: 'http://main:8080/v1',
  apiKey: 'main-key',
  ocrLangs: ['en-US'],
} as unknown as Config;

describe('imageReader', () => {
  it('uses system OCR when no vision model is configured', () => {
    expect(imageReader(base)).toBe('system');
    expect(systemOcr).toHaveBeenCalledWith(['en-US']);
    expect(visionOcr).not.toHaveBeenCalled();
  });

  it('routes through the vision model, inheriting the main server when unset', () => {
    expect(imageReader({ ...base, visionModel: 'qwen-vl', visionWithOcr: false })).toBe('vision');
    expect(visionOcr).toHaveBeenLastCalledWith({
      model: 'qwen-vl',
      baseURL: 'http://main:8080/v1',
      apiKey: 'main-key',
    });
  });

  it('honors a dedicated vision server and key', () => {
    imageReader({
      ...base,
      visionModel: 'qwen-vl',
      visionBaseURL: 'http://vision:8081/v1',
      visionApiKey: 'v-key',
    });
    expect(visionOcr).toHaveBeenLastCalledWith({
      model: 'qwen-vl',
      baseURL: 'http://vision:8081/v1',
      apiKey: 'v-key',
    });
  });
});

describe('imageReader with REIKA_VISION_OCR', () => {
  it('pairs the vision model with system OCR by default', () => {
    systemOcr.mockClear();
    const reader = imageReader({ ...base, visionModel: 'qwen-vl' });
    expect(reader).toBeTypeOf('function');
    expect(systemOcr).toHaveBeenCalledWith(['en-US']);
  });

  it('is the vision model alone when turned off', () => {
    systemOcr.mockClear();
    expect(imageReader({ ...base, visionModel: 'qwen-vl', visionWithOcr: false })).toBe('vision');
    expect(systemOcr).not.toHaveBeenCalled();
  });
});

describe('describeWithText', () => {
  const image = new Uint8Array([1]);
  const ok = (text: string) => async () => ({ ok: true as const, text });
  const ERROR = "TypeError: Cannot read properties of undefined (reading 'id')";

  it('appends the exact text under its header, after the description', async () => {
    const out = await describeWithText(ok('A terminal with a stack trace.'), ok(ERROR))(image);
    expect(out).toEqual({
      ok: true,
      text: ['A terminal with a stack trace.', '', OCR_TEXT_HEADER, ERROR].join('\n'),
    });
  });

  it('leaves out OCR text too short to matter', async () => {
    const out = await describeWithText(ok('A box labelled A → B.'), ok('A  B'))(image);
    expect(out).toEqual({ ok: true, text: 'A box labelled A → B.' });
  });

  it('is the description alone when OCR is unavailable or fails', async () => {
    for (const reason of ['unavailable', 'no-text', 'failed'] as const) {
      const out = await describeWithText(ok('A photo.'), async () => ({ ok: false, reason }))(
        image,
      );
      expect(out).toEqual({ ok: true, text: 'A photo.' });
    }
  });

  // Falling back to OCR text would hide a broken vision server from the user: the outcome has no
  // slot for a notice, and the receipt would read like an ordinary read.
  it('keeps a vision failure a failure, even when OCR found text', async () => {
    const failed = { ok: false as const, reason: 'failed' as const, detail: 'timed out' };
    const out = await describeWithText(async () => failed, ok(ERROR))(image);
    expect(out).toEqual(failed);
  });

  it('runs both readers at once', async () => {
    let running = 0;
    let peak = 0;
    const slow = (text: string) => async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise(r => setTimeout(r, 5));
      running--;
      return { ok: true as const, text };
    };
    await describeWithText(slow('d'), slow(ERROR))(image);
    expect(peak).toBe(2);
  });
});

describe('pasteIsNative', () => {
  it('is off when the route is unset', () => {
    expect(pasteIsNative(base)).toBe(false);
  });

  it('is on only for the native route', () => {
    expect(pasteIsNative({ ...base, vision: 'native' })).toBe(true);
    expect(pasteIsNative({ ...base, vision: 'describe' })).toBe(false);
  });

  // The route and the reader are separate decisions: a profile can name a describer and still not
  // be native. Reading through REIKA_VISION_MODEL for this would skip the reader whenever a
  // describer was configured, which is the common local setup.
  it('ignores a configured describer', () => {
    expect(pasteIsNative({ ...base, visionModel: 'qwen-vl' })).toBe(false);
  });
});

describe('imageReader on a switched profile', () => {
  it("falls back to the active profile's server, not the default's", async () => {
    const { resolveProfile } = await import('../config.js');
    const config = {
      ...base,
      visionModel: 'qwen-vl',
      profiles: {
        default: { model: 'local', baseURL: 'http://main:8080/v1', apiKey: 'main-key' },
        kimi: { model: 'kimi', baseURL: 'https://router.example.com/v1', apiKey: 'router-key' },
      },
    } as unknown as Config;
    imageReader(resolveProfile(config, 'kimi'));
    expect(visionOcr).toHaveBeenLastCalledWith({
      model: 'qwen-vl',
      baseURL: 'https://router.example.com/v1',
      apiKey: 'router-key',
    });
  });
});

describe('figureReader', () => {
  const withPlatform = (platform: string, run: () => void) => {
    const real = process.platform;
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      run();
    } finally {
      Object.defineProperty(process, 'platform', { value: real });
    }
  };

  it('needs a vision model and macOS', () => {
    withPlatform('darwin', () => {
      expect(figureReader(base)).toBeUndefined();
      expect(figureReader({ ...base, visionModel: 'vl' })?.budget).toEqual({ used: 0, max: 30 });
      expect(visionOcr).toHaveBeenLastCalledWith(
        { model: 'vl', baseURL: 'http://main:8080/v1', apiKey: 'main-key' },
        'figures',
      );
    });
    withPlatform('linux', () => {
      expect(figureReader({ ...base, visionModel: 'vl' })).toBeUndefined();
    });
  });

  it('says whether the page stays on the local network', () => {
    withPlatform('darwin', () => {
      const vision = { ...base, visionModel: 'vl' };
      expect(figureReader(vision)?.local).toBe(true);
      const hosted = { ...vision, visionBaseURL: 'https://api.example.com/v1' };
      expect(figureReader(hosted)?.local).toBe(false);
    });
  });
});
