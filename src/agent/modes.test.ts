import { describe, expect, it } from 'vitest';
import {
  MODE_BANNERS,
  MODE_CYCLE,
  modeSide,
  nextMode,
  resolveModeCommand,
  turnMode,
} from './modes.js';

describe('nextMode — Shift+Tab cycling', () => {
  it('cycles agent → plan → minimal → vibe → grind → chat → basic → shell → agent', () => {
    expect(nextMode('agent')).toBe('plan');
    expect(nextMode('plan')).toBe('minimal');
    expect(nextMode('minimal')).toBe('vibe');
    expect(nextMode('vibe')).toBe('grind');
    expect(nextMode('grind')).toBe('chat');
    expect(nextMode('chat')).toBe('basic');
    expect(nextMode('basic')).toBe('shell');
    expect(nextMode('shell')).toBe('agent');
  });

  it('visits every mode exactly once per lap', () => {
    const seen = new Set<string>();
    let m = MODE_CYCLE[0];
    for (let i = 0; i < MODE_CYCLE.length; i++) {
      seen.add(m);
      m = nextMode(m);
    }
    expect(m).toBe(MODE_CYCLE[0]);
    expect(seen.size).toBe(MODE_CYCLE.length);
  });
});

describe('turnMode — what a turn is recorded as', () => {
  it('records the mode the turn runs in', () => {
    expect(turnMode('agent', 'agent')).toBe('agent');
    expect(turnMode('plan', 'plan')).toBe('plan');
    expect(turnMode('chat', 'chat')).toBe('chat');
  });

  it('honours a one-turn override — /implement from plan mode is an agent turn', () => {
    expect(turnMode('plan', 'agent')).toBe('agent');
  });

  it('records both vibe phases as vibe, not as the plan/agent turns they run as', () => {
    expect(turnMode('vibe', 'plan')).toBe('vibe');
    expect(turnMode('vibe', 'agent')).toBe('vibe');
  });
});

describe('modeSide', () => {
  it('gives chat and basic a side of their own and every other mode the shared one', () => {
    expect(modeSide('chat')).toBe('chat');
    expect(modeSide('basic')).toBe('basic');
    for (const mode of MODE_CYCLE.filter(m => m !== 'chat' && m !== 'basic')) {
      expect(modeSide(mode)).toBe('agent');
    }
  });
});

describe('basic mode routing', () => {
  it('runs as an agent turn with its own tool list and prompt flag', async () => {
    const { turnPromptMode, turnTools, isBasicPrompt } = await import('./modes.js');
    expect(turnPromptMode('basic')).toBe('agent');
    expect(isBasicPrompt('basic')).toBe(true);
    expect(isBasicPrompt('agent')).toBe(false);
    const lists = { agent: 'A', plan: 'P', chat: 'C', basic: 'B', minimal: 'M', grind: 'G' };
    expect(turnTools('basic', lists)).toBe('B');
    expect(turnTools('chat', lists)).toBe('C');
  });

  it('is a launch mode, persisted like the other work modes', async () => {
    const { resolveDefaultMode } = await import('../config.js');
    const { persistableMode } = await import('../laststate.js');
    const prior = process.env.REIKA_DEFAULT_MODE;
    process.env.REIKA_DEFAULT_MODE = 'basic';
    try {
      expect(resolveDefaultMode()).toBe('basic');
      expect(persistableMode('basic')).toBe('basic');
    } finally {
      if (prior === undefined) delete process.env.REIKA_DEFAULT_MODE;
      else process.env.REIKA_DEFAULT_MODE = prior;
    }
  });
});

