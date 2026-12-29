import { expandMentions } from './mentions.js';
import {
  attachImageBlocks,
  readNativeAttachments,
  type ImageAttachment,
  type NativeImage,
  type NativeImageBytes,
} from './attachments.js';
import { type PastedUrlAnswer, expandPastedUrls, planPastedUrls } from './pastedurls.js';
import { matchSkill, shouldConfirmInject, type SkillMatch } from '../skills/skillmatch.js';
import { figureReader, imageReader, pasteIsNative } from '../ocr/select.js';
import { expandPastes, type PastedText } from '../display/pastes.js';
import type { Skill } from '../skills/skills.js';
import type { Config, Mode, PasteFetchMode, SkillAutoMode } from '../types.js';

// What a typed prompt becomes before it reaches the model (#584): which questions to ask first, and
// the model-facing text. The TUI and headless each kept a copy of this and a third front end would
// have needed another. A front end owns how a question is asked and where a notice is drawn; what
// is asked, in what order the text is built, and what each notice says live here.

// The skill to ask about before sending (#425), or null. Chat and basic have no tools for a skill's
// first step, and basic has none at all (#1474).
export function skillToConfirm(
  prompt: string,
  ctx: { skills: Skill[]; skillAuto: SkillAutoMode; mode: Mode; contextWindow?: number },
): SkillMatch | null {
  if (ctx.skillAuto === 'off' || prompt.startsWith('/')) return null;
  if (ctx.mode === 'shell' || ctx.mode === 'chat' || ctx.mode === 'basic') return null;
  const match = matchSkill(prompt, ctx.skills);
  return match && shouldConfirmInject(match, ctx.contextWindow) ? match : null;
}

// The links to ask about before fetching (#448), or null: ones the prompt is not about. Under
// 'always' that is every link, a bare one included (#1307). Never in basic mode (#1474): the mode
// has no tools and makes no web request, so a pasted link stays as the user typed it.
export function urlsToConfirm(
  prompt: string,
  ctx: { pasteFetch: PasteFetchMode; mode: Mode },
): string[] | null {
  if (ctx.pasteFetch === 'off' || prompt.startsWith('/') || ctx.mode === 'shell') return null;
  if (ctx.mode === 'basic') return null;
  const plan = planPastedUrls(prompt);
  if (plan.urls.length === 0) return null;
  if (ctx.pasteFetch === 'always') return plan.urls;
  return plan.request ? null : plan.urls;
}

// A wait worth narrating: the submit blocks on these, and an unlabelled one reads as a dead Enter.
export type SubmitStage =
  | { kind: 'describe-image'; model: string }
  | { kind: 'read-pdf'; name: string }
  | { kind: 'describe-page'; name: string; page: number }
  | { kind: 'fetch-urls'; count: number };

export function submitStageLabel(stage: SubmitStage): string {
  if (stage.kind === 'describe-image') return `Describing image with ${stage.model}`;
  if (stage.kind === 'read-pdf') return `Reading ${stage.name}`;
  if (stage.kind === 'describe-page') {
    return `Describing the figures on page ${stage.page} of ${stage.name}`;
  }
  return `Fetching ${stage.count} pasted link${stage.count > 1 ? 's' : ''}`;
}

export type SubmitNotice = { content: string; tone: 'info' | 'warn'; emphasis?: 'line' | 'lead' };

export type SubmitInputOptions = {
  cwd: string;
  mode: Mode;
  skills: Skill[];
  // Resolved onto the active profile: it picks the image reader and says whether the model sees.
  config: Config;
  // The skill confirm's answer: a name to apply, null for declined, undefined when nobody asked.
  skillRoute?: string | null;
  // Skills already suggested this session, updated here. Absent, an unapplied match says nothing.
  skillHints?: Set<string>;
  // The pasted-link confirm's answer; undefined when nobody was asked.
  fetchUrls?: PastedUrlAnswer;
  images?: ImageAttachment[];
  pastes?: PastedText[];
  // The session started with no route out, so no mode's tool list has `fetch_url` (#392).
  offline?: boolean;
  onStage?: (stage: SubmitStage) => void;
  // The user cancelled the line. Rejects before the next step, so no link is fetched for it.
  signal?: AbortSignal;
};

export type SubmitInput = {
  modelText: string;
  // What the user bubble shows: the prompt with its markers and mentions unexpanded.
  display: string;
  skill?: string;
  nativeImages?: NativeImage[];
  // The pasted links the user said no to in the dialog (#1307): the turn's fetch_url refuses them
  // too, saying the user declined. Absent when nothing was declined.
  declinedUrls?: string[];
  // Receipts for the scrollback, in the order the steps ran. Never part of the model's context.
  notices: SubmitNotice[];
};

