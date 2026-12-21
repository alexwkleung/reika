import type { Config } from '../types.js';
import { expandPastes, type PastedText } from '../display/pastes.js';
import { imageReader } from '../ocr/select.js';
import { attachImageBlocks, readNativeAttachments, type ImageAttachment } from './attachments.js';
import type { SubmitNotice, SubmitStage } from './submitinput.js';

// A reason typed into an approval or an answer typed into `ask_user` is the same input box as a
// prompt, so it holds the same `[Image N]` and `[Pasted text #N]` markers (#1241). Unexpanded, the
// model got the marker and nothing behind it. The answer lands in a tool result or a harness note,
// both text, so a native-vision image is read here the way a text-only profile would read it.
export async function expandTypedAnswer(
  text: string,
  opts: {
    config: Config;
    images: ImageAttachment[];
    pastes: PastedText[];
    onStage?: (stage: SubmitStage) => void;
    signal?: AbortSignal;
  },
): Promise<{ expanded: string; notices: SubmitNotice[] }> {
  const notices: SubmitNotice[] = [];
  let live = opts.images.filter(a => text.includes(a.marker));
  if (live.some(a => a.native)) {
    const reader = imageReader(opts.config);
    const vision = opts.config.visionModel;
    const read = await readNativeAttachments(live, bytes => {
      if (vision) opts.onStage?.({ kind: 'describe-image', model: vision });
      return reader(bytes, opts.signal);
    });
    live = read.attachments;
    for (const marker of read.failed) {
      notices.push({
        content: `Couldn't read ${marker} for the answer — an answer reaches the model as text.`,
        tone: 'warn',
      });
    }
  }
  // Markers are matched on the user's own words first, so text inside a paste never attaches one.
  return { expanded: attachImageBlocks(expandPastes(text, opts.pastes), live), notices };
}
