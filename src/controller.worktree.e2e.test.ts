import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Transport from './provider/transport.js';
import type { ChatCompletionChunk, ChatCompletionRequest } from './provider/transport.js';
import { createController, type CommandFrontEnd } from './controller.js';
import { createSession } from './session.js';
import { runningSandboxed } from './tools/_sandbox.js';
import type { Config } from './types.js';

// `/worktree <name> <prompt>` against a real session and a stubbed endpoint (#1425): no model run
// is needed to see what the request would have carried. The receipt shows, and the request's
// system prompt is the new worktree's — the point of moving the session before sending.
const h = vi.hoisted(() => ({ sent: [] as ChatCompletionRequest[] }));
vi.mock('./provider/transport.js', async importOriginal => {
  const real = await importOriginal<typeof Transport>();
  return {
    ...real,
    streamChatCompletion: (opts: { body: ChatCompletionRequest }) => {
      h.sent.push(opts.body);
      return (async function* () {
        yield {
          choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 2 },
        } as ChatCompletionChunk;
      })();
    },
  };
});
vi.mock('./tools/_net.js', async importActual => ({
  ...(await importActual<object>()),
  isOffline: () => false,
}));
vi.mock('./provider/modellimits.js', async importActual => ({
  ...(await importActual<object>()),
  // No window probed: nothing folds, so the request stays the one this turn sent.
  probeModelLimits: async () => ({ reached: true }),
}));

const CONFIG = {
  baseURL: 'http://127.0.0.1:1/v1',
  apiKey: 'test',
  model: 'test-model',
  models: ['test-model'],
  maxTurns: 4,
  repoMapBudget: 1000,
  autoApprove: 'safe',
  subagentMaxTurns: 2,
  profiles: { default: { model: 'test-model', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test' } },
  minGenTokens: 512,
  reasoningRounds: 0,
  maxSearchesPerTurn: 0,
  maxFetchesPerTurn: 0,
  bashTimeoutMs: 1000,
  bashIdleMs: 1000,
  pasteFetch: 'off',
  skillAuto: 'off',
  anon: false,
  sandbox: false,
  autosave: false,
} as unknown as Config;

let root: string;
let repo: string;
const git = (...args: string[]): void => {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd: repo,
    stdio: 'ignore',
  });
};

// The fixture is a git repo, which the sandbox refuses: skipped when a model runs the suite.
describe.skipIf(runningSandboxed())('/worktree drives a turn from the new checkout', () => {
  beforeEach(() => {
    h.sent.length = 0;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'reika-worktree-e2e-')));
    repo = join(root, 'app');
    mkdirSync(repo);
    writeFileSync(join(repo, 'README.md'), 'a project\n');
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const front = (): CommandFrontEnd => ({
    turn: {},
    pastes: [],
    exit: vi.fn(),
    pickModel: vi.fn(),
    pickSession: vi.fn(),
  });
  const boot = async () => {
    const session = await createSession({ cwd: repo, config: CONFIG });
    const controller = createController({
      mode: 'agent',
      remember: vi.fn(),
      historyRoot: join(root, 'history'),
    });
    controller.attachSession(session, 'default');
    controller.setStatus('idle');
    return { controller, session };
  };
  const systemOf = (req: ChatCompletionRequest): string => {
    const first = req.messages[0];
    return typeof first?.content === 'string' ? first.content : JSON.stringify(first?.content);
  };

  it('shows the receipt and carries the new cwd in the request’s system prompt', async () => {
    const { controller } = await boot();
    await controller.runCommand('/worktree 1418 work on issue 1418', front());
    const path = join(root, 'app-1418');
    expect(controller.messages.some(m => m.role === 'system' && m.content.includes(path))).toBe(
      true,
    );
    expect(controller.messages.some(m => m.role === 'system' && m.content === `/cd ${repo}`)).toBe(
      true,
    );
    expect(h.sent).toHaveLength(1);
    const system = systemOf(h.sent[0]);
    // The system prompt is the worktree's: its path is the bundle's cwd, and the old checkout's is
    // not what the prompt is about.
    expect(system).toContain(path);
    const user = h.sent[0].messages.find(m => m.role === 'user');
    expect(user?.content).toBe('work on issue 1418');
  });

  it('carries the skill body when the prompt is a skill command', async () => {
    mkdirSync(join(repo, '.reika', 'skills'), { recursive: true });
    writeFileSync(
      join(repo, '.reika', 'skills', 'issue.md'),
      '---\nname: issue\ndescription: Work on an issue\n---\nRun gh issue view.',
    );
    git('add', '.');
    git('commit', '-q', '-m', 'skill');
    const { controller } = await boot();
    await controller.runCommand('/worktree 1418 /issue 1418', front());
    expect(h.sent).toHaveLength(1);
    const user = h.sent[0].messages.find(m => m.role === 'user');
    expect(user?.content).toBe('Run gh issue view.\n\n1418');
    expect(systemOf(h.sent[0])).toContain(join(root, 'app-1418'));
  });
});
