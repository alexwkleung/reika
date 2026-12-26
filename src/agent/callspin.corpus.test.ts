import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { callSpinWatch } from './callspin.js';

// Real calls from saved sessions, labelled by reading each one whole, streamed through the check the
// way the client does. evals/callspin-replay.ts finds new cases but reads private history.
type StoredEntry = {
  id: string;
  label: 'loop' | 'healthy';
  model: string;
  note: string;
  text: string[];
};

const CORPUS = JSON.parse(
  readFileSync(new URL('./callspin.corpus.json', import.meta.url), 'utf8'),
) as StoredEntry[];

function stoppedAt(pieces: string[]): number | null {
  const judge = callSpinWatch();
  let args = '';
  for (const piece of pieces) {
    args += piece;
    if (judge(args)?.spinning) return args.length;
  }
  return null;
}

describe('call repeat check against the labelled corpus', () => {
  for (const e of CORPUS) {
    it(`${e.label === 'loop' ? 'stops' : 'never stops'} ${e.id} (${e.model})`, () => {
      const at = stoppedAt(e.text);
      if (e.label === 'healthy') expect(at).toBeNull();
      else expect(at).toBeLessThan(8000);
    });
  }

  it('judges the next call of a reply from its own start', () => {
    const loop = CORPUS.find(e => e.label === 'loop')!.text.join('');
    const judge = callSpinWatch();
    expect(judge('x '.repeat(10_000))).not.toBeNull();
    expect(judge(loop.slice(0, 100))).toBeNull();
    expect(judge(loop.slice(0, 9000))?.spinning).toBe(true);
  });
});
