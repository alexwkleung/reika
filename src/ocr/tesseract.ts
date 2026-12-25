import { spawn } from 'node:child_process';
import { OCR_CANCELLED, type OcrOutcome, type OcrProvider } from './types.js';
import { sniffKnownImageMime } from './vision.js';

// Native Tesseract CLI OCR for Linux (#713), where @napi-rs/system-ocr ships no prebuilt binary.
// Invoking the system `tesseract` binary directly adds no npm dependency, keeps recognition out of
// process like system.ts, and streams bytes over stdin/stdout so no image temp file hits disk.

// Longer than system.ts's 20s: tesseract runs on the CPU alone, once per REIKA_OCR_LANGS language,
// so a full-screen capture on a slow machine can honestly take a while. Still bounded, because a
// local process that writes nothing for a minute is stuck; the user can cancel sooner.
export const TESSERACT_TIMEOUT_MS = 60_000;
const MAX_STDERR_CHARS = 8 * 1024;
const MAX_DETAIL_CHARS = 240;

// BCP-47 primary subtags to Tesseract ISO 639-3 traineddata names. CJK tags with script or region
// subtags (zh/zho-Hant, zh/zho-TW, zh/zho-HK, zh/zho-MO vs zh/zho-Hans, zh/zho-CN, zh/zho-SG,
// zh/zho-MY) are resolved in mapOcrLangToTesseract before this table.
const ISO_639_1_TO_TESSERACT: Record<string, string> = {
  ar: 'ara',
  bg: 'bul',
  bn: 'ben',
  ca: 'cat',
  cs: 'ces',
  da: 'dan',
  de: 'deu',
  el: 'ell',
  en: 'eng',
  es: 'spa',
  fa: 'fas',
  fi: 'fin',
  fr: 'fra',
  he: 'heb',
  hi: 'hin',
  hr: 'hrv',
  hu: 'hun',
  id: 'ind',
  it: 'ita',
  ja: 'jpn',
  ko: 'kor',
  ms: 'msa',
  nb: 'nor',
  nl: 'nld',
  nn: 'nor',
  no: 'nor',
  pl: 'pol',
  pt: 'por',
  ro: 'ron',
  ru: 'rus',
  sk: 'slk',
  sv: 'swe',
  ta: 'tam',
  te: 'tel',
  th: 'tha',
  tr: 'tur',
  uk: 'ukr',
  vi: 'vie',
  zh: 'chi_sim',
};

const TRADITIONAL_CHINESE_SUBTAGS = new Set(['hant', 'tw', 'hk', 'mo']);
const SIMPLIFIED_CHINESE_SUBTAGS = new Set(['hans', 'cn', 'sg', 'my']);

// Matches Tesseract traineddata names like `eng`, `jpn_vert`, `chi_sim`, `chi_tra_vert`, and
// rejects anything that could be parsed as a CLI option or path traversal.
const TESSERACT_CODE_RE = /^[a-z]{3}(?:_[a-z]+)*$/;

// `true` caches "not found on PATH" (ENOENT) so repeated attachments don't keep spawning a
// missing binary. `false` means not yet observed as missing.
let binaryUnavailable = false;

export function resetTesseractCache(): void {
  binaryUnavailable = false;
}

export const TESSERACT_UNAVAILABLE_DETAIL =
  'install tesseract-ocr, then restart reika, or set REIKA_VISION_MODEL';

// Tesseract reads stdin that is not an image as a list of file paths, so bytes smuggled in
// under an image extension could OCR other files on the machine. Only formats the vision
// sniffer knows are handed over.
export const TESSERACT_NOT_AN_IMAGE_DETAIL = 'not a PNG, JPEG, GIF, WebP, BMP or TIFF image';

// Converts a single BCP-47 tag (or an existing Tesseract traineddata name) into the code passed
// to `tesseract -l`. Returns null for unsupported or unsafe values.
export function mapOcrLangToTesseract(raw: string): string | null {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  const parts = normalized.replaceAll('_', '-').split('-').filter(Boolean);
  const primary = parts[0];
  if (!primary) return null;
  // `zho` is the ISO 639-3 macro code for `zh`, and Tesseract ships no `zho` model, so resolve
  // both the same way: script and region subtags pick chi_tra or chi_sim, bare tags pick chi_sim.
  if (primary === 'zh' || primary === 'zho') {
    const rest = parts.slice(1);
    if (rest.some(p => p === 'hant')) return 'chi_tra';
    if (rest.some(p => p === 'hans')) return 'chi_sim';
    if (rest.some(p => TRADITIONAL_CHINESE_SUBTAGS.has(p))) return 'chi_tra';
    if (rest.some(p => SIMPLIFIED_CHINESE_SUBTAGS.has(p))) return 'chi_sim';
    return 'chi_sim';
  }
  if (TESSERACT_CODE_RE.test(normalized)) return normalized;
  // A region-qualified tag with a three-letter primary keeps the primary as its Tesseract code
  // (`eng-US` → `eng`). Nothing here checks that a traineddata of that name exists; tesseract's
  // own "Failed loading language" is the report for one that doesn't. A leading `-` is refused so
  // option-looking values (`-psm-6`) never map.
  if (parts.length > 1 && !normalized.startsWith('-') && TESSERACT_CODE_RE.test(primary)) {
    return primary;
  }
  return ISO_639_1_TO_TESSERACT[primary] ?? null;
}

