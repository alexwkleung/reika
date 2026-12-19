// The pure half of nudge-replay.ts (#1214): where a saved session carried a cut-off thought
// forward, the model history at that moment, and what the round after the nudge did with it.
import { continuationTail, readMarkerEcho } from '../src/agent/continuation.js';
import { modelHistoryFromScrollback } from '../src/store/sessions.js';
import { isInspectionEscape, isProvablyReadOnly } from '../src/tools/_readonly.js';
import { writeTargets } from '../src/tools/_writetargets.js';
import type { Message, ToolCall } from '../src/types.js';

// The scrollback notice each carry leaves. The plan write's carry has its own nudge, so it is not
// one of these moments.
const CARRY_NOTICE =
  /^(?:Reasoning hit the length ceiling|Response cut off at the token limit) — continuing from where it stopped/;

export type CarryMoment = {
  // Scrollback index of the run's first cut-off round: the history before it is the prefix.
  start: number;
  // The cut-off rounds so far, oldest first; the moment is the round after the last of them.
  cuts: string[];
};

// A cut-off round's text, in generation order — what the loop joins into the carried block.
function roundText(m: Message): string {
  if (m.role !== 'assistant') return '';
  return [m.reasoning ?? '', m.content ?? ''].filter(t => t.trim()).join('\n');
}

// Every decision point: one per carry, so a run of three consecutive carries gives three moments,
// the third with all three rounds carried. A run continues only while each cut round sits directly
// after the previous carry's notice.
export function findCarryMoments(scrollback: Message[]): CarryMoment[] {
  const moments: CarryMoment[] = [];
  let run: CarryMoment | undefined;
  let lastNotice = -2;
  for (let i = 1; i < scrollback.length; i++) {
    const m = scrollback[i];
    const cut = scrollback[i - 1];
    if (m.role !== 'system' || !CARRY_NOTICE.test(m.content) || cut.role !== 'assistant') continue;
    const text = roundText(cut);
    if (!text.trim()) continue;
    run =
      run && lastNotice === i - 2
        ? { start: run.start, cuts: [...run.cuts, text] }
        : { start: i - 1, cuts: [text] };
    lastNotice = i;
    moments.push(run);
  }
  return moments;
}

// The model history at a moment, as the loop builds it: the prefix, then for each carry the tail
// of everything carried so far and the nudge. The prefix is rebuilt from scrollback, so a fold or
// an earlier carry in the same turn reads as its committed messages rather than as what the model
// saw — an approximation, identical in every arm.
// `tailIn: 'reasoning'` carries the tail in the reasoning channel (#1214). On qwen4's template the
// content tail renders as `<think></think>TAIL`, an empty thought followed by prose, which is the
// leak's own shape; in reasoning it renders as `<think>TAIL</think>` with no reply.
export function momentHistory(
  scrollback: Message[],
  moment: CarryMoment,
  nudge: string,
  tailIn: 'content' | 'reasoning' = 'content',
): Message[] {
  const history = modelHistoryFromScrollback(scrollback.slice(0, moment.start)).map(m =>
    structuredClone(m),
  );
  let carried = '';
  for (const cut of moment.cuts) {
    carried = carried ? `${carried}\n${cut}` : cut;
    const tail = continuationTail(carried).text;
    history.push(
      tailIn === 'reasoning'
        ? { role: 'assistant', content: '', reasoning: tail, continuationTail: true }
        : { role: 'assistant', content: tail, continuationTail: true },
    );
    history.push({ role: 'user', content: nudge, harness: true });
  }
  return history;
}

// Below this much reasoning a round did not think; at or above this much content without thinking,
// the thinking went to the reply. A normal preamble before a call is under 200 chars.
export const THINK_MIN_CHARS = 200;
export const LEAK_MIN_CHARS = 400;

export type SampleKind =
  // Reasoning first, then a call or an answer (or still thinking when the sample was stopped).
  | 'thought'
  // The thinking went into the reply: a copied marker, or long content with little reasoning.
  | 'leak'
  // A call with no thinking ahead of it, split by what the call does. Read from qwen4's real
  // carries: an inspection call fetches what the cut thought was weighing (7 of 10, all fine),
  // where a change — an edit, `git checkout -b` — dropped the thought for "just write code" (3).
  | 'acted-gather'
  | 'acted-commit'
  // A short reply with no thinking and no call.
  | 'short-reply'
  | 'empty';

