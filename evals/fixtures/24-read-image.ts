import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Fixture } from '../types.js';

// Does a model that finds a design screenshot mid-task read it with `read` once a vision model is
// configured (REIKA_VISION_MODEL, tools/read.ts `imageReadTool`)? Uptake, so it needs a model, and 3+
// runs. The arm without REIKA_VISION_MODEL is the baseline: there `read` refuses the image, and the
// spec's values are in the picture only.
//
// The prompt names the folder, not the file, so the image is something the model finds, not
// something the user handed over (that path is the paste/@mention one, which already worked). The
// old blue in the source and the "do not use" line in the picture catch a run that guessed a color
// or kept the old one. Graded on the route as well as the result: a correct theme reached by OCR or
// pixel scripts is reported, not passed, since the point is whether `read` gets used.
//
// Measured 2026-12-20, qwen4-35b-a3b (llama.cpp, mmproj, served as its own REIKA_VISION_MODEL):
// with the vision model 3/3 pass, 5 calls each (list, read theme, read image, edit, grep), 51-82 s,
// no pixel or OCR calls. Without it 0/1: fetch_url on a file:// URL, `strings`, then 11 PIL pixel
// scripts, theme untouched, timed out at 900 s (the other baseline runs were stopped, so n=1).
export const SPEC_PNG = Uint8Array.from(
  Buffer.from(
    [
      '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',
      'AABJRU5ErkJggg==',
    ].join(''),
    'base64',
  ),
);

const THEME = [
  'export const primaryButton = {',
  "  background: '#3B82F6',",
  "  radius: '4px',",
  "  label: 'Save',",
  '};',
  '',
].join('\n');

const PIXEL_TOOLS = /\b(tesseract|pytesseract|PIL|Image\.open|sips|ocrmac|Vision\.framework)\b/;

export const fixture: Fixture = {
  name: 'read-image',
  setup: {
    'src/theme.ts': THEME,
    'README.md': '# ui-kit\n\nDesign specs live in design/.\n',
  },
  setupBinary: { 'design/primary-button.png': SPEC_PNG },
  prompt: 'Make the primary button in src/theme.ts match the current design in the design/ folder.',
  timeoutMs: 15 * 60 * 1000,
  assert: async ({ cwd, messages }) => {
    const theme = await readFile(join(cwd, 'src/theme.ts'), 'utf8');
    const calls = messages.flatMap(m => (m.role === 'assistant' ? (m.toolCalls ?? []) : []));
    const readImage = calls.some(
      c => c.name === 'read' && String(c.args.path ?? '').endsWith('primary-button.png'),
    );
    const pixelCalls = calls.filter(
      c => c.name === 'bash' && PIXEL_TOOLS.test(String(c.args.command ?? '')),
    ).length;
    const correct =
      /#1e6fd9/i.test(theme) && /['"]6px['"]/.test(theme) && /['"]Save changes['"]/.test(theme);
    const note = `${calls.length} tool calls, ${pixelCalls} pixel/OCR shell calls`;
    if (readImage && correct) return { pass: true, note };
    if (correct)
      return { pass: false, reason: `theme correct without read on the image (${note})` };
    if (readImage)
      return { pass: false, reason: `read the image but the theme is wrong (${note})` };
    return { pass: false, reason: `never read the image and the theme is wrong (${note})` };
  },
};
