import { execFile } from 'node:child_process';
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pidAlive, SESSION_LOG_RE } from '../debug.js';

// Which debug logs there are, and which belong to a reika still running (#1343).
export type LogSession = {
  id: string;
  stem: string;
  path: string;
  startedAt: number;
  size: number;
  folder?: string;
  running: boolean;
  // Opened and closed without a prompt, which is about half of all logs.
  empty: boolean;
  pid?: number;
};

const HEADER_RE = /^\[reika:debug\] session pid=(\d+) version=\S+(?: cwd=(.*))?$/;
// A session's first round comes within its first few lines.
const HEAD_BYTES = 16 * 1024;
// `ps` prints whole seconds.
const START_SLACK_MS = 2000;

export function parseHeader(line: string): { pid?: number; folder?: string } {
  const m = HEADER_RE.exec(line);
  return m ? { pid: Number(m[1]), folder: m[2] } : {};
}

// The stem is an ISO time with `:` and `.` swapped for `-`, then a random tail.
export function stemStartedAt(stem: string): number {
  const m = /^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z/.exec(stem);
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : NaN;
}

// `ps` etime: [[dd-]hh:]mm:ss.
export function parseElapsedMs(etime: string): number {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!m) return NaN;
  const [d, h, min, s] = m.slice(1).map(v => Number(v ?? 0));
  return (((d! * 24 + h!) * 60 + min!) * 60 + s!) * 1000;
}

function psElapsed(pids: number[]): Promise<string> {
  return new Promise(resolve => {
    execFile('ps', ['-o', 'pid=,etime=', '-p', pids.join(',')], (_err, out) => resolve(out ?? ''));
  });
}

async function readHead(path: string): Promise<string> {
  const fh = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await fh.close();
  }
}

// Newest first. Logs outlive their process by weeks and pids are reused, so a live pid is not
// enough: its process must also have started before the log did. With no `ps` (Windows) the pid alone
// decides.
export async function listLogSessions(
  dir: string,
  elapsedOf: (pids: number[]) => Promise<string> = psElapsed,
  now: number = Date.now(),
): Promise<LogSession[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const sessions: LogSession[] = [];
  for (const name of names.filter(n => SESSION_LOG_RE.test(n))) {
    const path = join(dir, name);
    const stem = name.slice(0, -'.log'.length);
    try {
      const { size } = await stat(path);
      const head = await readHead(path);
      const header = parseHeader(head.split('\n', 1)[0]!);
      const empty = size <= HEAD_BYTES && !head.includes('[reika:debug] round=');
      const running = header.pid !== undefined && pidAlive(header.pid);
      const id = stem.slice(stem.lastIndexOf('-') + 1);
      sessions.push({
        id,
        stem,
        path,
        startedAt: stemStartedAt(stem),
        size,
        ...header,
        running,
        empty,
      });
    } catch {
      // Swept since the listing.
    }
  }
  const alive = sessions.filter(s => s.running);
  if (alive.length > 0) {
    const started = new Map<number, number>();
    for (const line of (await elapsedOf([...new Set(alive.map(s => s.pid!))])).split('\n')) {
      const [pid, etime] = line.trim().split(/\s+/);
      if (pid && etime) started.set(Number(pid), now - parseElapsedMs(etime));
    }
    for (const s of alive) {
      const processStart = started.get(s.pid!);
      if (processStart !== undefined) s.running = processStart <= s.startedAt + START_SLACK_MS;
    }
  }
  return sessions.sort((a, b) => b.startedAt - a.startedAt);
}
