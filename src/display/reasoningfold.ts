import type { Message } from '../types.js';
import { stripHarnessEcho } from './harnessecho.js';

type AssistantMessage = Extract<Message, { role: 'assistant' }>;

// The endpoint's reasoning parser ends the thinking channel at the first literal think tag it sees
// in the stream — including one the model wrote *inside* its own reasoning, e.g. while quoting
// `--reasoning-format`, or describing this very bug. The parser consumes the tag, ends
// `reasoning_content` there and routes the rest of the thought to `content`, so scrollback and the
// saved transcript show the tail of the thinking as if it were the reply (sighted 20 times across
// three sessions, every one of them the model writing a tag in prose).
//
// The exact split can't be recovered — the tag bytes are gone — but the BOUNDARY is unambiguous
// when the cut lands inside a run it left open: an inline code span or a quoted string. The
// reasoning's last line then carries an ODD count of that delimiter (runs never cross a newline)
// and the content opens by closing it — `` ` `` then `` ` ``, or `'` then `'`. Checked against
// every saved session: 20 rounds match, all genuine splits, and no legitimate round does. The even
// case the rule excludes is the one it must: a closed run followed by a fresh one (`…reads \`foo\`.`
// then `` \`bar\` is… ``), which is an ordinary reply. A `'` whose predecessor is a letter is an
// apostrophe in a contraction ("don't"), not an open quote, and is skipped for the same reason.
//
// Display/transcript only. The fold changes what scrollback and /save render, never the Message the
// loop keeps, sends back, or writes to the session history (/resume reads that one into context, so
// folding there would edit the request — see store/sessions.ts). The consumed tag is not restored:
// the tail is simply carried back into the thinking block it came from.
//
// The tail can also hold the answer: once the parser has left the thinking channel, the model's
// real closing tag arrives as plain text with the reply behind it, and folding everything hid that
// reply inside Thinking. So the fold stops at the real tag (`findRealClosingTag`) and drops it.
const RUN_DELIMITERS = ['`', "'", '"'] as const;

function countChar(line: string, ch: string): number {
  let n = 0;
  for (const c of line) if (c === ch) n++;
  return n;
}

// The tail is by definition a thought about think tags, so most tags in it are mentions. The real
// one closes a finished sentence or stands on its own line, outside a code fence, and nothing after
// it carries the sentence on. A miss keeps the whole tail in Thinking.
function findRealClosingTag(content: string): { start: number; end: number } | null {
  for (const match of content.matchAll(/<\/think>/g)) {
    const before = content.slice(0, match.index);
    const end = match.index + match[0].length;
    const endsThought = /(?:[.!?:…][)\]"'`*]*|\n)[ \t]*$/.test(before);
    const continuesSentence = /^[`'".,;:)\]}]/.test(content.slice(end));
    const insideFence = (before.match(/^[ \t]*```/gm)?.length ?? 0) % 2 === 1;
    if (endsThought && !continuesSentence && !insideFence) return { start: match.index, end };
  }
  return null;
}

// Some hosts send a placeholder thought before a tool call, a bare space or a literal `" "`, which
// drew an empty Thinking block. A lone `"` counts too, or the placeholder paints as it streams in.
const PLACEHOLDER_REASONING = /^[\s"]*$/;

export function foldSpilledReasoning(
  reasoning: string | undefined,
  content: string | undefined,
): { reasoning: string; content: string } {
  const r = reasoning ?? '';
  const c = content ?? '';
  const lastLine = r.slice(r.lastIndexOf('\n') + 1);
  const opens = c.trimStart();
  for (const d of RUN_DELIMITERS) {
    if (!opens.startsWith(d) || countChar(lastLine, d) % 2 === 0) continue;
    if (d === "'") {
      const j = lastLine.lastIndexOf("'");
      if (j > 0 && /\p{L}/u.test(lastLine[j - 1])) continue;
    }
    const tag = findRealClosingTag(c);
    if (!tag) return { reasoning: r + c, content: '' };
    return { reasoning: r + c.slice(0, tag.start), content: c.slice(tag.end).trimStart() };
  }
  return { reasoning: PLACEHOLDER_REASONING.test(r) ? '' : r, content: c };
}

// The same fold for a whole assistant message, applying to `reasoning`/`content` only. Split out so
// the render sites (Scrollback, store/transcript) fold identically instead of each re-deriving the
// guard. Returns the fields rather than a Message: callers keep their own object identity, which
// Scrollback's append-only <Static> log keys on.
export function foldedAssistantFields(msg: AssistantMessage): {
  reasoning?: string;
  content: string;
} {
  const folded = foldSpilledReasoning(msg.reasoning, msg.content);
  return {
    ...(folded.reasoning ? { reasoning: folded.reasoning } : {}),
    content: stripHarnessEcho(folded.content),
  };
}

// The live region's half of the same display pass, so a streamed reply that opens on a copied
// harness marker never shows it and then drops it on commit.
export function foldedLiveFields(
  reasoning: string | undefined,
  content: string | undefined,
): { reasoning: string; content: string } {
  const folded = foldSpilledReasoning(reasoning, content);
  return { reasoning: folded.reasoning, content: stripHarnessEcho(folded.content) };
}
