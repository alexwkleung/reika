import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mapOcrLangToTesseract,
  parseTesseractResult,
  resetTesseractCache,
  resolveTesseractLangs,
  TESSERACT_NOT_AN_IMAGE_DETAIL,
  TESSERACT_UNAVAILABLE_DETAIL,
  tesseractArgs,
  tesseractOcr,
  TESSERACT_TIMEOUT_MS,
} from './tesseract.js';

const originalPath = process.env.PATH;
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'reika-tesseract-test-'));
  tempDirs.push(dir);
  return dir;
}

async function writeFakeTesseract(dir: string, body: string): Promise<string> {
  const script = join(dir, 'tesseract.cjs');
  const bin = join(dir, 'tesseract');
  await writeFile(script, `${body}\n`, 'utf8');
  await writeFile(
    bin,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
    'utf8',
  );
  await chmod(bin, 0o755);
  return bin;
}

beforeEach(() => {
  resetTesseractCache();
});

afterEach(async () => {
  vi.useRealTimers();
  process.env.PATH = originalPath;
  resetTesseractCache();
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

describe('mapOcrLangToTesseract', () => {
  it('maps English and CJK BCP-47 tags to Tesseract traineddata codes', () => {
    expect(mapOcrLangToTesseract('en')).toBe('eng');
    expect(mapOcrLangToTesseract('en-US')).toBe('eng');
    expect(mapOcrLangToTesseract('en_GB')).toBe('eng');
    expect(mapOcrLangToTesseract('ja')).toBe('jpn');
    expect(mapOcrLangToTesseract('ja-JP')).toBe('jpn');
    expect(mapOcrLangToTesseract('ko-KR')).toBe('kor');
    expect(mapOcrLangToTesseract('zh')).toBe('chi_sim');
    expect(mapOcrLangToTesseract('zh-CN')).toBe('chi_sim');
    expect(mapOcrLangToTesseract('zh-SG')).toBe('chi_sim');
    expect(mapOcrLangToTesseract('zh-Hans')).toBe('chi_sim');
    expect(mapOcrLangToTesseract('zh-Hant')).toBe('chi_tra');
    expect(mapOcrLangToTesseract('zh-TW')).toBe('chi_tra');
    expect(mapOcrLangToTesseract('zh-HK')).toBe('chi_tra');
    expect(mapOcrLangToTesseract('zh-MO')).toBe('chi_tra');
  });

  it('prefers explicit Chinese script subtags over region subtags', () => {
    expect(mapOcrLangToTesseract('zh-Hans-TW')).toBe('chi_sim');
    expect(mapOcrLangToTesseract('zh-Hant-CN')).toBe('chi_tra');
  });

  it('passes through existing Tesseract codes', () => {
    expect(mapOcrLangToTesseract('eng')).toBe('eng');
    expect(mapOcrLangToTesseract('chi_sim')).toBe('chi_sim');
    expect(mapOcrLangToTesseract('chi_tra_vert')).toBe('chi_tra_vert');
    expect(mapOcrLangToTesseract('JPN_VERT')).toBe('jpn_vert');
  });

  it('keeps a three-letter primary subtag and drops its region', () => {
    expect(mapOcrLangToTesseract('eng-US')).toBe('eng');
    expect(mapOcrLangToTesseract('deu-DE')).toBe('deu');
    expect(mapOcrLangToTesseract('jpn-JP')).toBe('jpn');
  });

  it('maps the zho macro code like zh, honoring script and region subtags', () => {
    expect(mapOcrLangToTesseract('zho')).toBe('chi_sim');
    expect(mapOcrLangToTesseract('zho-CN')).toBe('chi_sim');
    expect(mapOcrLangToTesseract('zho-Hans')).toBe('chi_sim');
    expect(mapOcrLangToTesseract('zho-TW')).toBe('chi_tra');
    expect(mapOcrLangToTesseract('zho-HK')).toBe('chi_tra');
    expect(mapOcrLangToTesseract('zho-Hant')).toBe('chi_tra');
    expect(mapOcrLangToTesseract('zho-Hant-CN')).toBe('chi_tra');
    expect(mapOcrLangToTesseract('zho-Hans-TW')).toBe('chi_sim');
  });

  it('rejects empty, unknown, or unsafe values', () => {
    expect(mapOcrLangToTesseract('')).toBeNull();
    expect(mapOcrLangToTesseract('   ')).toBeNull();
    expect(mapOcrLangToTesseract('xx-YY')).toBeNull();
    expect(mapOcrLangToTesseract('-psm')).toBeNull();
    expect(mapOcrLangToTesseract('-psm-6')).toBeNull();
    expect(mapOcrLangToTesseract('../eng')).toBeNull();
    expect(mapOcrLangToTesseract('eng+jpn')).toBeNull();
  });
});

describe('resolveTesseractLangs and tesseractArgs', () => {
  it('deduplicates mapped languages while preserving order', () => {
    expect(resolveTesseractLangs(['en-US', 'en-GB', 'ja-JP', 'zh-Hant', 'zh-CN'])).toEqual({
      langs: ['eng', 'jpn', 'chi_tra', 'chi_sim'],
      unknown: [],
    });
  });

  it('collects unmappable tags separately', () => {
    expect(resolveTesseractLangs(['en-US', 'xx-YY', '-l'])).toEqual({
      langs: ['eng'],
      unknown: ['xx-YY', '-l'],
    });
  });

  it('builds stdin/stdout arguments with optional -l', () => {
    expect(tesseractArgs([])).toEqual(['stdin', 'stdout']);
    expect(tesseractArgs(['eng', 'jpn'])).toEqual(['stdin', 'stdout', '-l', 'eng+jpn']);
  });
});

describe('parseTesseractResult', () => {
  it('returns trimmed UTF-8 text and ignores stderr warnings on exit 0', () => {
    expect(
      parseTesseractResult(
        '  エラー: 失敗しました\nこんにちは  \n',
        'Warning: Invalid resolution 0 dpi.\n',
        0,
        null,
      ),
    ).toEqual({
      ok: true,
      text: 'エラー: 失敗しました\nこんにちは',
    });
  });

  it('maps empty or whitespace-only stdout on exit 0 to no-text', () => {
    expect(parseTesseractResult('', '', 0, null)).toEqual({ ok: false, reason: 'no-text' });
    expect(parseTesseractResult('  \n\t ', '', 0, null)).toEqual({ ok: false, reason: 'no-text' });
  });

  it('reports signals as a crash failure', () => {
    expect(parseTesseractResult('partial', '', null, 'SIGSEGV')).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'tesseract crashed (SIGSEGV)',
    });
  });

  it('formats non-zero stderr details and caps long output', () => {
    expect(
      parseTesseractResult(
        '',
        "Error opening data file jpn.traineddata\n\nFailed loading language 'jpn'\n",
        1,
        null,
      ),
    ).toEqual({
      ok: false,
      reason: 'failed',
      detail: "Error opening data file jpn.traineddata; Failed loading language 'jpn'",
    });
    const long = parseTesseractResult('', 'x'.repeat(400), 1, null);
    expect(long.ok).toBe(false);
    if (!long.ok) {
      expect(long.detail?.length).toBe(240);
      expect(long.detail?.endsWith('…')).toBe(true);
    }
  });

  it('falls back to exit code when stderr is empty', () => {
    expect(parseTesseractResult('', '', 42, null)).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'tesseract exited with code 42',
    });
  });
});

