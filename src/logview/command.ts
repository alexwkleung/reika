import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { debugLogDir, pidAlive } from '../debug.js';
import { glyphs } from '../ui/glyphs.js';
import { sanitizeTerminalText } from '../ui/termtext.js';
import { theme, themeChalk } from '../ui/theme.js';
import { createLogReader, type LogRow, type RowLevel } from './rounds.js';
import { listLogSessions, type LogSession } from './sessions.js';

// `reika debug` (#1343): a session's debug log, read from another terminal. It only ever reads the
// file, so it cannot slow down or break the session it is watching. Ink-free, and needs no config.

export type DebugArgs = { list: boolean; raw: boolean; help: boolean; id?: string };

export const DEBUG_USAGE = `usage: reika debug [<id>] [--raw]    follow a session's debug log, round by round
       reika debug --list             recent sessions, running ones marked

  <id>          a session from --list, running or finished (default: the one running)
  --raw         the log's own lines instead of the summary
  -h, --help    show this

Run it in a second terminal. The session must have been started with REIKA_DEBUG=1, which is what
writes the log. ctrl-c stops watching; the session is not touched.`;

const POLL_MS = 250;
const LIST_LIMIT = 15;
const READ_BYTES = 256 * 1024;

export function parseDebugArgs(argv: string[]): DebugArgs | null {
  if (argv[0] !== 'debug') return null;
  const args: DebugArgs = { list: false, raw: false, help: false };
  for (const a of argv.slice(1)) {
    if (a === '--list') args.list = true;
    else if (a === '--raw') args.raw = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else if (a.startsWith('-') || args.id !== undefined) {
      throw new Error(`unexpected argument ${a}\n${DEBUG_USAGE}`);
    } else args.id = a;
  }
  return args;
}

const MARK: Record<RowLevel, string> = {
  turn: '',
  good: glyphs.check,
  info: '·',
  warn: '!',
  bad: '✗',
  call: glyphs.toolResult,
};

const COLOR: Record<RowLevel, string> = {
  turn: theme.accent,
  good: theme.success,
  info: theme.secondary,
  warn: theme.warning,
  bad: theme.error,
  call: theme.muted,
};

// One row per line, cut to the terminal: a tool call's command can run to thousands of characters.
export function formatRow(row: LogRow, columns: number): string {
  const text = sanitizeTerminalText(row.text).replace(/\s+/g, ' ');
  const indent = row.nested ? '  ' : '';
  if (row.level === 'turn') return `\n${indent}${themeChalk(COLOR.turn)(text)}`;
  const round = row.round === undefined ? '' : `r${row.round}`;
  const lead = `${indent}${round.padEnd(5)}`;
  const room = Math.max(20, columns - lead.length - 2);
  const fitted = text.length > room ? `${text.slice(0, room - 1)}…` : text;
  const paint = themeChalk(COLOR[row.level]);
  const body = row.level === 'good' || row.level === 'info' ? fitted : paint(fitted);
  return `${themeChalk(theme.muted)(lead)}${paint(MARK[row.level])} ${body}`;
}

function formatSession(s: LogSession): string {
  const started = new Date(s.startedAt).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  const size = `${Math.max(1, Math.round(s.size / 1024))}KB`;
  const folder = sanitizeTerminalText(s.folder ?? '(folder not recorded)');
  return `${s.id}  ${(s.running ? 'running' : '').padEnd(7)}  ${started.padEnd(16)}  ${size.padStart(7)}  ${folder}`;
}

export type DebugIo = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  columns: () => number;
  // Undefined without a terminal to ask on.
  ask?: (question: string) => Promise<string>;
  dir?: string;
  list?: (dir: string) => Promise<LogSession[]>;
  alive?: (pid: number) => boolean;
  wait?: (ms: number) => Promise<void>;
};

async function chooseSession(
  args: DebugArgs,
  sessions: LogSession[],
  io: DebugIo,
): Promise<LogSession | undefined> {
  if (args.id !== undefined) {
    const id = args.id.replace(/\.log$/, '');
    const matches = sessions.filter(s => s.stem === id || s.id === id);
    if (matches.length === 1) return matches[0];
    io.stderr(`reika: no debug log for "${id}"; reika debug --list shows them\n`);
    return undefined;
  }
  const running = sessions.filter(s => s.running);
  if (running.length === 1) return running[0];
  if (running.length === 0) {
    io.stderr(
      'reika: no running session is writing a debug log. Start one with REIKA_DEBUG=1 reika.\n',
    );
    const last = sessions.find(s => !s.empty);
    if (last) io.stderr(`The last one was: reika debug ${last.id}\n`);
    return undefined;
  }
  const menu = running.map((s, i) => `  ${i + 1}. ${formatSession(s)}\n`).join('');
  if (!io.ask) {
    io.stderr(`reika: ${running.length} sessions are running; name one by its id:\n${menu}`);
    return undefined;
  }
  const answer = (await io.ask(`${menu}\nWhich session? [1] `)).trim();
  const picked = running[answer === '' ? 0 : Number(answer) - 1];
  if (!picked) io.stderr(`reika: no session ${answer}\n`);
  return picked;
}

// Polled rather than fs.watch, which reports appends late or not at all on some filesystems.
async function followLines(
  session: LogSession,
  onLine: (line: string) => void,
  alive: (pid: number) => boolean,
  wait: (ms: number) => Promise<void>,
): Promise<void> {
  const fh = await open(session.path, 'r');
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.alloc(READ_BYTES);
  let partial = '';
  let offset = 0;
  try {
    for (;;) {
      // Asked before the read, so what a session wrote just before it ended is still read.
      const live = session.running && alive(session.pid!);
      for (;;) {
        const { bytesRead } = await fh.read(buffer, 0, READ_BYTES, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
        const lines = (partial + decoder.write(buffer.subarray(0, bytesRead))).split('\n');
        partial = lines.pop()!;
        lines.forEach(onLine);
      }
      if (!live) break;
      await wait(POLL_MS);
    }
    if (partial) onLine(partial);
  } finally {
    await fh.close();
  }
}

export async function runDebug(args: DebugArgs, io: DebugIo): Promise<number> {
  const sessions = await (io.list ?? listLogSessions)(io.dir ?? debugLogDir());
  if (args.list) {
    const used = sessions.filter(s => !s.empty || s.running);
    if (used.length === 0) {
      io.stderr('reika: no debug logs yet. REIKA_DEBUG=1 reika writes one.\n');
      return 0;
    }
    // Every running one, however far back it started.
    const shown = used.filter((s, i) => i < LIST_LIMIT || s.running);
    io.stdout(shown.map(s => `${formatSession(s)}\n`).join(''));
    if (shown.length < used.length) {
      io.stdout(`… and ${used.length - shown.length} older in ~/.config/reika/logs\n`);
    }
    return 0;
  }
  const session = await chooseSession(args, sessions, io);
  if (!session) return 1;

  io.stderr(`${formatSession(session)}\n`);
  const reader = createLogReader();
  const onLine = args.raw
    ? (line: string) => {
        if (!line.startsWith('stream-frame ')) io.stdout(`${sanitizeTerminalText(line)}\n`);
      }
    : (line: string) => {
        for (const row of reader.read(line)) io.stdout(`${formatRow(row, io.columns())}\n`);
      };
  const wait = io.wait ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  await followLines(session, onLine, io.alive ?? pidAlive, wait);
  if (session.running) io.stderr('\nThe session ended.\n');
  return 0;
}
