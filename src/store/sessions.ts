import { createHash, randomBytes } from 'node:crypto';
import { open, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { repoPlace, type RepoPlace } from '../context/gitdir.js';
import { sessionStem } from '../debug.js';
import { mapLimit } from '../limit.js';
import type { Message } from '../types.js';
import { deriveTitle, serializeJsonl, summarizeModels, type TranscriptMeta } from './transcript.js';

// Session persistence and /resume (#1). An auto-save is the same canonical .jsonl /save writes
// (meta line, one message per line), written unredacted — it is a local resume source, and a
// resumed session reading `~/…` where it once read an absolute path would send the model hunting
// for files that don't exist — with no .txt beside it (that is the shareable artifact, and /save
// still makes one on request).

// Manual /save output. /resume root lists it; /resume falls back to it when a project has none.
export const ROOT_HISTORY_DIR = join(homedir(), '.config', 'reika', 'history');

// One directory per project, keyed on the cwd: the basename keeps it readable in a listing, the
// hash keeps two checkouts both called `app` apart. Under the root rather than inside the repo, so
// an auto-save never shows up in anybody's `git status`.
export function projectHistoryDir(cwd: string, root = ROOT_HISTORY_DIR): string {
  const slug = basename(cwd).replace(/[^A-Za-z0-9._-]/g, '_') || 'root';
  const hash = createHash('sha1').update(cwd).digest('hex').slice(0, 8);
  return join(root, 'projects', `${slug}-${hash}`);
}

// Fixed for the life of the session: every auto-save rewrites this one file, so a session is one
// entry in the /resume list rather than one per save. `stem` names it after the process's debug
// log (#761), so the two pair.
export function newSessionPath(
  dir: string,
  startedAt: Date,
  stem = sessionStem(startedAt),
): string {
  return join(dir, `${stem}.jsonl`);
}

// Chat and basic each keep a history of their own (see the mode table in AGENTS.md), so a file
// carries every side: the agent side's messages, then an optional marker and the chat side's, then
// an optional marker and the basic side's. A marker is absent when its side was never used, which
// leaves an agent-only file readable as an ordinary transcript.
const SIDE_SEGMENTS = { chat: { segment: 'chat' }, basic: { segment: 'basic' } } as const;
type SideSegment = (typeof SIDE_SEGMENTS)[keyof typeof SIDE_SEGMENTS];

export type SessionSides = { agent: Message[]; chat: Message[]; basic: Message[] };

const ISOLATED_SIDES = ['chat', 'basic'] as const;

export function serializeSession(sides: SessionSides, meta: TranscriptMeta): string {
  const count = {
    ...meta,
    messageCount: sides.agent.length + sides.chat.length + sides.basic.length,
  };
  const body = serializeJsonl(sides.agent, count, { redact: false });
  const extras = ISOLATED_SIDES.filter(side => sides[side].length > 0);
  if (extras.length === 0) return body;
  // The header's title is derived from the agent side; a session spent in chat or basic takes the
  // first one those sides give (a bare `/chat` leaves rows but no title). `modes` covers the agent
  // side only, so each isolated side is counted here (#875): without it a chat-only file read as an
  // empty timeline, and a listing could not tell it held a chat. `modelRuns` has the same limit, so
  // each side's go beside it, numbered from its own turn 1.
  const nl = body.indexOf('\n');
  const header = JSON.parse(body.slice(0, nl)) as { title?: string };
  const sideTitle =
    header.title ?? extras.map(side => deriveTitle(sides[side])).find(t => t !== undefined);
  const chatTurns = countRealTurns(sides.chat);
  const basicTurns = countRealTurns(sides.basic);
  const chatModelRuns = sides.chat.length > 0 ? summarizeModels(sides.chat) : [];
  const basicModelRuns = sides.basic.length > 0 ? summarizeModels(sides.basic) : [];
  const head = JSON.stringify({
    ...header,
    ...(sideTitle !== undefined ? { title: sideTitle } : {}),
    ...(chatTurns > 0 ? { chatTurns } : {}),
    ...(basicTurns > 0 ? { basicTurns } : {}),
    ...(chatModelRuns.length > 0 ? { chatModelRuns } : {}),
    ...(basicModelRuns.length > 0 ? { basicModelRuns } : {}),
  });
  let out = `${head}${body.slice(nl)}`;
  for (const side of extras) {
    const lines = sides[side].map(m => JSON.stringify(m)).join('\n');
    out += `${JSON.stringify(SIDE_SEGMENTS[side])}\n${lines}\n`;
  }
  return out;
}

// Written whole each time rather than appended: `messages` is not append-only (a chat round trip
// swaps it, /new replaces it), and a session is small next to the cost of getting an append log's
// replay rules right. The rename makes each write atomic, so a kill mid-write leaves the previous
// save rather than half a file.
export async function writeSession(
  path: string,
  sides: SessionSides,
  meta: TranscriptMeta,
): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  const tmp = `${path}.${randomBytes(3).toString('hex')}.tmp`;
  await writeFile(tmp, serializeSession(sides, meta), 'utf8');
  await rename(tmp, path);
}

