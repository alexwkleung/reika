import { describe, expect, it } from 'vitest';
import { ACTUAL, RECORDED, wrongChars } from './25-vision-ocr-text.js';

describe('vision-ocr-text fixture', () => {
  it('pins two distinct 40-char hex checksums', () => {
    for (const h of [ACTUAL, RECORDED]) expect(h).toMatch(/^[0-9a-f]{40}$/);
    expect(ACTUAL).not.toBe(RECORDED);
  });

  it('counts wrong characters, and a length mismatch as all wrong', () => {
    expect(wrongChars(ACTUAL, ACTUAL)).toBe(0);
    expect(wrongChars(ACTUAL, ACTUAL.replace('71d4', '7ld4'))).toBe(1);
    expect(wrongChars(ACTUAL, ACTUAL.slice(1))).toBe(40);
  });
});
