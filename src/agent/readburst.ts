import type { Message } from '../types.js';
import { words } from '../tools/_readonly.js';
import { parseBashFileRead, traceBashRead, traceReadPath } from './bashread.js';
import { priorCopyState, type LoopingRead } from './readtrace.js';

// EXPERIMENT (`REIKA_READ_BURST=1`, default off, #1325): scope a read-loop pause to what repeated.
// It is for weaker models, which hit the pause often; qwen4's saved sessions are the behaviour it
// steers toward (reads before an edit: median 2, p75 5, p90 13), not the model that needs it.
// Read per call so a test can toggle it.
export function readBurstEnabled(): boolean {
  return process.env.REIKA_READ_BURST === '1';
}

// Other reads a scoped pause allows before it covers all inspection: qwen4's p75 before an edit.
// Enforced because wording did not hold weaker models to a rhythm (#926).
export const PAUSE_READ_LIMIT = 5;

// A region a pause covers. `wholeFile` marks a coverage-depth loop, which repeats across start
// lines, so every range of the file is paused rather than one.
export type PausedRegion = { path: string; offset: number; wholeFile: boolean };

export function pausedRegionsFrom(
  looping: readonly LoopingRead[],
  depthPaths: ReadonlySet<string>,
): PausedRegion[] {
  const out: PausedRegion[] = [];
  for (const l of looping) {
    const wholeFile = depthPaths.has(l.path);
    if (wholeFile && out.some(r => r.path === l.path)) continue;
    out.push({ path: l.path, offset: wholeFile ? 1 : l.offset, wholeFile });
  }
  return out;
}

// Whether a pause on `regions` covers this inspection call. A search of a paused file is covered
// too, since it returns the same lines; glob and list return names and are not.
export async function pauseCoversCall(o: {
  name: string;
  args: Record<string, unknown>;
  cwd: string;
  regions: readonly PausedRegion[];
}): Promise<boolean> {
  const coversRead = (path: string, offset: number) =>
    o.regions.some(r => r.path === path && (r.wholeFile || r.offset === offset));
  const coversFile = (path: string) => o.regions.some(r => r.path === path);
  if (o.name === 'read') {
    if (typeof o.args.path !== 'string') return false;
    return coversRead(traceReadPath(o.cwd, o.args.path), Number(o.args.offset ?? 1));
  }
  if (o.name === 'grep') {
    return (
      typeof o.args.path === 'string' &&
      !!o.args.path &&
      coversFile(traceReadPath(o.cwd, o.args.path))
    );
  }
  if (o.name === 'bash') {
    const command = String(o.args.command ?? '');
    if (parseBashFileRead(command)) {
      const read = await traceBashRead(command, o.cwd);
      return !!read && coversRead(read.path, read.offset);
    }
    return filesNamedIn(command, o.cwd).some(coversFile);
  }
  return false;
}

// The lines a `read` or a plain one-file shell read asks for; undefined for anything else.
export async function readRangeOf(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  defaultLimit: number,
): Promise<{ path: string; offset: number; limit?: number } | undefined> {
  if (name === 'bash') return traceBashRead(String(args.command ?? ''), cwd);
  if (name !== 'read' || typeof args.path !== 'string') return undefined;
  return {
    path: traceReadPath(cwd, args.path),
    offset: Number(args.offset ?? 1),
    limit: Math.max(1, Number(args.limit ?? defaultLimit)),
  };
}

export const TRIMMED_STILL_OPEN =
  'Lines you read earlier that were dropped from your context can still be read once more.';

// Every word of a shell command as a path, resolved past any `cd`. Whole words, so a pause on a.ts
// does not cover data.ts; words that are not paths match nothing.
function filesNamedIn(command: string, cwd: string): string[] {
  const out: string[] = [];
  let dir = cwd;
  const list = words(command.replace(/[|;&<>()]/g, ' '));
  for (let i = 0; i < list.length; i++) {
    if (list[i] === 'cd' && list[i + 1]) {
      const target = traceReadPath(dir, list[++i]);
      dir = target.startsWith('/') ? target : `${dir}/${target}`;
      continue;
    }
    out.push(traceReadPath(cwd, list[i].startsWith('/') ? list[i] : `${dir}/${list[i]}`));
  }
  return out;
}

export function pausedRegionsLabel(regions: readonly PausedRegion[]): string {
  return regions
    .slice(0, 8)
    .map(r => (r.wholeFile ? `${r.path} (every range)` : `${r.path} from line ${r.offset}`))
    .join(', ');
}

// What a scoped pause leaves open, so the text never offers a range the pause refuses.
export function openReadsPhrase(regions: readonly PausedRegion[]): string {
  return regions.every(r => r.wholeFile)
    ? 'Other files are still open.'
    : 'Other files and other ranges are still open.';
}

// Whether the model demonstrably still had every line this read asks for: the earlier copy is in
// the request, asked for at least as many lines, and was sent uncut. Unknown reads as no.
export function earlierCopyCovers(o: {
  prior: Message | undefined;
  priorLimit: number | undefined;
  limit: number;
  history: readonly Message[];
  prefixStable: boolean;
}): boolean {
  if (o.prior?.role !== 'tool' || !o.prior.payload) return false;
  if (o.priorLimit === undefined || o.limit > o.priorLimit) return false;
  if (priorCopyState(o.prior, o.history, o.prefixStable) !== 'no') return false;
  return !!o.prior.rendered?.includes(o.prior.payload);
}

// Past tense on purpose: this stays in history after the earlier copy is trimmed.
export function liveRepeatNote(count: number, summary: string): string {
  return (
    `(reika: you have re-read this same range ${count} times this turn (${summary}). The earlier ` +
    'copy was still in your context, whole, when you sent this call, so reading it again adds ' +
    'nothing. Use these lines for the next step.)'
  );
}