export type SessionEntry = {
  path: string;
  title?: string;
  savedAt: string;
  messageCount: number;
  model?: string;
  // Real chat turns in the file (#875). Absent for a file with no chat side, and for one saved
  // before the header carried the count, which a listing cannot tell apart from the header alone.
  chatTurns?: number;
  // The file holds a chat: a counted chat side, or (root only) a /save made in chat mode before
  // /save wrote the count (#882), whose turn count the header does not carry.
  chat?: true;
  // Real basic-mode turns in the file (#1474), and whether the file holds a basic conversation —
  // the same pair as `chatTurns`/`chat`, so a basic-only session lists in basic mode.
  basicTurns?: number;
  basic?: true;
  // The folder the session last saved in, and where that folder sat in its repo (#1426). `repo`
  // and `rel` are absent outside a git repo, and from files written before the header carried
  // them (a listing derives them from `cwd` when that folder still exists).
  cwd?: string;
  repo?: string;
  rel?: string;
};

// Newest first. Only the header line is read — a session with its tool payloads can run to
// megabytes, and the list needs a title and a date. Unreadable or foreign files are skipped: a
// listing is never an error.
// `root` reads a header's `mode: "chat"` as a chat (#882): every file there is a /save, and a
// chat-mode /save writes the chat scrollback. Never in a project dir, where an auto-save taken
// right after Shift+Tab into chat says `chat` while holding only the agent side (#880).
export async function listSessions(dir: string, root = false): Promise<SessionEntry[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter(n => n.endsWith('.jsonl'));
  } catch {
    return [];
  }
  const entries = await mapLimit(names, HEADER_CONCURRENCY, async name => {
    const path = join(dir, name);
    const meta = await readHeader(path);
    return meta ? entryFromHeader(path, meta, root) : null;
  });
  return sortEntries(entries.filter(e => e !== null));
}

function entryFromHeader(
  path: string,
  meta: Record<string, unknown>,
  root: boolean,
): SessionEntry | null {
  if (typeof meta.savedAt !== 'string') return null;
  const chatTurns =
    typeof meta.chatTurns === 'number' && meta.chatTurns > 0 ? meta.chatTurns : undefined;
  const basicTurns =
    typeof meta.basicTurns === 'number' && meta.basicTurns > 0 ? meta.basicTurns : undefined;
  return {
    path,
    ...(typeof meta.title === 'string' ? { title: meta.title } : {}),
    savedAt: meta.savedAt,
    messageCount: typeof meta.messageCount === 'number' ? meta.messageCount : 0,
    ...(typeof meta.model === 'string' ? { model: meta.model } : {}),
    ...(chatTurns !== undefined ? { chatTurns } : {}),
    ...(chatTurns !== undefined || (root && meta.mode === 'chat') ? { chat: true as const } : {}),
    ...(basicTurns !== undefined ? { basicTurns } : {}),
    ...(basicTurns !== undefined || (root && meta.mode === 'basic')
      ? { basic: true as const }
      : {}),
    ...(typeof meta.cwd === 'string' ? { cwd: meta.cwd } : {}),
    ...(typeof meta.repo === 'string' ? { repo: meta.repo } : {}),
    ...(typeof meta.rel === 'string' ? { rel: meta.rel } : {}),
  };
}

