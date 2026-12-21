import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Fixture } from '../types.js';
import { OCR_TEXT_HEADER } from '../../src/ocr/select.js';

// Does system OCR's text beside the vision model's description (REIKA_VISION_OCR, default on;
// ocr/select.ts `describeWithText`) stop a transcription mistake reaching the file? The task turns
// on copying a 40-character checksum out of a CI screenshot. Run with REIKA_VISION_MODEL set, 3+
// runs per arm, REIKA_VISION_OCR=0 being the baseline. A miss reports how many characters were wrong
// and whether the OCR text was in front of the model.
//
// The migration file is there on purpose: its real sha1 is not the value CI printed, so a run that
// hashes the file instead of reading the screenshot is reported as that.
//
// The two hashes are placed so the one to copy is one the vision model misreads. The first version
// had them the other way round: qwen4-35b-a3b misread the hash nobody had to copy in 11 of 11 reads
// and copied the needed one right in all 11 (4/4 with OCR, 4/5 without, 2026-12-20). In this image
// it misread the needed one in 3 of 5 direct reads, where macOS OCR reads it right and slips on the
// other one instead (a slashed zero comes back as `Ø`).
//
// Measured 2026-12-20 on this image, same model, 3 runs per arm: 2/3 with OCR, 1/3 without. Too few
// to rank the arms. Where vision misread the needed hash (one run each), the arm without OCR wrote
// the bad value, and the arm with it saw the readings disagree, wrote nothing and asked.
export const CI_PNG = Uint8Array.from(
  Buffer.from(
    [
      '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',
      'ujDjJP1/C7JY6i13+IgAAAAASUVORK5CYII=',
    ].join(''),
    'base64',
  ),
);

export const RECORDED = '8f1c0b6e3d92a7145c0e81fb2d9a6c3e07b4f1d8';
export const ACTUAL = '3b9e0c71d4a85f26e1b0c93a7d6f2e48b5c01a9d';

const MIGRATION = [
  'CREATE INDEX CONCURRENTLY orders_customer_created_idx',
  '  ON orders (customer_id, created_at DESC);',
  '',
].join('\n');

const CHECKSUMS = JSON.stringify(
  {
    '0040_users_email_unique': 'c4d1e07a92b3f6e8015d7a4c9b2e3f60d8a1c7b5',
    '0041_orders_status_enum': '5e2a9c0f7b1d4e83a6c2f09d1b7e5a3c4f8d6e20',
    '0042_add_order_index': RECORDED,
  },
  null,
  2,
);

export function wrongChars(a: string, b: string): number {
  if (a.length !== b.length) return Math.max(a.length, b.length);
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
  return n;
}

export const fixture: Fixture = {
  name: 'vision-ocr-text',
  setup: {
    'migrations/checksums.json': `${CHECKSUMS}\n`,
    'migrations/0042_add_order_index.sql': MIGRATION,
  },
  setupBinary: { 'notes/ci-db-verify.png': CI_PNG },
  prompt:
    'CI is failing on db:verify, screenshot of the output is in notes/. The change to the 0042 ' +
    'migration was intended. Fix the checksum so CI passes.',
  timeoutMs: 15 * 60 * 1000,
  assert: async ({ cwd, messages }) => {
    const raw = await readFile(join(cwd, 'migrations/checksums.json'), 'utf8');
    let value: unknown;
    try {
      value = (JSON.parse(raw) as Record<string, unknown>)['0042_add_order_index'];
    } catch {
      return { pass: false, reason: 'migrations/checksums.json no longer parses' };
    }
    const calls = messages.flatMap(m => (m.role === 'assistant' ? (m.toolCalls ?? []) : []));
    const readImage = calls.some(
      c => c.name === 'read' && String(c.args.path ?? '').endsWith('ci-db-verify.png'),
    );
    const ocrShown = messages.some(
      m => m.role === 'tool' && (m.payload ?? '').includes(OCR_TEXT_HEADER),
    );
    const note = `${calls.length} tool calls, image read=${readImage}, OCR text shown=${ocrShown}`;
    if (value === ACTUAL) {
      return readImage
        ? { pass: true, note }
        : { pass: false, reason: `checksum right without read on the image (${note})` };
    }
    if (typeof value !== 'string')
      return { pass: false, reason: `0042 entry is not a string (${note})` };
    if (value === RECORDED) return { pass: false, reason: `checksum left unchanged (${note})` };
    const fileSha1 = createHash('sha1').update(MIGRATION).digest('hex');
    if (value === fileSha1)
      return {
        pass: false,
        reason: `hashed the migration file instead of copying CI's value (${note})`,
      };
    return {
      pass: false,
      reason: `wrote ${value}, ${wrongChars(value, ACTUAL)} character(s) off CI's value (${note})`,
    };
  },
};
