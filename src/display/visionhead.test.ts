import { describe, expect, it } from 'vitest';
import {
  VISION_CUT,
  VISION_HEAD_CHARS,
  VISION_HEAD_TOTAL_CHARS,
  visionHead,
} from './visionhead.js';

describe('visionHead', () => {
  it('labels each description, one line each, with nothing cut', () => {
    const head = visionHead([
      { label: 'Page 9', text: 'Bar chart of median checkout latency.' },
      { label: 'Page 10', text: 'Diagram: client → server → store.' },
    ]);
    expect(head).toEqual({
      text: 'Page 9: Bar chart of median checkout latency.\nPage 10: Diagram: client → server → store.',
      truncated: false,
    });
  });

  it('draws an unlabelled note as its own text, for a read of one image', () => {
    expect(visionHead([{ text: 'A red error banner: "build failed".' }])).toEqual({
      text: 'A red error banner: "build failed".',
      truncated: false,
    });
  });

  // The model writes prose with blank lines and a ragged wrap; the preview is one wrapped row.
  it('flattens the model’s own line breaks', () => {
    expect(
      visionHead([{ label: 'Page 2', text: '  A chart.\n\n  May is\n  tallest.  ' }]).text,
    ).toBe('Page 2: A chart. May is tallest.');
  });

  it('cuts a long description at a word boundary with a marker', () => {
    const text = 'latency '.repeat(100);
    const head = visionHead([{ label: 'Page 1', text }]);
    expect(head.truncated).toBe(true);
    const [line] = head.text.split('\n');
    expect(line!.endsWith(VISION_CUT)).toBe(true);
    expect(line!.length).toBeLessThanOrEqual(VISION_HEAD_CHARS + 1);
    expect(line).toMatch(/latency…$/);
  });

  it('cuts a description with no space to cut at hard, rather than keeping almost nothing', () => {
    const head = visionHead([{ text: '/a '.concat('b'.repeat(400)) }]);
    expect(head.truncated).toBe(true);
    expect(head.text.length).toBeGreaterThan(VISION_HEAD_CHARS - 1);
    expect(head.text.endsWith(VISION_CUT)).toBe(true);
  });

  // A read that returns pages described earlier in the session can carry any number of them.
  it('holds the total, and counts the descriptions it left out', () => {
    const notes = Array.from({ length: 10 }, (_, i) => ({
      label: `Page ${i + 1}`,
      text: `chart ${i + 1} `.repeat(20),
    }));
    const head = visionHead(notes);
    expect(head.truncated).toBe(true);
    const lines = head.text.split('\n');
    const shown = lines.length - 1;
    expect(shown).toBeLessThan(notes.length);
    expect(lines.at(-1)).toBe(`…(${notes.length - shown} more described)`);
    const body = lines.slice(0, -1).join('\n');
    expect(body.length).toBeLessThanOrEqual(VISION_HEAD_TOTAL_CHARS + 2);
  });

  it('claims nothing when there is no description to show', () => {
    expect(visionHead([])).toEqual({ text: '', truncated: false });
    // A page the model answered with no figure keeps its place nowhere in the preview.
    expect(visionHead([{ label: 'Page 3', text: '  ' }])).toEqual({ text: '', truncated: false });
  });
});
