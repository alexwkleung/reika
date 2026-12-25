import { isStreamTimeout, streamDispatcher, streamTimeoutMessage } from '../provider/dispatcher.js';
import { OCR_CANCELLED, type OcrOutcome, type OcrProvider } from './types.js';

// A vision model standing in for system OCR (issue #130). Same contract as `systemOcr`: image
// bytes in, text out. The model itself never receives the image — the vision model reads it and
// hands back a text description that rides into the prompt as an <image> block exactly the way
// OCR text does. That keeps the string-only context pipeline (serialization, aging, compaction)
// untouched, and the vision model is used for nothing else: it's a reader, not a participant.

// One prompt for every image. The consumer is a coding model that cannot see, so exact text
// (errors, code, logs) matters more than prose, and a preamble would just be a token tax.
export const VISION_PROMPT =
  'Describe this image for a coding assistant that cannot see it. ' +
  'First transcribe all visible text exactly — code, error messages, logs, terminal output, ' +
  'UI labels — preserving line breaks and indentation. ' +
  'Then, only if it matters, briefly describe what is shown (layout, diagram, highlighted region). ' +
  'Plain text only, no preamble.';

export const NO_FIGURE = 'NO FIGURE';

// For a PDF page whose text the model already has (tools/_pdfdescribe.ts).
export const FIGURE_PROMPT =
  'This is one page of a PDF. A coding assistant already has the text of this page and cannot see ' +
  'the page itself. Describe only what that text leaves out: each chart, diagram, picture or ' +
  'screenshot. For a chart, give its title, axes, units, legend, and the values and trend of each ' +
  'series, as exactly as they can be read. For a diagram, give its parts and how they connect. For ' +
  'a screenshot or picture, say what it shows, with any text in it. Do not repeat the body text, ' +
  `captions, tables or equations. If the page has no such figure, reply with only: ${NO_FIGURE}. ` +
  'Plain text only, no preamble.';

export type VisionSettings = { model: string; baseURL: string; apiKey: string };

// Data URLs need a MIME type, and the bytes are the only reliable source of one: clipboard
// captures are always PNG, but a dragged-in file can be anything the mention regex admits.
export function sniffImageMime(bytes: Uint8Array): string {
  return sniffKnownImageMime(bytes) ?? 'image/png';
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Null for bytes that are none of the formats below: an upload is refused on that rather than
// sent on as a PNG it is not (#979).
export function sniffKnownImageMime(bytes: Uint8Array): string | null {
  const b = bytes;
  // PNG and GIF are matched in full, as tesseract does: text it does not take for an image, it
  // reads as a list of files to open, and a shorter `GIF8` check let `GIF8.png` through (#1242).
  if (PNG_SIGNATURE.every((byte, i) => b[i] === byte)) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  const head = String.fromCharCode(...b.subarray(0, 6));
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  if (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  )
    return 'image/webp';
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  if (
    b.length >= 4 &&
    ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) ||
      (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a))
  )
    return 'image/tiff';
  return null;
}

// The request body, split out so tests can pin the wire shape without a server: OpenAI's
// multimodal user message — a text part and an `image_url` part carrying a base64 data URL —
// which llama.cpp (mtmd), Ollama, vLLM and the cloud providers all accept as-is.
export function visionRequest(
  model: string,
  image: Uint8Array,
  prompt: string = VISION_PROMPT,
): Record<string, unknown> {
  const dataUrl = `data:${sniffImageMime(image)};base64,${Buffer.from(image).toString('base64')}`;
  return {
    model,
    stream: false,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      },
    ],
  };
}

// Pure and exported for tests: every way the response can come back — a plain string, an array
// of content parts (some servers echo the multimodal shape), nothing at all — maps to an outcome
// here rather than in the fetch plumbing.
export function parseVisionResponse(body: unknown): OcrOutcome {
  const choice = (body as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0];
  if (!choice || !('message' in choice)) {
    return { ok: false, reason: 'failed', detail: 'the vision model returned no choices' };
  }
  const content = choice.message?.content;
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .map(part =>
              part &&
              typeof part === 'object' &&
              typeof (part as { text?: unknown }).text === 'string'
                ? (part as { text: string }).text
                : '',
            )
            .join('')
        : '';
  const trimmed = text.trim();
  return trimmed ? { ok: true, text: trimmed } : { ok: false, reason: 'no-text' };
}

// Non-streaming on purpose: there is no live line to feed while the paste spinner runs, and one
// JSON body is one less decoder in the path. Never throws — the paste handler reports outcomes,
// it doesn't catch. 'unavailable' is never returned: a configured vision model is by definition
// available, and a server that can't be reached is a failure the user wants to see.
//
// No time limit of its own, for the chat stream's reason (#382): a vision model on a CPU can take
// longer than any cap we would pick, and its silence looks like a hung server's. The caller's
// `signal` ends the wait, and REIKA_REQUEST_TIMEOUT_MS caps it for a user who wants a cap.
export function visionOcr(settings: VisionSettings, prompt?: string): OcrProvider {
  return async (image: Uint8Array, signal?: AbortSignal): Promise<OcrOutcome> => {
    const failure = (e: unknown): OcrOutcome => {
      if (signal?.aborted) return OCR_CANCELLED;
      // undici says "fetch failed" and parks the real reason (ECONNREFUSED…) on `cause`.
      const cause = (e as { cause?: { message?: string } } | null)?.cause?.message;
      const why = cause ?? (e instanceof Error ? e.message : String(e));
      return {
        ok: false,
        reason: 'failed',
        detail: isStreamTimeout(e)
          ? `${settings.model}: ${streamTimeoutMessage()}`
          : `could not reach ${settings.model} at ${settings.baseURL}: ${why}`,
      };
    };
    const url = `${settings.baseURL.replace(/\/+$/, '')}/chat/completions`;
    const dispatcher = await streamDispatcher();
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
        },
        body: JSON.stringify(visionRequest(settings.model, image, prompt)),
        ...(signal ? { signal } : {}),
        ...(dispatcher ? { dispatcher } : {}),
      });
    } catch (e) {
      return failure(e);
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return {
        ok: false,
        reason: 'failed',
        detail: `${settings.model} returned ${res.status} ${res.statusText}${detail ? ` — ${detail.slice(0, 200)}` : ''}`,
      };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch (e) {
      // Only a parse error is about the body: a cancel or a timeout can land mid-body too.
      if (!(e instanceof SyntaxError)) return failure(e);
      return { ok: false, reason: 'failed', detail: `${settings.model} returned a non-JSON body` };
    }
    return parseVisionResponse(body);
  };
}
