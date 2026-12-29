import { describe, expect, it } from 'vitest';
import { isShellShortcut, shellShortcutCommand, shellShortcutRefusal } from './shellline.js';

describe('shell shortcut', () => {
  it('reads a leading ! in every mode that has a shell to reach', () => {
    for (const mode of ['agent', 'plan', 'minimal', 'vibe', 'grind'] as const) {
      expect(isShellShortcut('! git status', mode)).toBe(true);
      expect(shellShortcutRefusal('! git status', mode, [])).toBeNull();
    }
    expect(isShellShortcut('fix this!', 'agent')).toBe(false);
  });

  it('leaves shell mode its own !', () => {
    expect(isShellShortcut('! true', 'shell')).toBe(false);
    expect(shellShortcutRefusal('! true', 'shell', [])).toBeNull();
  });

  it('takes the command with or without a space, and only the first !', () => {
    expect(shellShortcutCommand('!ls')).toBe('ls');
    expect(shellShortcutCommand('! ls -la ')).toBe('ls -la');
    expect(shellShortcutCommand('! ! true')).toBe('! true');
  });

  it('refuses chat and basic, an empty command and an attached image', () => {
    expect(isShellShortcut('!ls', 'chat')).toBe(false);
    expect(shellShortcutRefusal('!ls', 'chat', [])).toContain('Chat mode');
    // Basic mode has no tools at all, so no shell either (#1474).
    expect(isShellShortcut('!ls', 'basic')).toBe(false);
    expect(shellShortcutRefusal('!ls', 'basic', [])).toContain('Basic mode');
    expect(shellShortcutRefusal('! ', 'agent', [])).toContain('Type a command');
    const image = [{ marker: '[Image 1]' }];
    expect(shellShortcutRefusal('! open [Image 1]', 'agent', image)).toContain('image');
    // An attachment whose marker was deleted is not on the line.
    expect(shellShortcutRefusal('! ls', 'agent', image)).toBeNull();
  });
});
