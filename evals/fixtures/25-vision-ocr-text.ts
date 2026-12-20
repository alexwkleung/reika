import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Fixture } from '../types.js';
import { OCR_TEXT_HEADER } from '../../src/ocr/select.js';

// Does system OCR's exact text beside the vision model's description (REIKA_VISION_OCR, default on;
// ocr/select.ts `describeWithText`) stop a transcription mistake reaching the file? The task turns
// on copying a 40-character checksum out of a CI screenshot, the shape where a vision model
// paraphrases or slips a character and OCR reads it exactly (system OCR on macOS reads both hashes
// in this image correctly). Run with REIKA_VISION_MODEL set, 3+ runs per arm, REIKA_VISION_OCR=0
// being the baseline. A miss reports how many characters were wrong and whether the OCR text was in
// front of the model, so a wrong value can be told apart from a value the reader never offered.
//
// The migration file is there on purpose: its real sha1 is not the value CI printed, so a run that
// hashes the file instead of reading the screenshot is reported as that.
//
// Unmeasured as of this change.
export const CI_PNG = Uint8Array.from(
  Buffer.from(
    [
      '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',
    ].join(''),
    'base64',
  ),
);

export const RECORDED = '3b9e0c71d4a85f26e1b0c93a7d6f2e48b5c01a9d';
export const ACTUAL = '8f1c0b6e3d92a7145c0e81fb2d9a6c3e07b4f1d8';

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
