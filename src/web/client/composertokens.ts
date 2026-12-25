// The runs of the input box's text drawn as bubbles behind it (Composer's backdrop): a slash
// command at the start of the line, an `@file` mention, and the markers that stand in for a large
// paste or an image.
// Shape only, nothing else: the page has no command list, so a lowercase `/name` that opens the
// line and is followed by a space or the end is one (`/Users/…` and `/tmp/x` are not). A wrong
// bubble costs a tint, nothing more.

export type Segment = { text: string; token?: 'command' | 'shell' | 'marker' | 'file' };

const COMMAND = /^\/[a-z][a-z0-9_-]*(?::[a-z0-9_-]+)?(?=\s|$)/;
const SHELL_BANG = /^\s*!/;
// A marker, or an `@file` mention: an `@` that opens the line or follows a space, as the mention
// parser (agent/mentions.ts) reads one, so an email address is not a mention.
const MARKER = /\[Pasted text #\d+ \+[^\]\n]+\]|\[Image \d+\]|(?<=^|\s)@\S+/g;

// `shellLine`: a `!` line that will run as a shell command, whose `!` is marked to say so.
export function composerTokens(text: string, shellLine = false): Segment[] {
  const out: Segment[] = [];
  let at = 0;
  const command = (shellLine ? SHELL_BANG : COMMAND).exec(text);
  if (command) {
    out.push({ text: command[0], token: shellLine ? 'shell' : 'command' });
    at = command[0].length;
  }
  MARKER.lastIndex = at;
  for (let m = MARKER.exec(text); m; m = MARKER.exec(text)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index) });
    out.push({ text: m[0], token: m[0].startsWith('@') ? 'file' : 'marker' });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}
