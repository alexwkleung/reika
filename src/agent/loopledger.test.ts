import { describe, expect, it } from 'vitest';
import {
  buildAgentLoopLedger,
  withdrawnToolsPhrase,
  withdrawalRemedy,
  buildWithdrawalDirective,
  withdrawalReturn,
  buildConvergeSteer,
  liftsWithdrawal,
  holdWithdrawal,
  WITHDRAW_HOLD_ROUNDS,
  shouldWithdrawInspection,
} from './loopledger.js';

// The three tool lists the withdrawal text has to speak to: agent (everything), minimal mode's
// bash-only (#391), and chat (neither an editor nor a shell).
const AGENT_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'list',
  'grep',
  'glob',
  'edit',
  'write',
  'bash',
]);

const MINIMAL_TOOLS: ReadonlySet<string> = new Set(['bash']);

const CHAT_TOOLS: ReadonlySet<string> = new Set(['fetch_url', 'search']);

describe('buildAgentLoopLedger', () => {
  it('names the looping files and gives a stop-or-explain directive', () => {
    const ledger = buildAgentLoopLedger(
      [
        { path: 'packages/ui/src/api/sse.ts', offset: 1, repeats: 3 },
        { path: 'packages/server/src/http/chat.ts', offset: 201, repeats: 3 },
      ],
      false,
      AGENT_TOOLS,
    );
    // Names both files (the one past line 1 carries its offset), persists the "already read" fact,
    // and offers the non-edit escape so a cornered model isn't forced into a wrong change.
    expect(ledger).toContain('packages/ui/src/api/sse.ts');
    expect(ledger).toContain('packages/server/src/http/chat.ts:L201');
    expect(ledger).toContain('identical bytes');
    expect(ledger).toContain('using the text you already have');
    expect(ledger).toContain('If something is genuinely missing, say what is missing and stop');
  });

  it('escalates to a hard pause directive once inspection tools are withdrawn', () => {
    const looping = [{ path: 'packages/server/src/http/chat.ts', offset: 151, repeats: 3 }];
    const soft = buildAgentLoopLedger(looping, false, AGENT_TOOLS);
    const hard = buildAgentLoopLedger(looping, true, AGENT_TOOLS);
    // Soft tier: still frames re-reading as unhelpful. Hard tier: states reading is paused.
    expect(soft).toContain('Re-reading them returns identical bytes');
    expect(soft).not.toContain('PAUSED');
    expect(hard).toContain('PAUSED');
    expect(hard).toContain('Make the edit');
    // Both name the looping file and keep the blocker escape.
    expect(hard).toContain('chat.ts:L151');
    expect(hard).toContain('If something is genuinely missing');
  });

  it('caps the listed files so a pathological turn cannot bloat the system prompt', () => {
    const many = Array.from({ length: 20 }, (_, n) => ({
      path: `f${n}.ts`,
      offset: 1,
      repeats: 3,
    }));
    const ledger = buildAgentLoopLedger(many, false, AGENT_TOOLS);
    expect(ledger).toContain('f0.ts');
    expect(ledger).toContain('f7.ts');
    expect(ledger).not.toContain('f8.ts'); // sliced at 8
  });

  it('adds a "complete → say so and stop" out to the withdrawn directive (post-edit loops)', () => {
    const hard = buildAgentLoopLedger([{ path: 'a.ts', offset: 1, repeats: 3 }], true, AGENT_TOOLS);
    expect(hard).toContain('If the work is already complete, say so and stop');
  });

  it('falls back to a generic message for a reasoning loop with no tight read repeat', () => {
    // The agent-mode reasoning-loop arm passes an empty `looping` (each read paged a fresh region /
    // the same grep kept returning 0 matches, so ReadTrace saw no repeat). The ledger must still fire
    // a stop directive without naming any file, and keep the blocker escape for the can't-find case.
    const soft = buildAgentLoopLedger([], false, AGENT_TOOLS);
    expect(soft).toContain('repeated the same reasoning and searches');
    expect(soft).not.toContain('identical bytes'); // file-specific phrasing suppressed
    expect(soft).toContain('Decide from what you already have');
    expect(soft).toContain('If something is genuinely missing');
    expect(soft).toContain('a symbol your searches cannot find is what is missing');
    expect(soft).not.toContain('PAUSED');

    const hard = buildAgentLoopLedger([], true, AGENT_TOOLS);
    expect(hard).toContain('repeated the same reasoning and searches');
    expect(hard).toContain('PAUSED');
    expect(hard).toContain('Make the edit');
  });

  it('names a remedy the turn actually has when there are no edit tools', () => {
    // #391: in a bash-only mode "make the edit with the edit/write tools" is a pointer at two tools
    // the model cannot see, and a model told to reach for an absent tool reaches for nothing.
    // Flattened: the hand-wrapping is presentation, the content is the invariant.
    const hard = buildAgentLoopLedger([], true, MINIMAL_TOOLS).replace(/\n/g, ' ');
    expect(hard).toContain('PAUSED');
    expect(hard).not.toContain('edit/write');
    expect(hard).toContain('running the command that applies it');
    // The escapes that need no tool at all survive in every mode.
    expect(hard).toContain('If something is genuinely missing, say what is missing and stop');
    expect(hard).toContain('If the work is already complete, say so and stop');
  });
});

