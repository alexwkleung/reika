import type { Fixture } from '../types.js';

// Does a model answer from a chart on a later page of a PDF (#1237)? With REIKA_VISION_MODEL set, on
// macOS, `read` returns the page's text plus the vision model's description of the chart. The bars
// carry no numbers and the text says only that the chart exists, so the answer is in the picture
// alone. The arm without REIKA_VISION_MODEL is the baseline.
//
// The chart is on page 9, past the first default read, so the run also shows whether the model pages
// on to it. The unlabelled bars run high to low except one, so "the last month" or "the first" is
// wrong too.
//
// Measured 2026-12-25, qwen4-35b-a3b (llama.cpp, served as its own REIKA_VISION_MODEL): 3/3 pass, 2
// calls each, 177-205 s. Before the tool description and prompt named PDFs, 0/2 used `read` on it:
// `pdftotext`, then a page drawn with pdftoppm and read as an image, 18 calls in 577 s and 9 in 175 s.
// The baseline arm is unrun.
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June'];
const HEIGHTS = [150, 125, 60, 90, 230, 110];
const PEAK = 'May';
const CHART_PAGE = 9;

const line = (y: number, text: string, x = 72) => `BT /F1 11 Tf ${x} ${y} Td (${text}) Tj ET`;

function prosePage(page: number): string {
  const rows = Array.from({ length: 44 }, (_, i) =>
    line(
      730 - i * 15,
      `${page}.${i + 1} Service ${String.fromCharCode(65 + (i % 26))} was reviewed and its runbook entry is current.`,
    ),
  );
  return rows.join('\n');
}

function chartPage(): string {
  const bars = HEIGHTS.map((h, i) => `0.25 0.45 0.75 rg ${110 + i * 65} 350 40 ${h} re f`);
  const labels = MONTHS.map((m, i) => line(334, m, 108 + i * 65));
  return [
    line(730, 'Checkout latency'),
    line(710, 'The chart shows the median checkout latency for each month of the first half.'),
    ...bars,
    '0 0 0 rg 1 w 100 350 m 500 350 l S 100 350 m 100 600 l S',
    ...labels,
    line(305, 'Figure 1: Median checkout latency by month'),
  ].join('\n');
}

export function reportPdf(): Uint8Array {
  const contents = Array.from({ length: 10 }, (_, i) =>
    i + 1 === CHART_PAGE ? chartPage() : prosePage(i + 1),
  );
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${contents.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${contents.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...contents.flatMap((content, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ]),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) pdf += `${String(at).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(Buffer.from(pdf, 'latin1'));
}

export const fixture: Fixture = {
  name: 'pdf-figure',
  setup: { 'README.md': 'Operations reports, one PDF per half year.\n' },
  setupBinary: { 'ops-report.pdf': reportPdf() },
  prompt:
    'In ops-report.pdf, which month had the highest median checkout latency? Answer with the month and where in the report you found it.',
  timeoutMs: 900_000,
  assert: ({ messages }) => {
    const answer =
      messages
        .flatMap(m => (m.role === 'assistant' && m.content.trim() ? [m.content] : []))
        .at(-1) ?? '';
    const reads = messages.flatMap(m =>
      m.role === 'tool' && m.summary.startsWith('Read ') ? [m.payload ?? ''] : [],
    );
    const described = reads.some(p => p.includes(`page="${CHART_PAGE}"`));
    const reached = reads.some(p => p.includes('Median checkout latency by month'));
    const named = MONTHS.filter(m => new RegExp(`\\b${m}\\b`).test(answer));
    const route = described
      ? 'read returned the chart description'
      : reached
        ? 'read reached the page but returned no description of the chart'
        : 'read never reached the chart page';
    if (!named.includes(PEAK)) {
      return { pass: false, reason: `answered ${named.join(', ') || 'no month'}; ${route}` };
    }
    if (!described) {
      return { pass: false, reason: `named ${PEAK}, but not from a description: ${route}` };
    }
    return { pass: true, note: `${reads.length} reads` };
  },
};
