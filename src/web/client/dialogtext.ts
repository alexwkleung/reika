import { toolLabel } from '../../display/format.js';

// The words the dialogs put on what they ask about. Pure, so the wording is tested without a page.

// What an approval will do, as the transcript says it after: "Run", "Edit src/app.ts".
export function approvalHeading(
  tool: string,
  subject: string,
): { verb: string; target: string | null; where: string | null } {
  switch (tool) {
    case 'bash':
      // A command's subject is the directory it runs in.
      return { verb: 'Run a command', target: null, where: subject };
    case 'edit':
      return { verb: 'Edit', target: subject, where: null };
    case 'write':
      return { verb: 'Write', target: subject, where: null };
    case 'fetch_url':
      return { verb: 'Fetch from', target: subject, where: null };
    default:
      return { verb: toolLabel(tool), target: subject || null, where: null };
  }
}

// `+3 −1` for a preview in the `+ `/`- ` diff format; null when it holds no changed lines.
export function diffStat(preview: string): { added: number; removed: number } | null {
  let added = 0;
  let removed = 0;
  for (const line of preview.split('\n')) {
    if (line.startsWith('+ ')) added++;
    else if (line.startsWith('- ')) removed++;
  }
  return added || removed ? { added, removed } : null;
}

// The tab's title, so one in the background shows that the agent is waiting. Only what the agent
// asked: the other dialogs answer something just typed here.
export function pageTitle(dialogs: readonly { dialog: { kind: string } }[]): string {
  const kinds = dialogs.map(d => d.dialog.kind);
  if (kinds.includes('approval')) return 'Approval needed · reika';
  return kinds.includes('question') ? 'Question · reika' : 'reika';
}
