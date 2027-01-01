import { theme, themeChalk } from './theme.js';

// The line a front end leaves in the terminal as it exits, so the session can be picked up again.
// Shared by the TUI (`ui/tui.tsx`) and `reika web` (`web/command.ts`): the label is in the same
// secondary grey in both, and one definition keeps them from drifting apart. No Ink here, since
// `reika web` loads without React.
export function resumeLine(command: string): string {
  return `\n${themeChalk(theme.secondary)('Resume this session:')} ${command}\n`;
}
