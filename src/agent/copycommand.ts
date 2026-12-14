import type { Message } from '../types.js';
import type { ClipboardWrite } from '../ui/clipboard.js';

// What /copy puts on the clipboard: a reply's markdown as the model wrote it, which a terminal
// selection over the scrollback cannot give back (the drawn rows carry the margin markers, the
// wrap breaks and the rendered markdown instead of its source).

export type CopyPick = { text: string; label: string } | { error: string };

// A reply is a message that ended a turn: an assistant message with text and no calls. The text
// before a call is narration ("let me read the file"), and a compaction note is the harness's.
function replies(messages: Message[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (m.role !== 'assistant' || m.compactionNote || m.toolCalls?.length) continue;
    if (m.content.trim() !== '') out.push(m.content);
  }
  return out.reverse();
}

export function pickCopyText(messages: Message[], args: string): CopyPick {
  const arg = args.trim().toLowerCase();
  const recent = replies(messages);
  if (recent.length === 0) return { error: 'Nothing to copy yet: no reply in this conversation.' };

  if (arg === 'code') {
    for (const reply of recent) {
      const blocks = codeBlocks(reply);
      if (blocks.length) {
        const block = blocks[blocks.length - 1];
        const lines = block.code.split('\n').length;
        const lang = block.lang ? `${block.lang}, ` : '';
        return { text: block.code, label: `the last code block (${lang}${plural(lines, 'line')})` };
      }
    }
    return { error: 'No code block in the replies so far.' };
  }

  if (arg !== '' && !/^\d+$/.test(arg)) {
    return { error: `Usage: /copy, /copy <n> (the nth reply back), or /copy code.` };
  }
  const n = arg === '' ? 1 : Number(arg);
  if (n < 1 || n > recent.length) {
    return {
      error: `There ${recent.length === 1 ? 'is' : 'are'} ${plural(recent.length, 'reply')} to copy from.`,
    };
  }
  const text = recent[n - 1];
  const which = n === 1 ? 'the last reply' : `reply ${n} back`;
  return { text, label: `${which} (${plural(text.length, 'char')})` };
}

// OSC 52 cannot report back, and a terminal that refuses it (or tmux without passthrough) says
// nothing, so that receipt says where the text went rather than claiming it arrived.
export function copyReceipt(label: string, wrote: ClipboardWrite): Message {
  if (!wrote.ok) {
    return {
      role: 'system',
      tone: 'warn',
      content:
        'Could not reach a clipboard: no clipboard tool found (pbcopy, wl-copy, xclip or xsel) and no terminal to ask.',
    };
  }
  if (wrote.via === 'osc52') {
    return {
      role: 'system',
      tone: 'info',
      content: `Sent ${label} to the terminal's clipboard (OSC 52). If nothing pastes, the terminal does not allow it.`,
    };
  }
  return { role: 'system', tone: 'info', content: `Copied ${label}.` };
}

// Fenced blocks in CommonMark's shape: up to three spaces, then ``` or ~~~, closed by a fence of
// the same character at least as long. An unclosed fence runs to the end, as a renderer draws it.
export function codeBlocks(markdown: string): { lang: string; code: string }[] {
  const blocks: { lang: string; code: string }[] = [];
  const lines = markdown.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/.exec(lines[i]);
    if (!open) continue;
    const fence = open[1];
    const body: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[j]);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) break;
      body.push(lines[j]);
    }
    blocks.push({ lang: open[2], code: body.join('\n') });
    i = j;
  }
  return blocks;
}

function plural(n: number, word: string): string {
  const s = n === 1 ? word : word === 'reply' ? 'replies' : `${word}s`;
  return `${n.toLocaleString('en-US')} ${s}`;
}