// Every step but the last reads `prompt`, the user's own words: a URL or a trigger phrase inside an
// @mention'd file or a paste is content, not a request.
export async function buildSubmitInput(
  prompt: string,
  opts: SubmitInputOptions,
): Promise<SubmitInput> {
  const notices: SubmitNotice[] = [];
  const reader = imageReader(opts.config);
  const vision = opts.config.visionModel;
  const ocr: typeof reader = bytes => {
    if (vision) opts.onStage?.({ kind: 'describe-image', model: vision });
    return reader(bytes, opts.signal);
  };
  const figures = figureReader(opts.config);
  const onFigurePage = (name: string, page: number) =>
    opts.onStage?.({ kind: 'describe-page', name, page });
  // Minimal has only the shell and basic has no tools, so no note may point either at one.
  const hasReadAndFetch = opts.mode !== 'minimal' && opts.mode !== 'basic';
  const expansion = await expandMentions(prompt, opts.cwd, {
    ocr,
    visionModel: vision,
    sandbox: opts.config.sandbox,
    ocrLangs: opts.config.ocrLangs,
    signal: opts.signal,
    onPdf: name => opts.onStage?.({ kind: 'read-pdf', name }),
    figures,
    onFigurePage,
    canRead: hasReadAndFetch,
  });
  opts.signal?.throwIfAborted();
  notices.push(...expansion.receipts.map(content => ({ content, tone: 'info' as const })));
  notices.push(...expansion.notices.map(content => ({ content, tone: 'warn' as const })));
  const urls = await expandPastedUrls(prompt, {
    // Basic mode makes no web request (#1474): the user chose a mode with no tools, so a pasted
    // link is left as typed, the way REIKA_PASTE_FETCH=off leaves it.
    mode: opts.mode === 'basic' ? 'off' : opts.config.pasteFetch,
    incidental: opts.fetchUrls,
    onStart: count => opts.onStage?.({ kind: 'fetch-urls', count }),
    onPdf: name => opts.onStage?.({ kind: 'read-pdf', name }),
    figures,
    onFigurePage,
    canRead: hasReadAndFetch,
    canFetch: hasReadAndFetch && !opts.offline,
    signal: opts.signal,
    cwd: opts.cwd,
    sandbox: opts.config.sandbox,
    ocrLangs: opts.config.ocrLangs,
  });
  notices.push(
    ...urls.notices.map(n => ({
      content: n.text,
      tone: n.tone,
      ...(n.emphasis ? { emphasis: n.emphasis } : {}),
    })),
  );

  opts.signal?.throwIfAborted();
  // An image pasted under a profile that could see, sent on one that cannot, is read first.
  let images = opts.images ?? [];
  if (!pasteIsNative(opts.config) && images.some(a => a.native)) {
    const read = await readNativeAttachments(images, ocr);
    images = read.attachments;
    for (const marker of read.failed) {
      notices.push({
        content: `Couldn't read ${marker} for ${opts.config.model}, which can't see images — it was pasted under a profile that could.`,
        tone: 'warn',
      });
    }
  }
  let modelText = attachImageBlocks(expansion.augmented, images);
  for (const a of images) {
    if (a.receipt && modelText.includes(a.marker))
      // "[Image 1]" takes the info color so the receipt names which attachment it describes.
      notices.push({ content: a.receipt, tone: 'info', emphasis: 'lead' });
  }
  // attachImageBlocks' liveness rule: a marker the user deleted sends neither text nor bytes.
  const nativeImages = images
    .filter((a): a is ImageAttachment & { native: NativeImageBytes } =>
      Boolean(a.native && modelText.includes(a.marker)),
    )
    .map((a): NativeImage => ({ marker: a.marker, ...a.native }));
  if (urls.blocks.length > 0) modelText = `${urls.blocks.join('\n\n')}\n\n${modelText}`;

  let skill: string | undefined;
  const match = matchSkill(prompt, opts.skills);
  if (match && opts.skillRoute === match.skill.name) {
    // Says what happened, not just that something matched: the body is in the prompt (#398).
    notices.push({
      content: `Skill /${match.skill.name} applied — its body was prepended to this prompt (matched: ${match.matched.join(', ')}).`,
      tone: 'info',
      emphasis: 'lead',
    });
    skill = match.skill.name;
    modelText = `${match.skill.body}\n\n${modelText}`;
  } else if (match && opts.skillHints && !opts.skillHints.has(match.skill.name)) {
    opts.skillHints.add(match.skill.name);
    // A decline at the dialog was the hint; a line repeating it right after is the nag.
    if (opts.skillRoute !== null) {
      notices.push({
        content: `Skill hint: /${match.skill.name} — ${match.skill.description}. Prompt sent unchanged; start with /${match.skill.name} to apply it.`,
        tone: 'info',
        emphasis: 'lead',
      });
    }
  }
  // Last, so a paste marker stood in for its text through every match above.
  modelText = expandPastes(modelText, opts.pastes ?? []);
  // "Don't open the link" is the user's answer about the link, not just this fetch, so the turn's
  // own fetch_url calls on it are refused too (#1307). "Send as typed" refuses nothing.
  const declinedUrls = opts.fetchUrls === 'keep-closed' ? planPastedUrls(prompt).urls : [];
  return {
    modelText,
    display: expansion.display,
    ...(skill ? { skill } : {}),
    ...(nativeImages.length > 0 ? { nativeImages } : {}),
    ...(declinedUrls.length > 0 ? { declinedUrls } : {}),
    notices,
  };
}
