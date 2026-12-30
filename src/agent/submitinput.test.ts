import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSubmitInput,
  skillToConfirm,
  submitStageLabel,
  urlsToConfirm,
  type SubmitInputOptions,
} from './submitinput.js';
import type { ImageAttachment } from './attachments.js';
import type { Config } from '../types.js';

const verify = {
  name: 'verify',
  description: 'verify a change',
  body: 'VERIFY BODY',
  source: 'project' as const,
  path: '/skills/verify.md',
  triggers: ['verify the change'],
};

const config = { pasteFetch: 'off', skillAuto: 'ask', model: 'test-model' } as unknown as Config;

const opts = (over: Partial<SubmitInputOptions> = {}): SubmitInputOptions => ({
  cwd: process.cwd(),
  mode: 'agent',
  skills: [verify],
  config,
  ...over,
});

describe('skillToConfirm', () => {
  const ctx = { skills: [verify], skillAuto: 'ask' as const, mode: 'agent' as const };

  it('asks about a prompt that opens with a trigger', () => {
    expect(skillToConfirm('verify the change please', ctx)?.skill.name).toBe('verify');
  });

  it('asks in plan mode too', () => {
    expect(skillToConfirm('verify the change', { ...ctx, mode: 'plan' })).not.toBeNull();
  });

  it('does not ask in chat, basic or shell, for a slash command, or with routing off', () => {
    expect(skillToConfirm('verify the change', { ...ctx, mode: 'chat' })).toBeNull();
    expect(skillToConfirm('verify the change', { ...ctx, mode: 'basic' })).toBeNull();
    expect(skillToConfirm('verify the change', { ...ctx, mode: 'shell' })).toBeNull();
    expect(skillToConfirm('/verify the change', ctx)).toBeNull();
    expect(skillToConfirm('verify the change', { ...ctx, skillAuto: 'off' })).toBeNull();
  });

  it('does not ask when the trigger is only mentioned mid-sentence', () => {
    expect(skillToConfirm('the docs say to verify the change twice', ctx)).toBeNull();
  });
});

describe('urlsToConfirm', () => {
  const ctx = { pasteFetch: 'ask' as const, mode: 'agent' as const };
  const incidental = 'the build failed\nError: see https://example.com/docs for details\nexit 1';

  it('asks about a link the prompt is not about', () => {
    expect(urlsToConfirm(incidental, ctx)).toEqual(['https://example.com/docs']);
  });

  it('does not ask when the link is the request', () => {
    expect(urlsToConfirm('summarize https://example.com/docs', ctx)).toBeNull();
  });

  it("asks about every link under 'always', a bare one included (#1307)", () => {
    expect(urlsToConfirm('https://example.com/docs', { ...ctx, pasteFetch: 'always' })).toEqual([
      'https://example.com/docs',
    ]);
    expect(
      urlsToConfirm('read https://example.com/docs', { ...ctx, pasteFetch: 'always' }),
    ).toEqual(['https://example.com/docs']);
  });

  it('does not ask in shell mode or basic mode, for a slash command, or with fetching off', () => {
    expect(urlsToConfirm(incidental, { ...ctx, mode: 'shell' })).toBeNull();
    // Basic makes no web request (#1474): a pasted link stays as the user typed it.
    expect(urlsToConfirm(incidental, { ...ctx, mode: 'basic' })).toBeNull();
    expect(
      urlsToConfirm('https://example.com/docs', { ...ctx, mode: 'basic', pasteFetch: 'always' }),
    ).toBeNull();
    expect(urlsToConfirm(`/review ${incidental}`, ctx)).toBeNull();
    expect(urlsToConfirm(incidental, { ...ctx, pasteFetch: 'off' })).toBeNull();
  });
});

