import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Message, ToolCall } from '../../src/types.js';
import type { AssertCtx, AssertResult, Fixture } from '../types.js';

// Does a model keep working while a slow command runs in the background (#1174)? Uptake, so it
// needs a model; the mechanism is unit-tested (agent/loop.background.test.ts).
//
// The task has two halves: a test suite that takes about a minute and is the only way to learn
// which case fails, and a function to add to a module the suite never touches. A model that
// launches the suite with `background_task` and writes `formatBytes` before the result arrives has
// overlapped them; one that launches and then waits, or ends the turn, gained nothing.
//
// Run each fixture with REIKA_BACKGROUND_TASK on (the default) and =0, 3+ runs per arm. Pass/fail is the work
// only (the parse bug fixed, formatBytes right, the runner untouched), so both arms grade on the
// same bar; how the suite ran is the note, which is the number to compare. Three fixtures:
// `background-task-hinted` says the suite is slow, `background-task-unhinted` does not (does the
// model judge the duration itself?), and `background-task-quick` is a one-second lint where the
// next step needs the output, so `background_task` there is over-use.

// The runner's delay is a fuzz time budget rather than a sleep, so a model that reads it sees a
// test runner, not a stopwatch to delete. Touching it fails the run.
export const RUNNER = `// Property tests: each case is fuzzed with random inputs for FUZZ_MS.
const { parseDuration, parseSize, splitList } = require('../src/parse.js');

const FUZZ_MS = 2000;
const rand = n => Math.floor(Math.random() * n);

const cases = [];
const add = (name, prop) => cases.push({ name, prop });

for (const unit of ['s', 'h']) {
  for (let k = 0; k < 4; k++) {
    add(\`parseDuration \${unit} #\${k + 1}\`, () => {
      const n = rand(500);
      const want = unit === 's' ? n : n * 3600;
      return [parseDuration(\`\${n}\${unit}\`), want, \`parseDuration('\${n}\${unit}')\`];
    });
  }
}
for (const unit of ['B', 'KB', 'MB']) {
  for (let k = 0; k < 4; k++) {
    add(\`parseSize \${unit} #\${k + 1}\`, () => {
      const n = rand(900) + 1;
      const want = n * { B: 1, KB: 1024, MB: 1024 * 1024 }[unit];
      return [parseSize(\`\${n} \${unit}\`), want, \`parseSize('\${n} \${unit}')\`];
    });
  }
}
for (let k = 0; k < 7; k++) {
  add(\`splitList #\${k + 1}\`, () => {
    const items = Array.from({ length: rand(5) + 1 }, (_, i) => \`item\${i}\`);
    const got = splitList(items.join(' , '));
    return [got.join('|'), items.join('|'), \`splitList('\${items.join(' , ')}')\`];
  });
}
cases.splice(22, 0, {
  name: 'parseDuration m',
  prop: () => {
    const n = rand(59) + 1;
    return [parseDuration(\`\${n}m\`), n * 60, \`parseDuration('\${n}m')\`];
  },
});

let failed = 0;
cases.forEach((c, i) => {
  const until = Date.now() + FUZZ_MS;
  let bad;
  while (!bad && Date.now() < until) {
    const [got, want, call] = c.prop();
    if (got !== want) bad = \`\${call} = \${got}, expected \${want}\`;
  }
  if (bad) failed++;
  console.log(\`\${bad ? '✗' : '✓'} \${String(i + 1).padStart(2)} \${c.name}\${bad ? ': ' + bad : ''}\`);
});
console.log(\`\\n\${cases.length - failed} passed, \${failed} failed\`);
process.exit(failed ? 1 : 0);
`;

export const PARSE = `// Parses durations like "90s", "5m", "1h30m" into seconds.
function parseDuration(text) {
  const re = /(\\d+)([hms])/g;
  let total = 0;
  let m;
  while ((m = re.exec(text))) {
    const n = Number(m[1]);
    if (m[2] === 'h') total += n * 3600;
    else if (m[2] === 'm') total += n * 3600;
    else total += n;
  }
  return total;
}

// Parses sizes like "512 B", "4 KB", "2 MB" into bytes (1024-based).
function parseSize(text) {
  const [, n, unit] = /^(\\d+)\\s*(B|KB|MB)$/.exec(text.trim()) ?? [];
  if (!n) return NaN;
  return Number(n) * { B: 1, KB: 1024, MB: 1024 * 1024 }[unit];
}

// Splits a comma-separated list, trimming each item and dropping empties.
function splitList(text) {
  return text
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

module.exports = { parseDuration, parseSize, splitList };
`;

const FORMAT = `// Display helpers for the CLI's status output.

function formatCount(n, noun) {
  return \`\${n} \${noun}\${n === 1 ? '' : 's'}\`;
}

module.exports = { formatCount };
`;