describe('tesseractOcr', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it('returns unavailable and caches the miss when tesseract is absent from PATH', async () => {
    const empty = await makeTempDir();
    process.env.PATH = empty;

    expect(await tesseractOcr()(png)).toEqual({
      ok: false,
      reason: 'unavailable',
      detail: TESSERACT_UNAVAILABLE_DETAIL,
    });

    // Adding a binary later keeps using the cached miss until resetTesseractCache runs.
    await writeFakeTesseract(empty, `process.stdout.write('should not run');`);
    expect(await tesseractOcr()(png)).toEqual({
      ok: false,
      reason: 'unavailable',
      detail: TESSERACT_UNAVAILABLE_DETAIL,
    });

    resetTesseractCache();
    expect(await tesseractOcr()(png)).toEqual({ ok: true, text: 'should not run' });
  });

  it('pipes image bytes via stdin and passes mapped language flags', async () => {
    const binDir = await makeTempDir();
    const record = join(binDir, 'call.json');
    await writeFakeTesseract(
      binDir,
      `
const fs = require('node:fs');
const chunks = [];
process.stdin.on('data', c => chunks.push(c));
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({
    argv: process.argv.slice(2),
    bytes: Array.from(Buffer.concat(chunks)),
  }));
  process.stderr.write('Estimating resolution as 156\\n');
  process.stdout.write(Buffer.from('Hello 世界'));
});`,
    );
    process.env.PATH = `${binDir}:${originalPath ?? ''}`;

    const out = await tesseractOcr(['en-US', 'ja-JP'])(png);
    expect(out).toEqual({ ok: true, text: 'Hello 世界' });
    const recorded = JSON.parse(await readFile(record, 'utf8'));
    expect(recorded.argv).toEqual(['stdin', 'stdout', '-l', 'eng+jpn']);
    expect(recorded.bytes).toEqual(Array.from(png));
  });

  it.each([
    ['a path', 'listpaths.png\n'],
    ['a path that starts like a GIF', 'GIF8.png\n/repo/other.png\n'],
  ])('refuses text holding %s before invoking tesseract', async (_name, content) => {
    const binDir = await makeTempDir();
    const marker = join(binDir, 'ran');
    await writeFakeTesseract(
      binDir,
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes');`,
    );
    process.env.PATH = `${binDir}${delimiter}${originalPath ?? ''}`;

    // Tesseract reads stdin that is not an image as a list of file paths to OCR.
    const text = new TextEncoder().encode(content);
    expect(await tesseractOcr()(text)).toEqual({
      ok: false,
      reason: 'failed',
      detail: TESSERACT_NOT_AN_IMAGE_DETAIL,
    });
    await expect(readFile(marker, 'utf8')).rejects.toThrow();
  });

  it('maps empty output and non-zero exit statuses from the process', async () => {
    const binDir = await makeTempDir();
    await writeFakeTesseract(
      binDir,
      `
process.stdin.resume();
process.stderr.write('Warning: Invalid resolution 0 dpi.\\n');
`,
    );
    process.env.PATH = `${binDir}:${originalPath ?? ''}`;
    expect(await tesseractOcr()(png)).toEqual({ ok: false, reason: 'no-text' });

    await writeFakeTesseract(
      binDir,
      `
process.stdin.resume();
process.stderr.write("Failed loading language 'jpn'\\n");
process.exit(1);
`,
    );
    expect(await tesseractOcr(['ja-JP'])(png)).toEqual({
      ok: false,
      reason: 'failed',
      detail: "Failed loading language 'jpn'",
    });
  });

  it('rejects unsupported language tags without invoking tesseract', async () => {
    const binDir = await makeTempDir();
    const marker = join(binDir, 'ran');
    await writeFakeTesseract(
      binDir,
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes');`,
    );
    process.env.PATH = `${binDir}:${originalPath ?? ''}`;

    const out = await tesseractOcr(['en-US', 'xx-YY'])(png);
    expect(out).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'unsupported OCR language tag for tesseract: xx-YY',
    });
    await expect(readFile(marker, 'utf8')).rejects.toThrow();
  });

  it('reports a spawn error other than ENOENT as failed without caching unavailable', async () => {
    const binDir = await makeTempDir();
    const bin = join(binDir, 'tesseract');
    await writeFile(bin, '#!/usr/bin/env node\n', 'utf8');
    await chmod(bin, 0o644);
    process.env.PATH = binDir;

    const first = await tesseractOcr()(png);
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.reason).toBe('failed');

    await writeFakeTesseract(binDir, `process.stdout.write('recovered');`);
    expect(await tesseractOcr()(png)).toEqual({ ok: true, text: 'recovered' });
  });

  it('reports a killed child signal as failed', async () => {
    const binDir = await makeTempDir();
    await writeFakeTesseract(binDir, `process.kill(process.pid, 'SIGTERM');`);
    process.env.PATH = `${binDir}:${originalPath ?? ''}`;

    expect(await tesseractOcr()(png)).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'tesseract crashed (SIGTERM)',
    });
  });

  it('times out a hung tesseract child', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const binDir = await makeTempDir();
    await writeFakeTesseract(binDir, `setInterval(() => {}, 1000);`);
    process.env.PATH = `${binDir}:${originalPath ?? ''}`;

    const pending = tesseractOcr()(png);
    await vi.advanceTimersByTimeAsync(TESSERACT_TIMEOUT_MS);
    expect(await pending).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'text recognition timed out',
    });
  });

  it('kills a running child when the caller cancels', async () => {
    const binDir = await makeTempDir();
    await writeFakeTesseract(binDir, `setInterval(() => {}, 1000);`);
    process.env.PATH = `${binDir}:${originalPath ?? ''}`;
    const cancel = new AbortController();
    const pending = tesseractOcr()(png, cancel.signal);
    cancel.abort();
    expect(await pending).toEqual({ ok: false, reason: 'failed', detail: 'cancelled' });
  });
});
