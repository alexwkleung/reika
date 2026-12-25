import { isLocalEngine } from '../provider/templatekwargs.js';
import type { Config, FigureReader } from '../types.js';
import { systemOcr } from './system.js';
import type { OcrProvider } from './types.js';
import { FIGURE_PROMPT, visionOcr, type VisionSettings } from './vision.js';

// Which reader a pasted or dragged-in image goes through. A configured vision model
// (REIKA_VISION_MODEL) leads — it's an opt-in, and the reason to set it is that OCR's text-only
// extraction loses whatever the screenshot shows that isn't text — with OCR's text beside it
// (`describeWithText`). Connection settings
// fall back to the main server the same way subagent settings do, so a vision model served by the
// same router needs one variable, not three. Callers pass the config resolved onto the active
// profile, which is what makes "the main server" the one the session is on now.
export function imageReader(config: Config): OcrProvider {
  if (config.visionModel) {
    const vision = visionOcr(visionSettings(config, config.visionModel));
    return config.visionWithOcr === false
      ? vision
      : describeWithText(vision, systemOcr(config.ocrLangs));
  }
  return systemOcr(config.ocrLangs);
}

function visionSettings(config: Config, model: string): VisionSettings {
  return {
    model,
    baseURL: config.visionBaseURL ?? config.baseURL,
    apiKey: config.visionApiKey ?? config.apiKey,
  };
}

export const PDF_VISION_PAGES = 30;

// The vision model alone: a PDF page already has its text. macOS only, like finding and drawing the
// pages. One per turn, since it carries that turn's budget.
export function figureReader(config: Config): FigureReader | undefined {
  if (!config.visionModel || process.platform !== 'darwin') return undefined;
  const settings = visionSettings(config, config.visionModel);
  return {
    describe: visionOcr(settings, FIGURE_PROMPT),
    local: isLocalEngine(settings.baseURL),
    budget: { used: 0, max: config.pdfVisionPages ?? PDF_VISION_PAGES },
  };
}

// Below this many non-space characters OCR found no text worth a second copy: a diagram's labels,
// a stray glyph on a photo. The description already covers those.
export const MIN_OCR_TEXT_CHARS = 20;

// Not "exact": on terminal screenshots macOS OCR got 40-char hashes right that the vision model
// misread, but returned `checksums.json` as `checksums•json` and a slashed zero as `Ø`.
export const OCR_TEXT_HEADER =
  'Text read by system OCR (a second reading, usually closer on letters and digits; can garble punctuation, layout or a slashed zero):';

// The vision model and system OCR together (REIKA_VISION_OCR, default on; `0` is the baseline arm).
// A vision model paraphrases and misreads characters in exactly what people screenshot — errors,
// hashes, paths, code — where OCR is usually closer and takes about half a second. A
// separate OCR tool was the option not taken: the model would have to forecast which images need
// exact text, the trigger shape #273 measured 0/2 on. Both run in parallel, so OCR adds no wait. A
// vision failure stays a failure rather than falling back to OCR text: the outcome has no slot for a
// user notice, and a broken vision server the user is never told about is the worse outcome.
export function describeWithText(vision: OcrProvider, ocr: OcrProvider): OcrProvider {
  return async (image, signal) => {
    const [described, read] = await Promise.all([vision(image, signal), ocr(image, signal)]);
    if (!described.ok) return described;
    if (!read.ok || read.text.replace(/\s/g, '').length < MIN_OCR_TEXT_CHARS) return described;
    return { ok: true, text: [described.text, '', OCR_TEXT_HEADER, read.text].join('\n') };
  };
}

// Whether a clipboard paste should skip reading altogether and hand the raw bytes to the model as
// an image part, for a profile whose model can already see (`VisionRoute`). This is a property of
// the *paste* path, not of the reader: the paste path owns the bytes at the moment the turn is
// built, which is the only point in the pipeline where image bytes and an outgoing request are
// both in hand. A `@file.png` mention is expanded into the middle of the prompt by
// agent/mentions.ts, which yields text and has nowhere to put bytes — so mentions always read,
// whatever this says. That is a deliberate limit, not an oversight: it keeps the native route to
// one call site, and one place to reason about when bytes are live.
export function pasteIsNative(config: Config): boolean {
  return config.vision === 'native';
}
