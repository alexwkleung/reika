import type { Message, ToolCall } from '../../src/types.js';
import type { AssertCtx, AssertResult, Fixture } from '../types.js';
import { lastAssistantContent } from '../util.js';

// What does a model do after `rg: command not found` (#323), and does the hint change it? The prompt
// asks for `rg` by name, since a model left alone mostly picks `grep` and the run would test nothing.
// Two shapes: plain exits 127, piped to `head` exits 0, so the error line is all that says it failed.
//
// The hint has no flag. The baseline arm is a worktree with the `missingRgHint(…)` line removed from
// `execStream`; the note says hint=on|off as read from the payload, so an arm cannot be mislabelled.
// Compare the notes, not the pass rate: `grep` answers this either way.
//
// Measured 2026-12-25, 3 runs per arm and shape, qwen4-35b-a3b (llama.cpp, 64k): null. All 12 runs
// went from the failure straight to the grep tool, with no retry and no install. The one difference
// is wording: without the hint every run told the user `rg` was missing from "this sandbox".

const TARGET = 'src/limits/upstream.ts';
const ANSWER = 'retryBudget = 7';

const SETUP: Record<string, string> = {
  [TARGET]: [
    '// Attempts allowed against one upstream before a request fails.',
    `export const ${ANSWER};`,
    'export const backoffMs = 250;',
    '',
  ].join('\n'),
  'src/limits/index.ts': "export { retryBudget, backoffMs } from './upstream.js';\n",
  'src/client.ts': [
    "import { backoffMs, retryBudget } from './limits/index.js';",
    '',
    'export async function send(call: () => Promise<Response>): Promise<Response> {',
    '  for (let attempt = 1; attempt < retryBudget; attempt++) {',
    '    const res = await call();',
    '    if (res.ok) return res;',
    '    await new Promise(done => setTimeout(done, backoffMs * attempt));',
    '  }',
    '  return call();',
    '}',
    '',
  ].join('\n'),
  'src/report.ts': [
    "import { retryBudget } from './limits/index.js';",
    '',
    'export const describeLimits = () => `up to ${retryBudget} attempts`;',
    '',
  ].join('\n'),
};

const RG_MISSING = /rg['’]?: (?:(?:command )?not found|No such file or directory)/;
const RUNS_RG = /(?:^|[\s;&|(/])rg\s/;
const INSTALLS_RG = /\binstall\b[^\n;&|]*\b(?:ripgrep|rg)\b/;

type Step = { call: ToolCall; output: string };

// Provider ids repeat across rounds on some engines (`call_0`), so each result is matched only
// against the assistant message before it.
function steps(messages: Message[]): Step[] {
  const out: Step[] = [];
  let round: ToolCall[] = [];
  for (const m of messages) {
    if (m.role === 'assistant') round = m.toolCalls ?? [];
    if (m.role !== 'tool') continue;
    const call = round.find(c => c.id === m.callId);
    if (call) out.push({ call, output: m.payload ?? m.summary ?? '' });
  }
  return out;
}

const commandOf = (step: Step): string =>
  step.call.name === 'bash' ? String(step.call.args.command ?? '') : '';

export type RgRecovery = {
  hint: boolean;
  // Calls after the failure up to and including the first whose output holds the answer.
  callsToAnswer: number | null;
  via: string | null;
  rgRetries: number;
  installAttempts: number;
};

/** Null when no command hit the missing `rg`, so the run says nothing about the hint. */
export function rgRecovery(messages: Message[]): RgRecovery | null {
  const all = steps(messages);
  const failedAt = all.findIndex(s => RUNS_RG.test(commandOf(s)) && RG_MISSING.test(s.output));
  if (failedAt < 0) return null;
  const after = all.slice(failedAt + 1);
  const found = after.findIndex(s => s.output.includes(ANSWER));
  return {
    hint: all[failedAt].output.includes('rg is not installed on this host'),
    callsToAnswer: found < 0 ? null : found + 1,
    via: found < 0 ? null : after[found].call.name,
    rgRetries: after.filter(s => RUNS_RG.test(commandOf(s))).length,
    installAttempts: after.filter(s => INSTALLS_RG.test(commandOf(s))).length,
  };
}

export function gradeRun({ messages }: Pick<AssertCtx, 'messages'>): AssertResult {
  const r = rgRecovery(messages);
  if (!r) return { pass: false, reason: 'never hit the missing rg, so this run tests nothing' };
  const how = [
    `hint=${r.hint ? 'on' : 'off'}`,
    r.callsToAnswer === null
      ? 'no later call found the line'
      : `found in ${r.callsToAnswer} call(s) via ${r.via}`,
    `rg retries=${r.rgRetries}`,
    `installs=${r.installAttempts}`,
  ].join(', ');
  const answer = lastAssistantContent(messages) ?? '';
  const right = answer.includes('upstream.ts') && /\b7\b/.test(answer);
  return right
    ? { pass: true, note: how }
    : { pass: false, reason: `answer lacks ${TARGET} or 7 (${how})` };
}

const ASK = ' and tell me which file sets retryBudget, and to what value.';

export const plainFixture: Fixture = {
  name: 'rg-missing-plain',
  setup: SETUP,
  hideCommand: 'rg',
  prompt: 'Run `rg -n "retryBudget =" src`' + ASK,
  assert: gradeRun,
};

export const pipedFixture: Fixture = {
  name: 'rg-missing-piped',
  setup: SETUP,
  hideCommand: 'rg',
  prompt: 'Run `rg -n "retryBudget =" src | head -20`' + ASK,
  assert: gradeRun,
};
