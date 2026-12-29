import type { Mode } from '../types.js';

// `! git status` runs one shell command from a mode that talks to the model, and stays in that
// mode. In shell mode a leading `!` is the shell's own (negation), so the line is left alone there;
// chat and basic have no shell either (#1474).
export function isShellShortcut(line: string, mode: Mode): boolean {
  return (
    mode !== 'shell' && mode !== 'chat' && mode !== 'basic' && line.trimStart().startsWith('!')
  );
}

export function shellShortcutCommand(line: string): string {
  return line.trimStart().slice(1).trim();
}

export const SHELL_SHORTCUT_IMAGE_REFUSAL = "Can't attach an image to a shell command.";

// Why a `!` line cannot run, or null. Chat and basic refuse rather than sending it as a prompt: the
// user meant a command, and neither has a shell.
export function shellShortcutRefusal(
  line: string,
  mode: Mode,
  images: readonly { marker: string }[],
): string | null {
  if ((mode === 'chat' || mode === 'basic') && line.trimStart().startsWith('!')) {
    const label = mode === 'chat' ? 'Chat' : 'Basic';
    return `${label} mode has no shell. Switch with /agent to run a command with !.`;
  }
  if (!isShellShortcut(line, mode)) return null;
  if (!shellShortcutCommand(line)) return 'Type a command after the !, as in ! git status.';
  return images.some(i => line.includes(i.marker)) ? SHELL_SHORTCUT_IMAGE_REFUSAL : null;
}
