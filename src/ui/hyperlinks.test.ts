import { describe, expect, it } from 'vitest';
import { supportsHyperlink } from './hyperlinks.js';

const tty = { isTTY: true };
const on = (env: Record<string, string>, platform: NodeJS.Platform = 'linux') =>
  supportsHyperlink(tty, { TERM: 'xterm-256color', ...env }, platform);

describe('supportsHyperlink', () => {
  it.each([
    [{ TERM_PROGRAM: 'iTerm.app', TERM_PROGRAM_VERSION: '3.5.1' }, true],
    [{ TERM_PROGRAM: 'iTerm.app', TERM_PROGRAM_VERSION: '3.0.9' }, false],
    [{ TERM_PROGRAM: 'WezTerm', TERM_PROGRAM_VERSION: '20240203-110809-5046fc22' }, true],
    [{ TERM_PROGRAM: 'vscode', TERM_PROGRAM_VERSION: '1.72.0' }, true],
    [{ TERM_PROGRAM: 'vscode', TERM_PROGRAM_VERSION: '1.71.2' }, false],
    [{ TERM_PROGRAM: 'ghostty' }, true],
    [{ TERM_PROGRAM: 'Apple_Terminal', TERM_PROGRAM_VERSION: '455' }, false],
    [{ VTE_VERSION: '6003' }, true],
    [{ VTE_VERSION: '4900' }, false],
    [{ VTE_VERSION: '5000' }, false],
    [{ TERM: 'alacritty' }, true],
    [{ TERM: 'xterm-kitty' }, true],
    [{}, false],
  ])('%j → %s', (env, expected) => {
    expect(on(env as Record<string, string>)).toBe(expected);
  });

  it('takes Windows Terminal but no other Windows console', () => {
    expect(on({ WT_SESSION: 'x' }, 'win32')).toBe(true);
    expect(on({ TERM_PROGRAM: 'vscode', TERM_PROGRAM_VERSION: '1.90.0' }, 'win32')).toBe(false);
  });

  it('is off in a pipe, in CI, on a dumb terminal and with color forced off', () => {
    const env = { TERM: 'xterm-kitty' };
    expect(supportsHyperlink({}, env, 'linux')).toBe(false);
    expect(on({ ...env, CI: '1' })).toBe(false);
    expect(on({ TERM: 'dumb', TERM_PROGRAM: 'ghostty' })).toBe(false);
    expect(on({ ...env, FORCE_COLOR: '0' })).toBe(false);
  });

  it('lets FORCE_HYPERLINK win both ways', () => {
    expect(supportsHyperlink({}, { FORCE_HYPERLINK: '1' }, 'linux')).toBe(true);
    expect(on({ TERM: 'xterm-kitty', FORCE_HYPERLINK: '0' })).toBe(false);
  });
});
