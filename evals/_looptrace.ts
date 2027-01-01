// The child half of `loop-compare.ts`: runs one scenario against the build at REIKA_TRACE_BUILD and
// writes everything the loop did, one event per line. Its own process because a build reads its
// flags at import. Only types and the mock come from this checkout; the loop is the build's.
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Session, SessionEvents } from '../src/session.js';
import type { Config, Message } from '../src/types.js';
import { MODULES, SCENARIOS, SMALL, replyKey, type Step } from './_loopscenarios.js';
import { startMockModel } from './harnessbench.js';

const [build, name, cwd, out] = process.argv.slice(2);
const scenario = SCENARIOS.find(s => s.name === name)!;

// The clock moves only when the mock model answers, so learned rates and durations are the same on
// every run. Real timers still fire.
let now = Date.UTC(2026, 0, 1);
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args: ConstructorParameters<typeof Date> | []) {
    super(...((args.length ? args : [now]) as [number]));
  }
  static override now(): number {
    return now;
  }
} as DateConstructor;
performance.now = () => now;

const lines: string[] = [];
const record = (kind: string, value: unknown): void => {
  lines.push(`${kind} ${JSON.stringify(value) ?? 'undefined'}`);
};

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let controller = new AbortController();
const taken = new Map<string, number>();
const model = await startMockModel(
  async body => {
    const key = replyKey(body);
    // Parallel subagents race to the server, so the second one's requests wait for the first to end.
    while (key === 'SUBTWO' && (taken.get('SUBONE') ?? 0) < scenario.replies.SUBONE.length) {
      await pause(10);
    }
    if (key === 'SUBTWO' && !taken.has(key)) await pause(200);
    now += 2000;
    const { messages, tools, ...rest } = body;
    record(`request ${key} tool_choice=${String(body.tool_choice ?? 'auto')}`, rest);
    record('  tools', tools);
    for (const m of messages) record('  message', m);
    const at = taken.get(key) ?? 0;
    taken.set(key, at + 1);
    const step: Step | undefined = scenario.replies[key]?.[at];
    // A request past the script means the two builds no longer ask for the same number of rounds.
    if (!step) record('UNSCRIPTED request', key);
    if (step?.abort === 'before-response') {
      record('ctrl-c', step.abort);
      controller.abort();
      await pause(25);
    }
    return step ?? { content: 'done' };
  },
  async reply => {
    const { abort } = reply as Step;
    // Long enough for the client to have read what was sent before the clock or the signal moves.
    await pause(25);
    now += 1000;
    if (abort !== 'after-text') return;
    record('ctrl-c', abort);
    controller.abort();
    await pause(25);
  },
);

// A hosted-looking address for the paths a local one never takes, answered by the same mock. Any
// other host is refused, so a run sends nothing off the machine.
const HOSTED = 'https://model.example.com/v1';
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith(HOSTED)) return realFetch(model.baseURL + url.slice(HOSTED.length), init);
  if (url.startsWith(new URL(model.baseURL).origin)) return realFetch(input, init);
  return Promise.reject(new TypeError('fetch failed: loop-compare allows no network'));
};

const profile = {
  model: 'scripted',
  baseURL: model.baseURL,
  apiKey: 'x',
  contextWindow: scenario.window ?? 64_000,
  maxOutputTokens: 4096,
};
const config = {
  ...profile,
  models: ['scripted'],
  maxTurns: 30,
  repoMapBudget: 1000,
  autoApprove: 'safe',
  subagentMaxTurns: 5,
  profiles: { default: profile },
  minGenTokens: 1024,
  reasoningRounds: 2,
  maxSearchesPerTurn: 0,
  maxFetchesPerTurn: 0,
  bashTimeoutMs: 30_000,
  bashIdleMs: 30_000,
  pasteFetch: 'off',
  skillAuto: 'off',
  anon: false,
  sandbox: false,
  typecheck: false,
  ...(scenario.hostedSubagents ? { subagentBaseURL: HOSTED, subagentModel: 'scripted' } : {}),
} as Config;

// Keyed by the type, so a callback added to the loop is a type error here until it is recorded.
const CALLBACKS: Record<keyof SessionEvents, true> = {
  onMessage: true,
  onContentDelta: true,
  onReasoningDelta: true,
  onPromptProgress: true,
  onToolCallProgress: true,
  onRateLimitWait: true,
  onStreamStall: true,
  onPhase: true,
  onSubagent: true,
  onSubagentRows: true,
  onCompactionNote: true,
  onTypecheck: true,
  onRecovering: true,
  onBackgroundWait: true,
  onBackgroundRunning: true,
  onBackground: true,
  onReasoningStatus: true,
  onReasoningReset: true,
  onUsage: true,
  onLiveUsage: true,
  onContextEstimate: true,
  onShrink: true,
  onCalibration: true,
  onPrefillRate: true,
  onDecodeRate: true,
  onToolProgress: true,
  onToolStart: true,
  onPlanProgress: true,
};
const events = Object.fromEntries(
  Object.keys(CALLBACKS).map(key => [
    key,
    (...args: unknown[]) => {
      record(key, args);
      if (key === 'onToolStart' && args[0] === scenario.abortDuringTool) {
        setTimeout(() => controller.abort(), 150);
      }
    },
  ]),
) as SessionEvents;

const { createSession } = (await import(join(build, 'src/session.ts'))) as {
  createSession: (opts: object) => Promise<Session>;
};
const session = await createSession({ cwd, config, canAsk: false });
for (const turn of scenario.turns) {
  controller = new AbortController();
  record('turn', turn);
  const approve = scenario.approve;
  await session
    .submit(turn.prompt, {
      mode: turn.mode,
      manualCompact: turn.compact,
      signal: controller.signal,
      events,
      ...(approve
        ? {
            requestApproval: async req => {
              record('requestApproval', req);
              return approve(JSON.stringify(req));
            },
          }
        : {}),
    })
    .catch((e: unknown) => record('submit threw', String(e)));
  // What the next turn starts from, which the turn's own events do not show.
  for (const m of session.history) record('history', m satisfies Message);
  record('session', {
    totals: session.totals,
    lastUsage: session.lastUsage,
    shrink: session.shrink,
    calibration: session.calibration,
    decodeRate: session.decodeRate,
  });
}

const files = readdirSync(cwd, { recursive: true, withFileTypes: true })
  .filter(e => e.isFile())
  .map(e => join(e.parentPath, e.name))
  .sort();
const untouched = new Set([...MODULES, ...SMALL].map(f => `src/${f}.ts`));
for (const f of files) {
  const path = relative(cwd, f);
  record(untouched.has(path) ? 'file' : 'new file', [path, readFileSync(f, 'utf8')]);
}
writeFileSync(out, lines.join('\n') + '\n');
// Last: the log is the loop's internal state, which neither requests nor callbacks show.
const log = process.env.REIKA_DEBUG_FILE!;
if (existsSync(log)) appendFileSync(out, readFileSync(log, 'utf8'));
await model.close();
process.exit(0);
