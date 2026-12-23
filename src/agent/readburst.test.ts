import { afterEach, describe, expect, it } from 'vitest';
import {
  READ_BURST_EDIT_NOTE,
  liveRepeatNote,
  loopingRegionsLabel,
  readBurstEnabled,
  refusesInspectionCall,
} from './readburst.js';

const cwd = '/repo';
const saved = process.env.REIKA_READ_BURST;
afterEach(() => {
  if (saved === undefined) delete process.env.REIKA_READ_BURST;
  else process.env.REIKA_READ_BURST = saved;
});

describe('readBurstEnabled', () => {
  it('is off unless the flag is exactly 1', () => {
    delete process.env.REIKA_READ_BURST;
    expect(readBurstEnabled()).toBe(false);
    process.env.REIKA_READ_BURST = '0';
    expect(readBurstEnabled()).toBe(false);
    process.env.REIKA_READ_BURST = '1';
    expect(readBurstEnabled()).toBe(true);
  });
});

describe('refusesInspectionCall', () => {
  const looping = [{ path: 'src/a.ts', offset: 40, repeats: 2 }];
  const base = { cwd, looping, depthPaths: new Set<string>() };

  it('pauses the read at the repeated region, not the same file at another offset', () => {
    expect(
      refusesInspectionCall({ ...base, name: 'read', args: { path: 'src/a.ts', offset: 40 } }),
    ).toBe(true);
    // Different offset in the same file is the next read of the burst (qwen4 read 270 after 255).
    expect(
      refusesInspectionCall({ ...base, name: 'read', args: { path: 'src/a.ts', offset: 270 } }),
    ).toBe(false);
    expect(
      refusesInspectionCall({ ...base, name: 'read', args: { path: 'src/b.ts', offset: 40 } }),
    ).toBe(false);
  });

  it('refuses every slice of a file-level coverage-depth loop', () => {
    expect(
      refusesInspectionCall({
        cwd,
        looping: [],
        depthPaths: new Set(['src/big.ts']),
        name: 'read',
        args: { path: 'src/big.ts', offset: 300 },
      }),
    ).toBe(true);
    expect(
      refusesInspectionCall({
        cwd,
        looping: [],
        depthPaths: new Set(['src/big.ts']),
        name: 'read',
        args: { path: 'src/other.ts', offset: 1 },
      }),
    ).toBe(false);
  });

  it('refuses shell inspection only when it names the looping file', () => {
    expect(
      refusesInspectionCall({ ...base, name: 'bash', args: { command: 'cat src/a.ts | head' } }),
    ).toBe(true);
    expect(
      refusesInspectionCall({ ...base, name: 'bash', args: { command: 'cat src/b.ts | head' } }),
    ).toBe(false);
  });

  it('refuses grep only when it targets the looping path; glob and list stay open', () => {
    expect(
      refusesInspectionCall({ ...base, name: 'grep', args: { pattern: 'x', path: 'src/a.ts' } }),
    ).toBe(true);
    expect(
      refusesInspectionCall({ ...base, name: 'grep', args: { pattern: 'x', path: 'src/b.ts' } }),
    ).toBe(false);
    expect(refusesInspectionCall({ ...base, name: 'grep', args: { pattern: 'x' } })).toBe(false);
    expect(refusesInspectionCall({ ...base, name: 'glob', args: { pattern: 'src/**/*.ts' } })).toBe(
      false,
    );
    expect(refusesInspectionCall({ ...base, name: 'list', args: { path: 'src' } })).toBe(false);
  });

  it('keeps the whole inspection set paused when no region is named (a reasoning loop)', () => {
    const none = { cwd, looping: [], depthPaths: new Set<string>() };
    expect(refusesInspectionCall({ ...none, name: 'read', args: { path: 'src/a.ts' } })).toBe(true);
    expect(refusesInspectionCall({ ...none, name: 'grep', args: { pattern: 'x' } })).toBe(true);
    expect(refusesInspectionCall({ ...none, name: 'list', args: {} })).toBe(true);
  });
});

describe('read burst wording', () => {
  it('names the looping regions like the ledger does', () => {
    expect(loopingRegionsLabel([{ path: 'src/a.ts', offset: 1, repeats: 2 }])).toBe('src/a.ts');
    expect(loopingRegionsLabel([{ path: 'src/a.ts', offset: 40, repeats: 2 }])).toBe(
      'src/a.ts:L40',
    );
  });

  it('steers a live repeat to the edit rather than to another page', () => {
    const note = liveRepeatNote(2, 'Read src/a.ts lines 40-90');
    expect(note).toContain('still in your context');
    expect(note).toContain('they were not dropped');
    expect(note).toContain('make the edit those lines are for now');
    expect(note).not.toContain('page to a different part');
  });

  it('says a let-through read was not the repeat and points at its edit', () => {
    expect(READ_BURST_EDIT_NOTE).toContain('not the region that repeated');
    expect(READ_BURST_EDIT_NOTE).toContain('Make the edit');
  });
});