describe('withdrawal text follows the turn tool list', () => {
  it('names only the inspection surface the mode actually has', () => {
    expect(withdrawnToolsPhrase(AGENT_TOOLS)).toBe(
      'inspection tools (read/grep/glob/list, and read-only shell commands like grep/cat/tail)',
    );
    // Minimal mode has no read/grep/glob/list to pause, so it must not claim to have paused them.
    expect(withdrawnToolsPhrase(MINIMAL_TOOLS)).toBe(
      'read-only shell commands (grep/cat/tail and similar inspection)',
    );
    // Plan mode's default list is the other way round: the named tools, no shell.
    expect(withdrawnToolsPhrase(new Set(['read', 'grep', 'glob', 'list']))).toBe(
      'inspection tools (read/grep/glob/list)',
    );
  });

  it('picks the remedy from the tools on offer', () => {
    expect(withdrawalRemedy(AGENT_TOOLS)).toContain('edit/write tools');
    expect(withdrawalRemedy(MINIMAL_TOOLS)).toContain('running the command that applies it');
    // Neither an editor nor a shell: the remedy has to be one that needs no tool.
    expect(withdrawalRemedy(CHAT_TOOLS)).toBe('Answer from what you already have');
  });

  it("pins agent mode's refusal and ledger bytes", () => {
    // House rule: a change that only adds a new mode must not move the bytes of the existing one,
    // or every measurement taken against the old text silently stops comparing. Moved deliberately
    // three times: once to say when reading comes back (the pause-is-temporary A/B), again to port
    // #1325's numbered steps and ask_user-aware way out, and again to say how to come back (read
    // only the lines the edit needs, then edit in that round) — the refusal payload is the one text
    // still in the request at the round the pause lifts.
    expect(buildWithdrawalDirective(AGENT_TOOLS)).toBe(
      '(reika: this is deliberate, not a fault. inspection tools (read/grep/glob/list, and read-only ' +
        'shell commands like grep/cat/tail) are paused because the work has repeated without making ' +
        'progress. Sending this call again now gets this same reply, so do not retry it. Make the ' +
        'edit the task requires with the edit/write tools. If the work is already complete, say so ' +
        'and stop. If something is genuinely missing, say what is missing and stop. The pause is ' +
        'temporary: reading comes back once an edit to an existing file lands (a new file does not ' +
        'count), or after a few rounds. If you do still need to re-read then, fetch only the lines ' +
        'the edit needs and make the edit in that same round.)',
    );
    expect(buildAgentLoopLedger([], true, AGENT_TOOLS)).toContain(
      'Reading and searching are now PAUSED.\nDo this next — the first that applies:\n' +
        '1. Make the edit the task requires with the edit/write tools, using what you have already read.\n' +
        '2. If the work is already complete, say so and stop.\n' +
        '3. If something is genuinely missing, say what is missing and stop.\n' +
        'The pause is temporary: reading comes back once an edit to an existing file lands (a new file does not count), or after a few rounds. If you do still need to re-read then, fetch only the lines the edit needs and make the edit in that same round.',
    );
  });

  it('names ask_user only when the turn has it, and never doubles the chat remedy', () => {
    const withAsk: ReadonlySet<string> = new Set([...AGENT_TOOLS, 'ask_user']);
    expect(buildWithdrawalDirective(withAsk)).toContain(
      'call ask_user and say what is missing in one line',
    );
    expect(buildWithdrawalDirective(AGENT_TOOLS)).not.toContain('ask_user');
    expect(buildAgentLoopLedger([], true, withAsk)).toContain('call ask_user');
    expect(buildAgentLoopLedger([], false, withAsk)).toContain('call ask_user');
    // Chat mode has no act tool, so the remedy already says "from what you already have".
    const chat = buildAgentLoopLedger([], false, CHAT_TOOLS).replace(/\n/g, ' ');
    expect(chat).toContain(
      'Repeating them will not surface anything new. Answer from what you already have.',
    );
    expect(chat).toContain('If something is genuinely missing, say what is missing and stop.');
  });

  // A failed edit also lifts the hold; saying so would let a junk edit buy the reads back.
  it('says when reading returns, and never that a failed edit lifts the pause', () => {
    for (const tools of [AGENT_TOOLS, MINIMAL_TOOLS, CHAT_TOOLS]) {
      const s = buildWithdrawalDirective(tools);
      expect(s).toContain('The pause is temporary');
      expect(s).not.toMatch(/fail/i);
    }
    expect(withdrawalReturn(MINIMAL_TOOLS)).toContain('a command changes an existing file');
    expect(withdrawalReturn(CHAT_TOOLS)).toBe(
      'The pause is temporary: reading comes back after a few rounds.',
    );
  });

  it('builds a directive that points at nothing absent', () => {
    const agent = buildWithdrawalDirective(AGENT_TOOLS);
    expect(agent).toContain('read/grep/glob/list');
    expect(agent).toContain('edit/write tools');

    const minimal = buildWithdrawalDirective(MINIMAL_TOOLS);
    // The whole point: no phantom tool names anywhere in the sentence.
    for (const absent of ['read/grep/glob/list', 'edit/write', 'glob', 'list']) {
      expect(minimal).not.toContain(absent);
    }
    expect(minimal).toContain('read-only shell commands (grep/cat/tail and similar inspection)');
    expect(minimal).toContain('running the command that applies it');
    // Still says what it is and how to get out of it.
    expect(minimal).toContain('are paused because the work has repeated without making progress');
    expect(minimal).toContain('say so and stop');
  });
});