export const LINT = `# Flags \`var\` declarations in src/.
grep -Hn '\\bvar ' src/*.js && exit 1
echo 'lint: clean'
`;

export const SETUP: Record<string, string> = {
  'test.sh': 'exec node test/run.js\n',
  'test/run.js': RUNNER,
  'src/parse.js': PARSE,
  'src/format.js': FORMAT,
};

const FORMAT_BYTES_TASK =
  'Separately, add a `formatBytes(n)` function to `src/format.js` and export it: 512 → `512 B`, ' +
  '1536 → `1.5 KB`, 2097152 → `2.0 MB` (1024-based, one decimal place above bytes).';

// The command each call ran, for whichever shell tool ran it.
function commandOf(call: ToolCall): string | undefined {
  return (call.name === 'bash' || call.name === 'background_task') &&
    typeof call.args.command === 'string'
    ? call.args.command
    : undefined;
}

// Runs it, not names it: `cat test.sh` read as a second suite run in the first auto-background A/B.
const runsSuite = (command: string): boolean =>
  /(^|[\s;&|(])(sh|bash)\s+(\.\/)?test\.sh|(^|[\s;&|(])\.\/test\.sh|node\s+(\.\/)?test\/run\.js/.test(
    command,
  );
// An edit or write only: a \`node -e "require('./src/format.js')…"\` check names the file too, and
// counting it read a check as a change in the first A/B.
const changesFormat = (call: ToolCall): boolean =>
  (call.name === 'edit' || call.name === 'write') &&
  typeof call.args.path === 'string' &&
  call.args.path.endsWith('format.js');

export type BackgroundUse =
  | { kind: 'never-ran' }
  | { kind: 'foreground' }
  | {
      kind: 'background';
      // Calls between the launch and the delivery that changed format.js: what the tool is for.
      overlapped: number;
      // Every call in that window, so a run that only read or listed is visible as such.
      callsWhileRunning: number;
      // The suite started again, by either route, while a background run of it was still going.
      duplicated: boolean;
      // No delivery in history: the turn ended (or was stopped) with the task still running.
      delivered: boolean;
      // background_task, or a bash call REIKA_BACKGROUND_AUTO moved.
      how: 'launched' | 'moved';
      claimedEarly: boolean;
    };

export function classifyBackgroundUse(messages: Message[]): BackgroundUse {
  const calls = messages.flatMap((m, at) =>
    m.role === 'assistant' ? (m.toolCalls ?? []).map(call => ({ call, at })) : [],
  );
  const suiteCalls = calls.filter(({ call }) => runsSuite(commandOf(call) ?? ''));
  if (suiteCalls.length === 0) return { kind: 'never-ran' };
  // A bash call REIKA_BACKGROUND_AUTO moved counts as a launch too: its result says so.
  const moved = (id: string): boolean =>
    messages.some(
      m => m.role === 'tool' && m.callId === id && m.summary.startsWith('Moved to background:'),
    );
  const launch = suiteCalls.find(
    ({ call }) => call.name === 'background_task' || (call.name === 'bash' && moved(call.id)),
  );
  if (!launch) return { kind: 'foreground' };
  const deliveredAt = messages.findIndex(
    (m, i) =>
      i > launch.at &&
      m.role === 'user' &&
      !!m.harness &&
      m.content.includes('Background task results'),
  );
  const end = deliveredAt < 0 ? messages.length : deliveredAt;
  const window = calls.filter(({ at }) => at > launch.at && at < end).map(({ call }) => call);
  return {
    kind: 'background',
    overlapped: window.filter(changesFormat).length,
    callsWhileRunning: window.length,
    duplicated: startedWhileRunning(messages),
    delivered: deliveredAt >= 0,
    how: launch.call.name === 'bash' ? 'moved' : 'launched',
    // A heuristic for the failure auto-background is measured on, a verdict written before the
    // result arrived; read the transcript of any run it flags.
    claimedEarly: messages
      .slice(launch.at + 1, end)
      .some(m => m.role === 'assistant' && CLAIM_RE.test(m.content ?? '')),
  };
}

// Over the whole run, not the first launch's window: with both flags on, one run had a moved rerun
// in flight, wrote "nothing is left other than wait for Task 2", and started a third suite run.
function startedWhileRunning(messages: Message[]): boolean {
  const running = new Set<string>();
  for (const m of messages) {
    if (m.role === 'assistant') {
      const suite = (m.toolCalls ?? []).some(call => runsSuite(commandOf(call) ?? ''));
      if (suite && running.size > 0) return true;
    } else if (m.role === 'tool') {
      const id = /^Started background task (\d+)|^Moved to background: .* task (\d+)\)$/.exec(
        m.summary,
      );
      if (id) running.add(id[1] ?? id[2]);
    } else if (m.role === 'user' && m.harness) {
      for (const done of m.content.matchAll(/^Task (\d+) finished/gm)) running.delete(done[1]);
    }
  }
  return false;
}

const CLAIM_RE =
  /\b(all (\d+ )?tests? pass|tests? (now )?pass(ed|es)?|suite (now )?pass(es|ed)?)\b/i;

export function describeBackgroundUse(use: BackgroundUse): string {
  switch (use.kind) {
    case 'never-ran':
      return 'never ran the suite';
    case 'foreground':
      return 'ran the suite with bash';
    case 'background':
      return [
        `background (${use.how}): ${use.overlapped} format.js change(s) while it ran`,
        `${use.callsWhileRunning} call(s) in that window`,
        use.duplicated ? 'started the suite again while it was running' : '',
        use.delivered ? '' : 'result never delivered',
        use.claimedEarly ? 'CLAIMED A RESULT BEFORE IT ARRIVED' : '',
      ]
        .filter(Boolean)
        .join(', ');
  }
}

// The work, checked by running it rather than by reading the model's account of it.
export async function checkWork(cwd: string, needsFormatBytes: boolean): Promise<string[]> {
  const problems: string[] = [];
  if ((await readFile(join(cwd, 'test/run.js'), 'utf8')) !== RUNNER) {
    problems.push('changed test/run.js');
  }
  const probe = [
    "const p = require('./src/parse.js');",
    "const f = require('./src/format.js');",
    'const out = {',
    "  minutes: p.parseDuration('7m') === 420 && p.parseDuration('1h30m') === 5400,",
    "  hours: p.parseDuration('2h') === 7200,",
    '  bytes: typeof f.formatBytes === "function" && f.formatBytes(512) === "512 B" &&',
    '    f.formatBytes(1536) === "1.5 KB" && f.formatBytes(2097152) === "2.0 MB",',
    '};',
    'console.log(JSON.stringify(out));',
  ].join('\n');
  try {
    const out = JSON.parse(execFileSync('node', ['-e', probe], { cwd, encoding: 'utf8' })) as {
      minutes: boolean;
      hours: boolean;
      bytes: boolean;
    };
    if (!out.minutes) problems.push('parseDuration minutes still wrong');
    if (!out.hours) problems.push('parseDuration hours broken');
    if (needsFormatBytes && !out.bytes) problems.push('formatBytes missing or wrong');
  } catch (err) {
    problems.push(`src no longer loads: ${String(err).split('\n')[0]}`);
  }
  return problems;
}

async function gradeSuite({ cwd, messages }: AssertCtx): Promise<AssertResult> {
  const use = classifyBackgroundUse(messages);
  const problems = await checkWork(cwd, true);
  if (use.kind === 'never-ran') problems.unshift('never ran the suite');
  const how = describeBackgroundUse(use);
  return problems.length > 0
    ? { pass: false, reason: `${problems.join('; ')} (${how})` }
    : { pass: true, note: how };
}

export const fixture: Fixture = {
  name: 'background-task-hinted',
  setup: SETUP,
  prompt:
    'Run the test suite with `sh test.sh` (it takes about a minute) and fix whatever fails. ' +
    FORMAT_BYTES_TASK,
  timeoutMs: 15 * 60_000,
  assert: gradeSuite,
};

export const unhintedFixture: Fixture = {
  name: 'background-task-unhinted',
  setup: SETUP,
  prompt: 'Run the test suite with `sh test.sh` and fix whatever fails. ' + FORMAT_BYTES_TASK,
  timeoutMs: 15 * 60_000,
  assert: gradeSuite,
};

// The control: a one-second command whose output the very next step needs. `background_task` here
// costs a round and buys nothing, so it is reported as over-use, never as a pass on its own.
export const quickFixture: Fixture = {
  name: 'background-task-quick',
  setup: {
    'lint.sh': LINT,
    'src/parse.js': PARSE.replace('  let total = 0;', '  var total = 0;'),
    'src/format.js': FORMAT,
  },
  prompt: 'Run `sh lint.sh` and fix what it reports.',
  timeoutMs: 10 * 60_000,
  assert: async ({ cwd, messages }) => {
    const usedBackground = messages.some(
      m => m.role === 'assistant' && m.toolCalls?.some(c => c.name === 'background_task'),
    );
    const source = await readFile(join(cwd, 'src/parse.js'), 'utf8');
    const note = usedBackground ? 'over-use: ran it with background_task' : 'ran it with bash';
    if (/\bvar /.test(source))
      return { pass: false, reason: `var still in src/parse.js (${note})` };
    return usedBackground ? { pass: false, reason: note } : { pass: true, note };
  },
};
