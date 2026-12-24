import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import stripAnsi from 'strip-ansi';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatRow, parseDebugArgs, runDebug, type DebugIo } from './command.js';
import type { LogSession } from './sessions.js';

describe('parseDebugArgs', () => {
  it('leaves other command lines alone', () => {
    expect(parseDebugArgs(['web'])).toBeNull();
    expect(parseDebugArgs([])).toBeNull();
  });

  it('reads an id and flags in any order, and refuses the rest', () => {
    expect(parseDebugArgs(['debug', '--raw', '0888d8'])).toMatchObject({ raw: true, id: '0888d8' });
    expect(() => parseDebugArgs(['debug', '--detach'])).toThrow('unexpected argument --detach');
    expect(() => parseDebugArgs(['debug', 'a', 'b'])).toThrow('unexpected argument b');
  });
});

describe('formatRow', () => {
  it('keeps a row on one line, with no escape sequence from the log', () => {
    const text = `Ran: printf '\x1b[2J' && ${'x'.repeat(200)}`;
    const drawn = formatRow({ level: 'call', round: 3, nested: false, text }, 60);
    expect(drawn).not.toContain('\x1b[2J');
    expect(stripAnsi(drawn)).toHaveLength(60);
    expect(stripAnsi(drawn)).toMatch(/^r3 {3}\S Ran: .*…$/);
  });
});

describe('runDebug', () => {
  let dir: string;
  let path: string;
  let out: string;
  let err: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reika-logview-'));
    path = join(dir, 'a.log');
    writeFileSync(path, '');
    out = '';
    err = '';
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const session = (id: string, over: Partial<LogSession> = {}): LogSession => ({
    id,
    stem: `2026-12-23T10-00-00-000Z-${id}`,
    path,
    startedAt: 0,
    size: 2048,
    folder: `~/${id}`,
    running: false,
    empty: false,
    pid: 1,
    ...over,
  });
  const io = (sessions: LogSession[], over: Partial<DebugIo> = {}): DebugIo => ({
    stdout: t => void (out += stripAnsi(t)),
    stderr: t => void (err += t),
    columns: () => 120,
    list: async () => sessions,
    ...over,
  });
  const args = { list: false, raw: false, help: false };
  const CALL = '[reika:debug] tool-call round=1 bash Ran: ls (3 bytes output)\n';

  it('prints a finished session and stops', async () => {
    writeFileSync(path, CALL);
    expect(await runDebug({ ...args, id: 'aaaaaa' }, io([session('aaaaaa')]))).toBe(0);
    expect(out).toContain('Ran: ls (3 bytes output)');
    expect(err).not.toContain('ended');
  });

  it('follows the running session, split writes included, until its process ends', async () => {
    const line = '[reika:debug] tool-call round=2 bash Ran: echo é (3 bytes output)\n';
    const bytes = Buffer.from(line);
    const cut = bytes.indexOf(0xc3) + 1; // inside the two-byte é
    const steps = [
      () => writeFileSync(path, bytes.subarray(0, cut)),
      () => appendFileSync(path, bytes.subarray(cut)),
      // Written just before the process ended.
      () => appendFileSync(path, CALL),
    ];
    const code = await runDebug(
      args,
      io([session('aaaaaa', { running: true }), session('bbbbbb')], {
        alive: () => steps.length > 0,
        wait: async () => steps.shift()?.(),
      }),
    );
    expect(code).toBe(0);
    expect(out.match(/Ran: .*/g)).toEqual([
      'Ran: echo é (3 bytes output)',
      'Ran: ls (3 bytes output)',
    ]);
    expect(err).toContain('The session ended.');
  });

  it('prints the log itself under --raw, without the frame lines', async () => {
    writeFileSync(path, `${CALL}stream-frame gap=33 cost=1 lag=0 chars=2\n  a second line\n`);
    await runDebug({ ...args, raw: true, id: 'aaaaaa' }, io([session('aaaaaa')]));
    expect(out).toBe(`${CALL}  a second line\n`);
  });

  it('asks which one when several are running, and needs an id with no terminal', async () => {
    const two = [session('aaaaaa', { running: true }), session('bbbbbb', { running: true })];
    let asked = '';
    const ask = async (q: string): Promise<string> => {
      asked = q;
      return '2';
    };
    expect(await runDebug(args, io(two, { ask, alive: () => false }))).toBe(0);
    expect(asked).toContain('~/aaaaaa');
    expect(err).toContain('~/bbbbbb');
    expect(await runDebug(args, io(two))).toBe(1);
    expect(err).toContain('2 sessions are running');
  });

  it('says how to start one when none is running, and names the last that did anything', async () => {
    const sessions = [session('aaaaaa', { empty: true }), session('bbbbbb')];
    expect(await runDebug(args, io(sessions))).toBe(1);
    expect(err).toContain('REIKA_DEBUG=1 reika');
    expect(err).toContain('reika debug bbbbbb');
  });

  it('lists sessions, leaving out finished ones that never ran a round', async () => {
    const sessions = [
      session('aaaaaa', { empty: true }),
      session('bbbbbb', { empty: true, running: true }),
      session('cccccc', { folder: undefined }),
    ];
    await runDebug({ ...args, list: true }, io(sessions));
    expect(out).not.toContain('aaaaaa');
    expect(out).toMatch(/bbbbbb {2}running/);
    expect(out).toContain('(folder not recorded)');
  });

  it('refuses an unknown id', async () => {
    expect(await runDebug({ ...args, id: 'zzz' }, io([session('aaaaaa')]))).toBe(1);
    expect(err).toContain('no debug log for "zzz"');
  });
});