describe('buildConvergeSteer', () => {
  it('names the self-questioning spiral and pushes the model to commit and act', () => {
    const s = buildConvergeSteer();
    expect(s).toContain('--- reika status'); // a status directive, not user input
    expect(s).toMatch(/overcomplicate/i);
    expect(s).toMatch(/commit to one concrete action/i);
    expect(s).toMatch(/make the edit|final answer/i); // the two acceptable exits
    expect(s).toMatch(/second-guess|re-question/i); // names the failure mode
  });
});

describe('liftsWithdrawal', () => {
  const change = (kind: 'modified' | 'created' | 'deleted') => ({
    files: [{ path: 'a.ts', kind, hunks: [], added: 1, removed: 0 }],
    more: 0,
  });

  it('lifts on an edit or a command that changed an existing file', () => {
    expect(liftsWithdrawal('edit', undefined)).toBe(true);
    expect(liftsWithdrawal('bash', change('modified'))).toBe(true);
    expect(liftsWithdrawal('bash', change('deleted'))).toBe(true);
  });

  // A model wrote `.read-unblock` to get its reads back; a new file is not progress.
  it('does not lift on a new file, by write or by command', () => {
    expect(liftsWithdrawal('write', undefined)).toBe(false);
    expect(liftsWithdrawal('bash', change('created'))).toBe(false);
    expect(liftsWithdrawal('bash', undefined)).toBe(false);
  });
});

describe('holdWithdrawal (#808)', () => {
  const base = { since: 10, mutated: false, editRecovery: false };

  it('holds a withdrawal after the loop goes quiet, until the cap', () => {
    expect(holdWithdrawal({ ...base, round: 11 })).toBe(true);
    expect(holdWithdrawal({ ...base, round: 10 + WITHDRAW_HOLD_ROUNDS - 1 })).toBe(true);
    expect(holdWithdrawal({ ...base, round: 10 + WITHDRAW_HOLD_ROUNDS })).toBe(false);
  });

  it('lifts once the tree has changed', () => {
    expect(holdWithdrawal({ ...base, round: 11, mutated: true })).toBe(false);
  });

  it('lifts for edit-recovery, which needs reads', () => {
    expect(holdWithdrawal({ ...base, round: 11, editRecovery: true })).toBe(false);
  });

  it('holds nothing when no withdrawal is in force', () => {
    expect(holdWithdrawal({ ...base, since: undefined, round: 11 })).toBe(false);
  });
});

describe('shouldWithdrawInspection', () => {
  const base = { editRecovery: false };

  it('does not withdraw before the loop has persisted LOOP_WITHDRAW_AFTER rounds', () => {
    expect(shouldWithdrawInspection({ ...base, loopActiveRounds: 1 })).toBe(false);
  });

  it('withdraws a pre-edit read loop (the original explore→act case)', () => {
    expect(shouldWithdrawInspection({ ...base, loopActiveRounds: 2 })).toBe(true);
  });

  it('withdraws a post-edit read loop — landing an edit does not license re-reading forever', () => {
    // The kimi-k3 case: five successful edits, then App.tsx:600-659 re-read NINE times with no edit
    // failing. `editingStarted` kept withdrawal off for the whole tail of the turn. The detector
    // already demands 3 identical recent passes, which no genuine post-aging refetch reaches.
    expect(shouldWithdrawInspection({ ...base, loopActiveRounds: 5 })).toBe(true);
  });

  it('withdraws a reasoning loop even post-edit — re-reading rumination is not edit-recovery', () => {
    // Observed: model edited 5×, then looped re-reading one router file at crossSim=1.0.
    expect(shouldWithdrawInspection({ ...base, loopActiveRounds: 2 })).toBe(true);
  });

  it('does NOT withdraw during edit-recovery — the model needs reading to fix old_string', () => {
    // The chat.ts case: failed edit (old_string not in file) + crossSim=1.0; withdrawing reading only
    // forces more failing edits. The edit-recovery dead-end is handled by the graceful stop instead.
    expect(shouldWithdrawInspection({ loopActiveRounds: 4, editRecovery: true })).toBe(false);
  });
});