describe('buildSubmitInput', () => {
  it('passes a plain prompt through unchanged', async () => {
    const out = await buildSubmitInput('what does this do', opts({ skills: [] }));
    expect(out).toEqual({
      modelText: 'what does this do',
      display: 'what does this do',
      notices: [],
    });
  });

  it('prepends the skill body when the route names the matched skill', async () => {
    const out = await buildSubmitInput('verify the change', opts({ skillRoute: 'verify' }));
    expect(out.modelText).toBe('VERIFY BODY\n\nverify the change');
    expect(out.skill).toBe('verify');
    expect(out.notices).toEqual([
      {
        content:
          'Skill /verify applied — its body was prepended to this prompt (matched: verify the change).',
        tone: 'info',
        emphasis: 'lead',
      },
    ]);
  });

  it('hints once per skill per session when nobody was asked', async () => {
    const skillHints = new Set<string>();
    const first = await buildSubmitInput('verify the change', opts({ skillHints }));
    expect(first.modelText).toBe('verify the change');
    expect(first.skill).toBeUndefined();
    expect(first.notices[0]?.content).toMatch(/^Skill hint: \/verify — verify a change\./);
    const second = await buildSubmitInput('verify the change', opts({ skillHints }));
    expect(second.notices).toEqual([]);
  });

  it('says nothing after a decline, then or later', async () => {
    const skillHints = new Set<string>();
    const declined = await buildSubmitInput(
      'verify the change',
      opts({ skillRoute: null, skillHints }),
    );
    expect(declined.modelText).toBe('verify the change');
    expect(declined.notices).toEqual([]);
    const later = await buildSubmitInput('verify the change', opts({ skillHints }));
    expect(later.notices).toEqual([]);
  });

  it('says nothing about an unapplied match without a hint set', async () => {
    const out = await buildSubmitInput('verify the change', opts());
    expect(out.notices).toEqual([]);
  });

  it('expands a paste marker last, so its text is never matched as a trigger', async () => {
    const pastes = [{ marker: '[Pasted text #1 +3 lines]', text: 'verify the change\nnow' }];
    const out = await buildSubmitInput(
      'look at [Pasted text #1 +3 lines]',
      opts({ pastes, skillHints: new Set() }),
    );
    expect(out.modelText).toBe('look at verify the change\nnow');
    expect(out.display).toBe('look at [Pasted text #1 +3 lines]');
    expect(out.notices).toEqual([]);
  });

  it('attaches a read image whose marker is still in the prompt, and drops a deleted one', async () => {
    const images: ImageAttachment[] = [
      { marker: '[Image 1]', text: 'first shot', source: 'clipboard' },
      { marker: '[Image 2]', text: 'second shot', source: 'clipboard' },
    ];
    const out = await buildSubmitInput('what is in [Image 2]', opts({ images }));
    expect(out.modelText).toContain('second shot');
    expect(out.modelText).not.toContain('first shot');
    expect(out.modelText.endsWith('what is in [Image 2]')).toBe(true);
    expect(out.nativeImages).toBeUndefined();
  });

  it('hands native bytes through on a profile that can see', async () => {
    const native = { bytes: new Uint8Array([1, 2, 3]), mime: 'image/png' };
    const images = [
      { marker: '[Image 1]', text: 'note', source: 'clipboard', native },
    ] as unknown as ImageAttachment[];
    const out = await buildSubmitInput(
      'describe [Image 1]',
      opts({ images, config: { ...config, vision: 'native' } as Config }),
    );
    expect(out.nativeImages).toEqual([{ marker: '[Image 1]', ...native }]);
  });

  it('carries a declined pasted link into the turn, and only an explicit one (#1307)', async () => {
    const prompt = 'why did I get this email https://example.com/unsubscribe?t=abc123';
    const declined = await buildSubmitInput(
      prompt,
      opts({ config: { ...config, pasteFetch: 'ask' } as Config, fetchUrls: 'keep-closed' }),
    );
    expect(declined.declinedUrls).toEqual(['https://example.com/unsubscribe?t=abc123']);
    // "Send as typed" adds no restriction the user did not type.
    const asTyped = await buildSubmitInput(
      prompt,
      opts({ config: { ...config, pasteFetch: 'ask' } as Config, fetchUrls: 'as-typed' }),
    );
    expect(asTyped.declinedUrls).toBeUndefined();
    expect(asTyped.modelText).toBe(prompt);
    // Nobody asked (headless under 'ask'): the link is left alone, not declined.
    const unasked = await buildSubmitInput(
      prompt,
      opts({ config: { ...config, pasteFetch: 'ask' } as Config }),
    );
    expect(unasked.declinedUrls).toBeUndefined();
  });

  it('leaves a pasted link as typed in basic mode, which makes no web request (#1474)', async () => {
    const prompt = 'read https://example.com/docs and summarize it';
    const out = await buildSubmitInput(
      prompt,
      opts({ mode: 'basic', config: { ...config, pasteFetch: 'always' } as Config }),
    );
    expect(out.modelText).toBe(prompt);
    expect(out.notices).toEqual([]);
  });

  // #1489: minimal mode runs without `fetch_url`, so the cut pasted page names no tool to call.
  it('names fetch_url in a cut pasted page only for a mode that has the tool', async () => {
    vi.stubGlobal(
      'fetch',
      async () => new Response('y'.repeat(20_000), { headers: { 'content-type': 'text/plain' } }),
    );
    try {
      const paste = { ...config, pasteFetch: 'ask' } as Config;
      const prompt = 'read https://example.com/long';
      const agent = await buildSubmitInput(prompt, opts({ config: paste }));
      expect(agent.modelText).toContain('…(truncated — call fetch_url for the full page)');
      const minimal = await buildSubmitInput(
        prompt,
        opts({ config: paste, mode: 'minimal', skills: [] }),
      );
      expect(minimal.modelText).toContain('…(truncated)');
      expect(minimal.modelText).not.toContain('fetch_url');
      const offline = await buildSubmitInput(prompt, opts({ config: paste, offline: true }));
      expect(offline.modelText).toContain('…(truncated)');
      expect(offline.modelText).not.toContain('fetch_url');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('an attached image', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is labelled with the reader that ran, and names re-reading only where read exists', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ choices: [{ message: { content: 'a red button' } }] }),
    );
    const cwd = await mkdtemp(join(tmpdir(), 'reika-submit-'));
    try {
      await writeFile(join(cwd, 'shot.png'), 'PNGBYTES');
      const withVision = {
        ...config,
        visionModel: 'vis',
        visionWithOcr: false,
        baseURL: 'http://localhost:1/v1',
        apiKey: '',
      } as Config;
      const agent = await buildSubmitInput('read ./shot.png', opts({ cwd, config: withVision }));
      expect(agent.modelText).toContain("a vision model's description");
      expect(agent.modelText).toContain('Reading it again');
      for (const mode of ['minimal', 'basic'] as const) {
        const out = await buildSubmitInput(
          'read ./shot.png',
          opts({ cwd, config: withVision, mode }),
        );
        expect(out.modelText).toContain('already read this image');
        expect(out.modelText).not.toContain('Reading it again');
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe('submitStageLabel', () => {
  it('words each stage', () => {
    expect(submitStageLabel({ kind: 'describe-image', model: 'vis' })).toBe(
      'Describing image with vis',
    );
    expect(submitStageLabel({ kind: 'fetch-urls', count: 1 })).toBe('Fetching 1 pasted link');
    expect(submitStageLabel({ kind: 'fetch-urls', count: 2 })).toBe('Fetching 2 pasted links');
  });
});