// Resolves REIKA_OCR_LANGS into deduplicated Tesseract codes, separating unmappable entries so
// callers fail loudly instead of silently downgrading a requested language to English.
export function resolveTesseractLangs(langs?: string[]): { langs: string[]; unknown: string[] } {
  if (!langs || langs.length === 0) return { langs: [], unknown: [] };
  const mapped: string[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const entry of langs) {
    if (!entry.trim()) continue;
    const code = mapOcrLangToTesseract(entry);
    if (!code) {
      unknown.push(entry.trim());
      continue;
    }
    if (!seen.has(code)) {
      seen.add(code);
      mapped.push(code);
    }
  }
  return { langs: mapped, unknown };
}

export function tesseractArgs(langs: string[]): string[] {
  const args = ['stdin', 'stdout'];
  if (langs.length > 0) args.push('-l', langs.join('+'));
  return args;
}

// Exported for tests: keeps outcome classification separate from child-process plumbing.
export function parseTesseractResult(
  stdout: string,
  stderr: string,
  code: number | null,
  signal: string | null,
): OcrOutcome {
  if (signal) {
    return {
      ok: false,
      reason: 'failed',
      detail: `tesseract crashed (${signal})`,
    };
  }
  if (code === 0) {
    const text = stdout.trim();
    return text ? { ok: true, text } : { ok: false, reason: 'no-text' };
  }
  const detail = formatStderrDetail(stderr);
  return {
    ok: false,
    reason: 'failed',
    detail: detail || `tesseract exited with code ${code ?? 'unknown'}`,
  };
}

function formatStderrDetail(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const joined = lines.join('; ');
  return joined.length > MAX_DETAIL_CHARS ? `${joined.slice(0, MAX_DETAIL_CHARS - 1)}…` : joined;
}

export function tesseractOcr(langs?: string[]): OcrProvider {
  return async (image: Uint8Array, signal?: AbortSignal): Promise<OcrOutcome> => {
    if (signal?.aborted) return OCR_CANCELLED;
    // A missing binary is an environment problem, reported as such whatever the bytes are.
    if (binaryUnavailable) {
      return { ok: false, reason: 'unavailable', detail: TESSERACT_UNAVAILABLE_DETAIL };
    }
    if (!sniffKnownImageMime(image)) {
      return { ok: false, reason: 'failed', detail: TESSERACT_NOT_AN_IMAGE_DETAIL };
    }
    const resolved = resolveTesseractLangs(langs);
    if (resolved.unknown.length > 0) {
      return {
        ok: false,
        reason: 'failed',
        detail: `unsupported OCR language tag${resolved.unknown.length > 1 ? 's' : ''} for tesseract: ${resolved.unknown.join(', ')}`,
      };
    }
    return runTesseract(image, resolved.langs, signal);
  };
}

function runTesseract(
  image: Uint8Array,
  langs: string[],
  signal?: AbortSignal,
): Promise<OcrOutcome> {
  return new Promise(resolve => {
    const child = spawn('tesseract', tesseractArgs(langs), {
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (outcome: OcrOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve(outcome);
    };
    const cancel = (): void => {
      child.kill('SIGKILL');
      finish(OCR_CANCELLED);
    };
    signal?.addEventListener('abort', cancel, { once: true });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ ok: false, reason: 'failed', detail: 'text recognition timed out' });
    }, TESSERACT_TIMEOUT_MS);

    // UTF-8 streaming decoder mode avoids splitting multi-byte CJK code points across chunks.
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      stdout += chunk;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {
      if (stderr.length < MAX_STDERR_CHARS) {
        stderr += chunk.slice(0, MAX_STDERR_CHARS - stderr.length);
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        binaryUnavailable = true;
        finish({ ok: false, reason: 'unavailable', detail: TESSERACT_UNAVAILABLE_DETAIL });
        return;
      }
      finish({ ok: false, reason: 'failed', detail: err.message });
    });
    child.on('close', (code, killedBy) =>
      finish(parseTesseractResult(stdout, stderr, code, killedBy)),
    );

    if (!child.stdin) {
      child.kill('SIGKILL');
      finish({ ok: false, reason: 'failed', detail: 'could not send the image to tesseract' });
      return;
    }
    child.stdin.on('error', () => {
      // Child exited before consuming stdin; `close` or `error` reports the real cause.
    });
    child.stdin.end(Buffer.from(image));
  });
}
