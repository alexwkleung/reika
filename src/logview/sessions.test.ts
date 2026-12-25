import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listLogSessions, parseElapsedMs, parseHeader, stemStartedAt } from './sessions.js';

describe('parseHeader', () => {
  it('reads the pid and a folder with spaces', () => {
    const line = '[reika:debug] session pid=42 version=0.20.0 cwd=~/My Code/app';
    expect(parseHeader(line)).toEqual({ pid: 42, folder: '~/My Code/app' });
  });

  it('reads a log from before the folder was recorded', () => {
    expect(parseHeader('[reika:debug] session pid=42 version=0.19.0')).toEqual({ pid: 42 });
    expect(parseHeader('x')).toEqual({});
  });
});

it('parses the times it compares', () => {
  expect(stemStartedAt('2026-12-23T22-55-33-043Z-0888d8')).toBe(
    Date.parse('2026-12-23T22:55:33.043Z'),
  );
  expect(parseElapsedMs('05:09')).toBe(309_000);
  expect(parseElapsedMs('1-02:03:04')).toBe(93_784_000);
  expect(parseElapsedMs('?')).toBeNaN();
});

describe('listLogSessions', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reika-logview-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const ROUND = '[reika:debug] round=0 mode=agent\n';
  const log = (stem: string, pid: number, body = ROUND): void =>
    writeFileSync(
      join(dir, `${stem}.log`),
      `[reika:debug] session pid=${pid} version=0 cwd=/repo\n${body}`,
    );
  // Past any default pid_max.
  const DEAD_PID = 2 ** 22 + 12345;
  const NOW = Date.parse('2026-12-23T12:00:00Z');

  it('does not take a reused pid for the session that once had it', async () => {
    log('2026-12-20T10-00-00-000Z-aaaaaa', process.pid);
    log('2026-12-23T11-00-01-000Z-bbbbbb', process.pid);
    log('2026-12-23T11-30-00-000Z-cccccc', DEAD_PID);
    // The process holding this pid started an hour ago, after the first log.
    const sessions = await listLogSessions(dir, async () => ` ${process.pid} 01:00:00\n`, NOW);
    expect(sessions.map(s => [s.id, s.running])).toEqual([
      ['cccccc', false],
      ['bbbbbb', true],
      ['aaaaaa', false],
    ]);
  });

  it('falls back to the pid alone when ps says nothing', async () => {
    log('2026-12-20T10-00-00-000Z-aaaaaa', process.pid);
    expect((await listLogSessions(dir, async () => '', NOW))[0]!.running).toBe(true);
  });

  it('marks a session that never ran a round, and ignores other files', async () => {
    log('2026-12-20T10-00-00-000Z-aaaaaa', DEAD_PID, '[reika:debug] flags version=0\n');
    log('2026-12-20T11-00-00-000Z-bbbbbb', DEAD_PID);
    writeFileSync(join(dir, 'notes.log'), 'x');
    const sessions = await listLogSessions(dir, async () => '', NOW);
    expect(sessions.map(s => [s.id, s.empty])).toEqual([
      ['bbbbbb', false],
      ['aaaaaa', true],
    ]);
  });

  it('is empty when there is no log directory', async () => {
    expect(await listLogSessions(join(dir, 'none'))).toEqual([]);
  });
});