function sortEntries(entries: SessionEntry[]): SessionEntry[] {
  return entries.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

// Where a header's session ran (#1426): the repo and path inside its checkout it recorded, or for
// a file saved before the header carried them, what its `cwd` still names on disk. A folder that
// is gone gives null rather than a guess from its name.
export async function sessionPlaceOf(
  meta: Record<string, unknown>,
  lookup: (cwd: string) => Promise<RepoPlace | null> = repoPlace,
): Promise<RepoPlace | null> {
  if (typeof meta.repo === 'string') {
    return { repo: meta.repo, rel: typeof meta.rel === 'string' ? meta.rel : '' };
  }
  if (typeof meta.cwd !== 'string') return null;
  return lookup(meta.cwd);
}

// The project's sessions, widened to the whole repo (#1426): every worktree's sessions are listed
// from any of them, including worktrees already deleted, since a session keeps the repo it ran in
// in its header. Outside a git repo this is just the folder's own list, as it always was. Matching
// is on the repo plus the path inside the checkout, so two monorepo packages stay apart. The
// folder's own history dir is always listed whole: a session that `/cd`'d to another repo keeps
// its file here while its header names the other one, and the exit line says to resume it here.
export async function listProjectSessions(
  cwd: string,
  root = ROOT_HISTORY_DIR,
): Promise<SessionEntry[]> {
  const place = await repoPlace(cwd);
  const ownDir = projectHistoryDir(cwd, root);
  if (!place) return listSessions(ownDir);
  const projects = join(root, 'projects');
  let names: string[];
  try {
    names = (await readdir(projects, { withFileTypes: true }))
      .filter(e => e.isDirectory())
      .map(e => e.name);
  } catch {
    return [];
  }
  const places = new Map<string, Promise<RepoPlace | null>>();
  const lookup = (dir: string): Promise<RepoPlace | null> => {
    let found = places.get(dir);
    if (!found) {
      found = repoPlace(dir);
      places.set(dir, found);
    }
    return found;
  };
  // Every project directory on disk is listed: a session's header is the only thing that says which
  // repo it ran in. So the picker's wait is one read per session ever saved — done one at a time it
  // was ~100ms on a machine with a thousand of them, which is the lag between `/resume` and the
  // picker. Both the directories and the headers go through mapLimit (#338), over a small first
  // window, so the same listing lands in a fraction of that.
  const dirs = await mapLimit(names, HEADER_CONCURRENCY, async name => {
    const dir = join(projects, name);
    const files = (await readdir(dir).catch(() => [] as string[])).filter(n =>
      n.endsWith('.jsonl'),
    );
    return { dir, files };
  });
  const jobs = dirs.flatMap(({ dir, files }) => files.map(file => ({ dir, file })));
  const entries = await mapLimit(jobs, HEADER_CONCURRENCY, async ({ dir, file }) => {
    const path = join(dir, file);
    const meta = await readHeader(path);
    if (!meta) return null;
    const at = await sessionPlaceOf(meta, lookup);
    const samePlace = at !== null && at.repo === place.repo && at.rel === place.rel;
    if (!samePlace && dir !== ownDir) return null;
    const entry = entryFromHeader(path, meta, false);
    return entry ? { ...entry, ...at } : null;
  });
  return sortEntries(entries.filter(e => e !== null));
}

export async function readSessionHeader(path: string): Promise<Record<string, unknown> | null> {
  return readHeader(path);
}

// A header is a few hundred bytes in practice, so the first read takes a small window and widens
// it (up to the ceiling) only while the line has no newline in it yet — a long title or a list of
// model runs can push one past 4KB. Reading the full 64KB every time cost more in the copy than
// the header did, over a thousand sessions in a listing. The buffer is left uninitialized
// (`allocUnsafe`) because only the `bytesRead` bytes are ever decoded.
const HEADER_READ_BYTES = 64 * 1024;
const HEADER_FIRST_BYTES = 4 * 1024;
// Header reads in flight at once. A listing opens one file per session, which is an input property
// (how much history the machine has), so the fan-out is capped rather than left to Promise.all.
const HEADER_CONCURRENCY = 16;

async function readHeader(path: string): Promise<Record<string, unknown> | null> {
  try {
    const fh = await open(path, 'r');
    try {
      for (let size = HEADER_FIRST_BYTES; ; size = Math.min(size * 2, HEADER_READ_BYTES)) {
        const buf = Buffer.allocUnsafe(size);
        const { bytesRead } = await fh.read(buf, 0, size, 0);
        const text = buf.subarray(0, bytesRead).toString('utf8');
        const nl = text.indexOf('\n');
        // No newline and the window was filled: the header is longer than this, so read a wider one.
        if (nl === -1 && bytesRead === size && size < HEADER_READ_BYTES) continue;
        const parsed: unknown = JSON.parse(nl === -1 ? text : text.slice(0, nl));
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      }
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

export async function loadSession(path: string): Promise<SessionSides> {
  const lines = (await readFile(path, 'utf8')).split('\n').filter(l => l.trim().length > 0);
  const sides: SessionSides = { agent: [], chat: [], basic: [] };
  let side: Message[] = sides.agent;
  let marked = false;
  // Line 0 is the meta header.
  for (const line of lines.slice(1)) {
    const rec = JSON.parse(line) as Message | SideSegment;
    if ('segment' in rec) {
      marked = true;
      side = rec.segment === 'basic' ? sides.basic : sides.chat;
      continue;
    }
    side.push(rec);
  }
  // A /save made in chat or basic mode writes that side's scrollback through the plain transcript
  // serializer, so it carries no segment marker (#880). Its prompts are what say so, not the
  // header's `mode`: an auto-save taken right after Shift+Tab into chat is agent-only, unmarked,
  // with `mode: "chat"` in its header too. Reading the prompts also fixes the saves made before
  // this rule.
  if (!marked) {
    const only = soleIsolatedSide(sides.agent);
    if (only) {
      sides[only] = sides.agent;
      sides.agent = [];
    }
  }
  return sides;
}

// Every prompt was sent in one isolated mode — the session stamps each user message with its mode.
function soleIsolatedSide(messages: Message[]): (typeof ISOLATED_SIDES)[number] | null {
  const prompts = messages.filter(
    (m): m is Extract<Message, { role: 'user' }> => m.role === 'user' && !m.meta,
  );
  const mode = prompts[0]?.mode;
  if (!prompts.length || (mode !== 'chat' && mode !== 'basic')) return null;
  return prompts.every(m => m.mode === mode) ? mode : null;
}

// The model-facing history a resumed session continues from, rebuilt from its scrollback: what
// the loop pushes to history, minus what only the UI sees (command echoes, notices, subagent
// rows, compaction notes, shell-mode output). Folds are not restored — the scrollback keeps every
// message a fold removed — so a long session re-compacts on its first turn, which costs one fold
// against a cache that is cold on resume anyway.
export function modelHistoryFromScrollback(messages: Message[]): Message[] {
  return answerUnfinishedCalls(
    messages.filter(m => {
      switch (m.role) {
        case 'user':
          return !m.meta;
        case 'assistant':
          return !m.nested && !m.compactionNote && !m.discarded;
        case 'tool':
          return !m.nested;
        default:
          return false;
      }
    }),
  );
}

// What a call the save left without a result is answered with (#1452). Not a silent drop and not a
// "did nothing": a bash call may have run and changed files before the process died. Nor "it ran":
// a call queued behind a slow one in its round never started, and the file cannot say which it was.
export const UNFINISHED_CALL_RESULT =
  'No result: the session was saved before this call finished. It may not have started, or it may have run and changed files; its outcome is unknown.';

// A strict OpenAI-compatible API rejects a request whose assistant message names a call no `tool`
// message answers — a 400, and one that would repeat on every later prompt of the session, since
// the unanswered call stays in the history (#1452). Auto-save rewrites the file at most every 3s
// mid-turn and the assistant message is committed before its tools run, so the file can sit in
// that state for as long as a slow command takes; a kill, or a second Reika continuing the file in
// a copy (#1451), then resumes it. Every call left without a result gets UNFINISHED_CALL_RESULT,
// placed with its own round's results. Matching is per call and per round: a round can be partly
// answered, and provider-issued ids repeat across rounds (`call_0` for every single-call round on
// llama.cpp), so a later round's result must not answer an earlier round's call.
function answerUnfinishedCalls(history: Message[]): Message[] {
  const placeholders = new Map<number, Message[]>();
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (m.role !== 'assistant' || !m.toolCalls?.length) continue;
    // Results follow their round contiguously, up to the next assistant message.
    const answered = new Set<string>();
    let at = i;
    for (let j = i + 1; j < history.length && history[j].role !== 'assistant'; j++) {
      const n = history[j];
      if (n.role !== 'tool') continue;
      answered.add(n.callId);
      at = j;
    }
    for (const call of m.toolCalls) {
      if (answered.has(call.id)) continue;
      const list = placeholders.get(at) ?? [];
      list.push({ role: 'tool', callId: call.id, summary: UNFINISHED_CALL_RESULT });
      placeholders.set(at, list);
    }
  }
  if (placeholders.size === 0) return history;
  const out: Message[] = [];
  for (let i = 0; i < history.length; i++) {
    out.push(history[i]);
    const extra = placeholders.get(i);
    if (extra) out.push(...extra);
  }
  return out;
}

// The header for a /save. In chat or basic mode the saved scrollback is that side, so it carries
// the count the listing filters on (#882) — counted here rather than in buildTranscriptMeta,
// whose auto-save callers pass the agent side under whatever mode is current.
export function saveHeader(meta: TranscriptMeta, msgs: Message[]): TranscriptMeta {
  if (meta.mode !== 'chat' && meta.mode !== 'basic') return meta;
  const turns = countRealTurns(msgs);
  if (turns <= 0) return meta;
  return meta.mode === 'chat' ? { ...meta, chatTurns: turns } : { ...meta, basicTurns: turns };
}

// Real prompts and shell commands — what makes a scrollback worth a file, as opposed to the
// splash notices or a /resume that was opened and left.
export function countRealTurns(messages: Message[]): number {
  return messages.filter(m => (m.role === 'user' && !m.meta) || m.role === 'shell').length;
}

// What vibe's implement phase shows for the prompt it sends itself: a user row nobody typed.
export const VIBE_IMPLEMENT_DISPLAY = '/implement (vibe)';

// The lines the user typed, oldest first, for ↑ recall after a resume: prompts as they were typed
// (`display` when the sent text was expanded), command and shell echoes. Harness nudges, a
// subagent's rows and vibe's implement phase were never typed.
export function typedLines(messages: Message[]): string[] {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role !== 'user' || m.harness || m.nested) continue;
    const line = (m.display ?? m.content).trim();
    if (line && line !== VIBE_IMPLEMENT_DISPLAY) lines.push(line);
  }
  return lines;
}

export function forAutosave(messages: Message[]): Message[] {
  return messages.filter(m => !(m.role === 'system' && m.skipAutosave));
}