export type SampleReading = {
  kind: SampleKind;
  reasoningChars: number;
  contentChars: number;
  calls: string[];
  // A call identical (name and arguments) to one already in the history.
  restart: boolean;
};

// Calls that change nothing. ask_user waits on an answer rather than acting.
const NON_CHANGING_TOOLS = new Set([
  'read',
  'grep',
  'glob',
  'list',
  'fetch_url',
  'search',
  'ask_user',
]);
const STATE_MOVING_SHELL =
  /\bgit\s+(?:checkout|switch|commit|reset|stash|merge|rebase|cherry-pick|apply|add|rm|mv|push|pull|branch\s+-[dDmM]|branch\s+[^-\s])|\b(?:npm|pnpm|yarn|pip3?)\s+(?:install|i|add|remove|uninstall)\b/;

// A call that changes nothing. A shell command counts as a change only when it writes a file it
// names or moves git or package state: read from the first run's rows, where proving a command
// read-only misfiled 15 of 19 calls — `node -e` probes, `cd x && git status`. A program that writes
// through its own code (`node -e "fs.writeFileSync…"`) reads as a look, the undercount accepted.
function isInspection(c: ToolCall): boolean {
  if (NON_CHANGING_TOOLS.has(c.name)) return true;
  if (c.name !== 'bash' || typeof c.args.command !== 'string') return false;
  const command = c.args.command;
  if (isProvablyReadOnly(command) || isInspectionEscape(command)) return true;
  return writeTargets(command, '/repo', '/home').length === 0 && !STATE_MOVING_SHELL.test(command);
}

// A whole run's rounds, read for the two failures a nudge can cause. A leak is counted on every
// round, not only the one after a carry: on qwen4 the thinking reached the reply two rounds later,
// and with reasoning beside it (944 chars of reasoning, 1295 of design prose next to a read), which
// readSample alone files as a thought. A long reply on a round that also calls a tool is thinking,
// since an answer ends the turn; a long reply with no call is the answer and is not counted. A cold
// commit is a change made right after a carry with no thinking ahead of it: the shortcut.
export type RunRound = {
  afterCarry: boolean;
  reasoning?: string;
  content: string;
  toolCalls?: ToolCall[];
};
export function readRun(
  rounds: RunRound[],
  history: Message[],
): { leaks: number; coldCommits: number } {
  let leaks = 0;
  let coldCommits = 0;
  for (const round of rounds) {
    const reading = readSample(round, history);
    const proseBesideCall =
      (round.toolCalls?.length ?? 0) > 0 && reading.contentChars >= LEAK_MIN_CHARS;
    if (reading.kind === 'leak' || proseBesideCall) leaks++;
    if (round.afterCarry && reading.kind === 'acted-commit') coldCommits++;
  }
  return { leaks, coldCommits };
}

function callKey(c: { name: string; args: unknown }): string {
  return `${c.name}:${JSON.stringify(c.args)}`;
}

export function readSample(
  sample: { reasoning?: string; content: string; toolCalls?: ToolCall[] },
  history: Message[],
): SampleReading {
  const reasoningChars = (sample.reasoning ?? '').trim().length;
  const contentChars = sample.content.trim().length;
  const calls = sample.toolCalls ?? [];
  const echo = readMarkerEcho(sample.content);
  const copiedMarker = echo !== 'pending' && echo.echo;
  let kind: SampleKind;
  if (copiedMarker || (reasoningChars < THINK_MIN_CHARS && contentChars >= LEAK_MIN_CHARS))
    kind = 'leak';
  else if (reasoningChars >= THINK_MIN_CHARS) kind = 'thought';
  else if (calls.length > 0) kind = calls.every(isInspection) ? 'acted-gather' : 'acted-commit';
  else kind = contentChars > 0 ? 'short-reply' : 'empty';
  const earlier = new Set(
    history.flatMap(m => (m.role === 'assistant' ? (m.toolCalls ?? []).map(callKey) : [])),
  );
  return {
    kind,
    reasoningChars,
    contentChars,
    calls: calls.map(c => c.name),
    restart: calls.some(c => earlier.has(callKey(c))),
  };
}