describe('resolveModeCommand', () => {
  it('is null for a command that names no mode', () => {
    expect(resolveModeCommand('help', { mode: 'agent', busy: false })).toBeNull();
    expect(resolveModeCommand('implement', { mode: 'plan', busy: false })).toBeNull();
  });

  it("switches to every mode with that mode's banner", () => {
    for (const to of MODE_CYCLE) {
      const from = to === 'agent' ? 'plan' : 'agent';
      expect(resolveModeCommand(to, { mode: from, busy: false })).toEqual({
        kind: 'switch',
        to,
        banner: MODE_BANNERS[to],
      });
    }
  });

  it("names the way back in every banner but agent's own", () => {
    for (const mode of MODE_CYCLE.filter(m => m !== 'agent' && m !== 'plan')) {
      expect(MODE_BANNERS[mode]).toContain('/agent to return');
    }
    expect(MODE_BANNERS.plan).toContain('/implement');
  });

  it('says what the mode is for, agent included', () => {
    // Not a bare "Agent mode.": the banner is where a switch is explained, and the default mode
    // has as much to say as the rest.
    for (const mode of MODE_CYCLE) {
      expect(MODE_BANNERS[mode], mode).toMatch(new RegExp(`^${mode} mode — \\S`, 'i'));
    }
  });

  it('says so when the session is already in that mode, busy or not', () => {
    for (const busy of [false, true]) {
      expect(resolveModeCommand('plan', { mode: 'plan', busy })).toEqual({
        kind: 'refuse',
        content: 'Already in plan mode.',
      });
    }
  });

  it('refuses a switch while a turn is running', () => {
    expect(resolveModeCommand('chat', { mode: 'agent', busy: true })).toEqual({
      kind: 'refuse',
      content: 'Cannot switch modes while busy. Wait or ctrl-c to abort.',
    });
  });

  describe('text after the mode name (#1437)', () => {
    it('switches and carries the text as the prompt there, trimmed', () => {
      expect(
        resolveModeCommand('plan', { mode: 'agent', busy: false, prompt: '  add a dark mode ' }),
      ).toEqual({
        kind: 'switch',
        to: 'plan',
        banner: MODE_BANNERS.plan,
        prompt: 'add a dark mode',
      });
    });

    it('is only the prompt when the session is already in that mode', () => {
      expect(
        resolveModeCommand('plan', { mode: 'plan', busy: false, prompt: 'add a dark mode' }),
      ).toEqual({ kind: 'submit', prompt: 'add a dark mode' });
    });

    it('takes no prompt in shell mode, and says the text was not run', () => {
      const cmd = resolveModeCommand('shell', { mode: 'agent', busy: false, prompt: 'ls -la' });
      expect(cmd).toMatchObject({ kind: 'switch', to: 'shell', banner: MODE_BANNERS.shell });
      expect(cmd).not.toHaveProperty('prompt');
      expect(cmd).toMatchObject({ notice: expect.stringContaining('not run') });
    });

    it('says the text was not run when /shell is given one in shell mode already', () => {
      const cmd = resolveModeCommand('shell', {
        mode: 'shell',
        busy: false,
        prompt: 'ls -la',
      });
      expect(cmd).toMatchObject({ kind: 'refuse' });
      expect(cmd).toMatchObject({ content: expect.stringContaining('Already in shell mode.') });
      expect(cmd).toMatchObject({ content: expect.stringContaining('was not run') });
    });

    it('leaves whitespace-only text as a bare switch', () => {
      expect(resolveModeCommand('plan', { mode: 'agent', busy: false, prompt: '   ' })).toEqual({
        kind: 'switch',
        to: 'plan',
        banner: MODE_BANNERS.plan,
      });
    });

    it('is refused while a turn runs, in the mode it would switch or submit in', () => {
      expect(
        resolveModeCommand('plan', { mode: 'agent', busy: true, prompt: 'add a dark mode' }),
      ).toEqual({
        kind: 'refuse',
        content: 'Cannot switch modes while busy. Wait or ctrl-c to abort.',
      });
      expect(
        resolveModeCommand('plan', { mode: 'plan', busy: true, prompt: 'add a dark mode' }),
      ).toEqual({ kind: 'refuse', content: 'Cannot submit while busy. Wait or ctrl-c to abort.' });
    });
  });
});
