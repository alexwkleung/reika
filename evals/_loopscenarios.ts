import type { Mode } from '../src/types.js';
import type { ApprovalAnswer } from '../src/types.js';
import type { ChatBody, ScriptedCall, ScriptedReply } from './harnessbench.js';

// The scripted turns `loop-compare.ts` runs through two builds. Each names the path it is for and
// what its trace must (and must not) contain, because a scenario that stops short of its path still
// compares equal and proves nothing.

// `abort` presses ctrl-c: once this reply has streamed, which hands the loop a partial reply, or
// before the server answers at all. Neither makes `callModel` throw: it returns what it has, so the
// loop's `catch` exits for an aborted request cannot be reached from here.
export type Step = ScriptedReply & { abort?: 'after-text' | 'before-response' };

export type Scenario = {
  name: string;
  turns: { mode: Mode; prompt: string; compact?: boolean }[];
  // Replies per kind of request, taken in order. `main` is the turn's own rounds; a subagent's key
  // is the first word of its task.
  replies: Record<string, Step[]>;
  reaches: (string | RegExp)[];
  avoids?: (string | RegExp)[];
  window?: number;
  env?: Record<string, string>;
  approve?: (title: string) => ApprovalAnswer;
  // Ctrl-c this long after the named tool starts.
  abortDuringTool?: string;
  hostedSubagents?: boolean;
};

export function replyKey(body: ChatBody): string {
  const text = JSON.stringify(body.messages);
  const firstUser = body.messages.find(m => m.role === 'user')?.content;
  const task = typeof firstUser === 'string' ? /^(SUB\w+)/.exec(firstUser)?.[1] : undefined;
  if (task) return task;
  // By the directive, not by tool_choice: a failed request is retried without that field.
  if (text.includes('plan request (reika')) return 'plan';
  return text.includes('Tools are withdrawn for this one reply') ? 'note' : 'main';
}

const call = (name: string, args: Record<string, unknown>): ScriptedCall => ({ name, args });
const calls = (...toolCalls: ScriptedCall[]): Step => ({
  reasoning: `Next I need ${toolCalls.map(c => `${c.name} ${Object.values(c.args)[0]}`).join(', ')}.`,
  toolCalls,
});
const read = (path: string): Step => calls(call('read', { path }));
const bash = (command: string): Step => calls(call('bash', { command }));
const edit = (path: string, old_string: string, new_string: string): Step =>
  calls(call('edit', { path, old_string, new_string }));
const say = (content: string): Step => ({ content });

export const MODULES = ['parser', 'lexer', 'render', 'config', 'cache', 'router'];
export const SMALL = Array.from({ length: 7 }, (_, i) => `f${i}`);

// Prose beside each call: a shed cannot drop it, so a small window has to fold.
const readModules = MODULES.map(m => ({
  ...read(`src/${m}.ts`),
  content: `The ${m} module is next. `.repeat(130),
}));
const readSmall = SMALL.map(f => read(`src/${f}.ts`));
const SEED = 'acc + value * 1, 0';
// One line off the file, so the failure names a divergence rather than an absent block.
const DIVERGED =
  '  // step 0 of the lexer pipeline folds its input into a running total\n' +
  '  return input.reduce((acc, value) => acc + value * 1, 99);';
const CIRCLING =
  'The edit did not match, so the text in the file must differ from what I sent. Let me look at the ' +
  'file again and compare the seed on the first step with the one I wrote, then send the edit again ' +
  'with the exact line, because the seed is the only part that has to change in this function.';
const NOTE = say('- `src/parser.ts` seeds step 0 from 0.\n\nStill open: change the seed to 1.');
const PLAN = '1. Change `src/f0.ts` to export 10.\n2. Update `src/f1.ts` to export 11.';
const folds = {
  window: 14_000,
  turns: [{ mode: 'agent' as const, prompt: 'Fix the seed of parserStep0.' }],
};
const triggered = {
  window: 4500,
  env: { REIKA_TRIGGERED_PLAN: '1' },
  turns: [{ mode: 'agent' as const, prompt: 'Refactor the f files.' }],
};

