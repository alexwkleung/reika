import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseWorkerResult, resetSystemOcrCache, systemOcr } from './system.js';
import { TESSERACT_UNAVAILABLE_DETAIL } from './tesseract.js';

describe('parseWorkerResult', () => {
  it('returns the recognized text, trimmed', () => {
    expect(parseWorkerResult('{"text":"  TypeError: boom\\n"}', 0, null)).toEqual({
      ok: true,
      text: 'TypeError: boom',
    });
  });

  it('maps an all-whitespace result to no-text', () => {
    expect(parseWorkerResult('{"text":"   \\n "}', 0, null)).toEqual({
      ok: false,
      reason: 'no-text',
    });
  });

  it('maps the worker\'s "unavailable" envelope to unavailable', () => {
    // The platform has no prebuilt binary — the child could not require the module.
    expect(parseWorkerResult('{"error":"unavailable"}', 0, null)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('maps a "No text recognized" throw to no-text, not a failure', () => {
    expect(parseWorkerResult('{"error":"No text recognized"}', 0, null)).toEqual({
      ok: false,
      reason: 'no-text',
    });
  });

  it('reports any other recognizer error with its detail', () => {
    expect(parseWorkerResult('{"error":"image decode failed"}', 0, null)).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'image decode failed',
    });
  });

  it('names the signal when the recognizer crashes', () => {
    // The whole reason recognition runs out of process: this used to kill the TUI.
    const out = parseWorkerResult('', null, 'SIGBUS');
    expect(out).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'the system text recognizer crashed (SIGBUS)',
    });
  });

  it('still reports a crash when the child died mid-write', () => {
    // Partial JSON must not be mistaken for a recognizer error message.
    const out = parseWorkerResult('{"text":"half', null, 'SIGILL');
    expect(out).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'the system text recognizer crashed (SIGILL)',
    });
  });

  it('falls back to the exit code when there is nothing else to report', () => {
    expect(parseWorkerResult('', 7, null)).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'text recognition exited with code 7',
    });
  });

  it('does not treat unparseable output as success', () => {
    const out = parseWorkerResult('not json at all', 0, null);
    expect(out.ok).toBe(false);
  });
});

describe('systemOcr platform dispatch', () => {
  const originalPath = process.env.PATH;
  const tempDirs: string[] = [];
  // A sniffable image: this test is about platform dispatch and the binary, not the bytes.
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env.PATH = originalPath;
    resetSystemOcrCache();
    await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
  });

  it('uses tesseract on Linux and reports unavailable when missing', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const dir = await mkdtemp(join(tmpdir(), 'reika-sys-ocr-'));
    tempDirs.push(dir);
    process.env.PATH = dir;
    resetSystemOcrCache();

    expect(await systemOcr()(png)).toEqual({
      ok: false,
      reason: 'unavailable',
      detail: TESSERACT_UNAVAILABLE_DETAIL,
    });

    const script = join(dir, 'tesseract.cjs');
    const bin = join(dir, 'tesseract');
    await writeFile(script, `process.stdout.write('linux text');\n`, 'utf8');
    await writeFile(
      bin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
      'utf8',
    );
    await chmod(bin, 0o755);
    resetSystemOcrCache();

    expect(await systemOcr(['en-US'])(png)).toEqual({
      ok: true,
      text: 'linux text',
    });
  });

  it('does not route non-Linux platforms to tesseract', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('freebsd');
    const dir = await mkdtemp(join(tmpdir(), 'reika-sys-ocr-'));
    tempDirs.push(dir);
    const marker = join(dir, 'ran');
    const script = join(dir, 'tesseract.cjs');
    const bin = join(dir, 'tesseract');
    await writeFile(
      script,
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes');\nprocess.stdout.write('should not run');\n`,
      'utf8',
    );
    await writeFile(
      bin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
      'utf8',
    );
    await chmod(bin, 0o755);
    process.env.PATH = dir;
    resetSystemOcrCache();

    const out = await systemOcr()(new Uint8Array([1, 2, 3]));
    expect(out).not.toEqual({ ok: true, text: 'should not run' });
    await expect(readFile(marker, 'utf8')).rejects.toThrow();
  });
});
