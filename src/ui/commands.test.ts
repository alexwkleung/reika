import { describe, expect, it } from 'vitest';
import { COMMANDS, isBackgroundStopCommand, isSaveCommand, planWritten } from './commands.js';
import { isImplementCommand } from '../agent/turncommands.js';
import { MODE_CYCLE, modeTakesPrompt } from '../agent/modes.js';
import type { Message } from '../types.js';

describe('COMMANDS — /implement', () => {
  it('is registered so it autocompletes and shows in suggestions', () => {
    const implement = COMMANDS.find(c => c.name === 'implement');
    expect(implement).toBeDefined();
    expect(implement?.desc).toMatch(/agent, minimal, or grind/i);
  });

  it('isImplementCommand matches the whole word, with or without guidance', () => {
    expect(isImplementCommand('/implement')).toBe(true);
    expect(isImplementCommand('  /implement keep it small ')).toBe(true);
    expect(isImplementCommand('/IMPLEMENT')).toBe(true);
    expect(isImplementCommand('/implementation-notes')).toBe(false);
    expect(isImplementCommand('implement the plan')).toBe(false);
  });
});

describe('COMMANDS — /vibe', () => {
  it('is registered so it autocompletes and shows in suggestions', () => {
    const vibe = COMMANDS.find(c => c.name === 'vibe');
    expect(vibe).toBeDefined();
    expect(vibe?.desc).toMatch(/plan/i);
  });
});

describe('COMMANDS — mode prompts (#1437)', () => {
  it('hints [prompt] on every mode that takes one, and on shell, which does not', () => {
    for (const mode of MODE_CYCLE) {
      const spec = COMMANDS.find(c => c.name === mode);
      expect(spec?.args, mode).toBe(modeTakesPrompt(mode) ? '[prompt]' : undefined);
    }
  });
});

describe('planWritten', () => {
  it('finds the planFinal marker on an assistant message', () => {
    const msgs: Message[] = [
      { role: 'user', content: 'add a flag' },
      { role: 'assistant', content: '1. Edit src/config.ts …', planFinal: true },
    ];
    expect(planWritten(msgs)).toBe(true);
  });

  it('is false for a turn with no finalized plan (e.g. aborted mid-exploration)', () => {
    const msgs: Message[] = [
      { role: 'user', content: 'add a flag' },
      { role: 'assistant', content: '(aborted)' },
    ];
    expect(planWritten(msgs)).toBe(false);
  });

  it('ignores plan-looking text that lacks the marker — the signal is the harness stamp, not content', () => {
    const msgs: Message[] = [{ role: 'assistant', content: '1. Edit src/config.ts\n2. Run tests' }];
    expect(planWritten(msgs)).toBe(false);
  });

  // #126: the marker means the plan TURN ended, not that a plan came out of it — loop.ts stamps it
  // on any final plan-mode message, force-written spirals included. Vibe chained edits off those.
  it('is false when the marked message has no steps in it (a force-written spiral)', () => {
    const msgs: Message[] = [
      { role: 'user', content: 'fix the thing' },
      {
        role: 'assistant',
        content:
          'I could not determine which file handles this. I looked at several candidates but ' +
          'none of them clearly own the behavior you described.',
        planFinal: true,
      },
    ];
    expect(planWritten(msgs)).toBe(false);
  });

  it('accepts a step that names no file — a plan need not quote paths to be a plan', () => {
    const msgs: Message[] = [
      {
        role: 'assistant',
        content: '1. Rename the exported helper\n2. Update its callers',
        planFinal: true,
      },
    ];
    expect(planWritten(msgs)).toBe(true);
  });
});

describe('isSaveCommand', () => {
  it('matches /save with or without --raw, ignoring case and padding', () => {
    expect(isSaveCommand('/save')).toBe(true);
    expect(isSaveCommand('/save --raw')).toBe(true);
    expect(isSaveCommand('  /SAVE ')).toBe(true);
  });

  it('is a whole-word match — a longer command or a skill sharing the prefix still queues', () => {
    expect(isSaveCommand('/saved')).toBe(false);
    expect(isSaveCommand('/save-notes')).toBe(false);
    expect(isSaveCommand('save')).toBe(false);
    expect(isSaveCommand('')).toBe(false);
  });
});

// #1520: the user's lever on a hung background task, routed past the busy queue like /save.
describe('isBackgroundStopCommand', () => {
  it('is registered so it autocompletes and shows in suggestions', () => {
    const bg = COMMANDS.find(c => c.name === 'bg');
    expect(bg).toBeDefined();
    expect(bg?.desc).toMatch(/background tasks/i);
    // It takes nothing: a stray word must not make it look like it has an argument.
    expect(bg?.args).toBeUndefined();
  });

  it('matches /bg alone, whole-word, ignoring case and padding', () => {
    expect(isBackgroundStopCommand('/bg')).toBe(true);
    expect(isBackgroundStopCommand('  /BG ')).toBe(true);
    expect(isBackgroundStopCommand('/bgs')).toBe(false);
    expect(isBackgroundStopCommand('/bg-stop')).toBe(false);
    expect(isBackgroundStopCommand('bg')).toBe(false);
    expect(isBackgroundStopCommand('/save')).toBe(false);
  });
});

describe('COMMANDS — /search', () => {
  it('is registered so it autocompletes and shows in suggestions', () => {
    const search = COMMANDS.find(c => c.name === 'search');
    expect(search).toBeDefined();
    expect(search?.desc).toMatch(/search provider/i);
  });
});