export const SCENARIOS: Scenario[] = [
  {
    name: 'edit-and-check',
    turns: [
      { mode: 'agent', prompt: 'Seed parserStep0 from 1.' },
      { mode: 'agent', prompt: 'What did you change?' },
    ],
    replies: {
      main: [
        calls(call('grep', { pattern: 'parserStep0', path: 'src' }), call('list', { path: 'src' })),
        read('src/parser.ts'),
        edit('src/parser.ts', SEED, 'acc + value * 1, 1'),
        bash('grep -c export src/parser.ts'),
        say('parserStep0 now seeds from 1.'),
        say('The seed in src/parser.ts.'),
      ],
    },
    reaches: ['Edited src/parser.ts'],
  },
  {
    name: 'read-loop',
    turns: [{ mode: 'agent', prompt: 'Explain parser.ts.' }],
    replies: {
      main: [...Array.from({ length: 9 }, () => read('src/parser.ts')), say('It folds numbers.')],
    },
    reaches: ['read paused'],
  },
  {
    name: 'failed-edit',
    turns: [{ mode: 'agent', prompt: 'Change the lexer seed.' }],
    replies: {
      main: [
        read('src/lexer.ts'),
        edit('src/lexer.ts', 'return input.fold(() => 0)', 'return 1'),
        edit('src/lexer.ts', 'return input.fold(() => 0)', 'return 1'),
        edit('src/lexer.ts', SEED, 'acc + value * 1, 1'),
        say('Fixed.'),
      ],
    },
    reaches: ['Edited src/lexer.ts'],
  },
  {
    name: 'edit-during-pause',
    turns: [{ mode: 'agent', prompt: 'Seed parserStep0 from 1.' }],
    replies: {
      main: [
        // Reading is paused from the fourth round, and the edit has to be that round: two rounds on,
        // the pause would run out without it.
        ...Array.from({ length: 3 }, () => read('src/parser.ts')),
        edit('src/parser.ts', SEED, 'acc + value * 1, 1'),
        read('src/parser.ts'),
        read('src/lexer.ts'),
        say('Seeded from 1.'),
      ],
    },
    reaches: [/loop-active .*withdrawn=true/, 'Edited src/parser.ts'],
  },
  {
    name: 'stuck-after-failed-edit',
    turns: [{ mode: 'agent', prompt: 'Change the lexer seed.' }],
    replies: {
      main: [
        read('src/lexer.ts'),
        edit('src/lexer.ts', DIVERGED, 'return 1;'),
        ...Array.from({ length: 9 }, () => ({ ...read('src/lexer.ts'), reasoning: CIRCLING })),
        say('Stuck.'),
      ],
    },
    reaches: ['edit-recovery-grounding', 'edit-recovery-stuck'],
  },
  {
    name: 'plan-then-implement',
    turns: [
      { mode: 'plan', prompt: 'Plan changing f0 and f1.' },
      { mode: 'agent', prompt: 'Execute the plan above.' },
    ],
    replies: {
      main: [
        read('src/f0.ts'),
        read('src/f1.ts'),
        say(PLAN),
        // Blind, since the handoff folded the plan's reads: read-first sends it back.
        edit('src/f0.ts', 'a0 = 0', 'a0 = 10'),
        read('src/f0.ts'),
        edit('src/f0.ts', 'a0 = 0', 'a0 = 10'),
        // Stops with step 2 open: the plan gate sends it back.
        say('Done.'),
        read('src/f1.ts'),
        edit('src/f1.ts', 'a1 = 1', 'a1 = 11'),
        say('Both steps are done.'),
      ],
    },
    reaches: [/"planFinal":true/, 'Edited src/f1.ts'],
  },
  {
    name: 'grind',
    turns: [{ mode: 'grind', prompt: 'Set a0 to 10.' }],
    replies: {
      main: [
        read('src/f0.ts'),
        edit('src/f0.ts', 'a0 = 0', 'a0 = 10'),
        bash('cat src/f0.ts'),
        say('a0 is 10.'),
      ],
    },
    reaches: ['Edited src/f0.ts'],
  },
  {
    name: 'fold-with-note',
    ...folds,
    replies: {
      main: [...readModules, edit('src/parser.ts', SEED, 'acc + value * 1, 1'), say('Fixed.')],
      note: [NOTE, NOTE, NOTE, NOTE],
    },
    reaches: [/"compactionNote":true/, 'compaction removed='],
  },
  {
    name: 'note-empty-then-retried',
    ...folds,
    replies: {
      main: [...readModules, say('Done.')],
      note: [read('src/parser.ts'), NOTE, NOTE, NOTE, NOTE],
    },
    reaches: ['retried=1', /"compactionNote":true/],
  },
  {
    name: 'note-request-fails',
    ...folds,
    replies: {
      main: [...readModules, say('Done.')],
      note: Array.from({ length: 8 }, () => ({ failWith: 400 })),
    },
    reaches: ['compaction-report failed', 'compaction removed='],
  },
  {
    name: 'note-aborted',
    ...folds,
    replies: { main: [...readModules, say('Done.')], note: [{ ...NOTE, abort: 'after-text' }] },
    reaches: ['(aborted)', /tool_choice=none/],
    avoids: [/"compactionNote":true/],
  },
  {
    name: 'note-aborted-before-response',
    ...folds,
    replies: {
      main: [...readModules, say('Done.')],
      note: [{ ...NOTE, abort: 'before-response' }],
    },
    reaches: ['(aborted)', /tool_choice=none/],
    avoids: [/"compactionNote":true/],
  },
  {
    name: 'note-retry-aborted',
    ...folds,
    replies: {
      main: [...readModules, say('Done.')],
      note: [read('src/parser.ts'), { ...NOTE, abort: 'after-text' }],
    },
    reaches: ['asking again', '(aborted)'],
    avoids: [/"compactionNote":true/],
  },
  {
    name: 'manual-compact',
    turns: [
      { mode: 'agent', prompt: 'Look at the parser and lexer.' },
      { mode: 'agent', prompt: '', compact: true },
      { mode: 'agent', prompt: 'And now?' },
    ],
    window: 16_000,
    replies: {
      main: [...readModules, say('Read both.'), say('Nothing left.')],
      note: [NOTE, NOTE],
    },
    reaches: [/"compactionNote":true/],
  },
  {
    name: 'triggered-plan-accepted',
    ...triggered,
    replies: {
      main: [
        ...readSmall,
        read('src/f0.ts'),
        edit('src/f0.ts', 'a0 = 0', 'a0 = 10'),
        read('src/f1.ts'),
        edit('src/f1.ts', 'a1 = 1', 'a1 = 11'),
        say('Done.'),
      ],
      plan: [say(PLAN)],
    },
    reaches: [/triggered-plan reason=\w+ files=\d+ steps=2/, /"planFinal":true/],
  },
  {
    name: 'triggered-plan-declined',
    ...triggered,
    replies: { main: [...readSmall, say('Nothing to change.')], plan: [say('no plan')] },
    reaches: [/triggered-plan reason=\w+ files=\d+ rejected/],
  },
  {
    name: 'triggered-plan-request-fails',
    ...triggered,
    replies: {
      main: [...readSmall, say('Done.')],
      plan: Array.from({ length: 4 }, () => ({ failWith: 400 })),
    },
    reaches: ['triggered-plan failed'],
  },
  {
    name: 'triggered-plan-aborted',
    ...triggered,
    replies: { main: [...readSmall, say('Done.')], plan: [{ ...say(PLAN), abort: 'after-text' }] },
    reaches: ['(aborted)', 'asking the model for a plan'],
    avoids: [/"planFinal":true/],
  },
  {
    name: 'triggered-plan-aborted-before-response',
    ...triggered,
    replies: {
      main: [...readSmall, say('Done.')],
      plan: [{ ...say(PLAN), abort: 'before-response' }],
    },
    reaches: ['(aborted)', 'asking the model for a plan'],
    avoids: [/"planFinal":true/],
  },
  {
    name: 'approval-declined',
    turns: [{ mode: 'agent', prompt: 'Set a0 to 10.' }],
    replies: {
      main: [
        read('src/f0.ts'),
        edit('src/f0.ts', 'a0 = 0', 'a0 = 10'),
        bash('echo second'),
        say('Understood.'),
      ],
    },
    approve: title => (/f0\.ts/.test(title) ? { feedback: 'use 12 instead' } : true),
    reaches: ['declined', 'use 12 instead'],
  },
  {
    name: 'abort-during-tool',
    turns: [
      { mode: 'agent', prompt: 'Run the slow check.' },
      { mode: 'agent', prompt: 'Carry on.' },
    ],
    replies: {
      main: [
        calls(call('bash', { command: 'sleep 20' }), call('read', { path: 'src/f0.ts' })),
        say('Carried on.'),
      ],
    },
    abortDuringTool: 'bash',
    reaches: ['not run — the user stopped the turn'],
  },
  {
    name: 'subagent',
    turns: [{ mode: 'agent', prompt: 'Trace the parser.' }],
    replies: {
      main: [
        // The sibling read is held, since a subagent call is exclusive in its round.
        calls(
          call('subagent', { task: 'SUBONE trace src/parser.ts and src/lexer.ts' }),
          call('read', { path: 'src/f0.ts' }),
        ),
        say('The parser folds.'),
      ],
      SUBONE: [read('src/parser.ts'), say('parserStep0 folds from 0 in src/parser.ts.')],
    },
    reaches: ['subagent start', 'parserStep0 folds from 0'],
  },
  {
    name: 'parallel-subagents',
    turns: [{ mode: 'agent', prompt: 'Update f0 and f1.' }],
    hostedSubagents: true,
    replies: {
      main: [
        calls(
          call('subagent', { task: 'SUBONE set a0 to 10 in src/f0.ts' }),
          call('subagent', { task: 'SUBTWO set a1 to 11 in src/f1.ts' }),
        ),
        say('Both updated.'),
      ],
      SUBONE: [read('src/f0.ts'), edit('src/f0.ts', 'a0 = 0', 'a0 = 10'), say('f0 is done.')],
      SUBTWO: [read('src/f1.ts'), edit('src/f1.ts', 'a1 = 1', 'a1 = 11'), say('f1 is done.')],
    },
    reaches: [/parallel-subagents n=2/, 'Edited src/f1.ts'],
  },
];
