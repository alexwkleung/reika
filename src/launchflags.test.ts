import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyLaunchFlags } from './launchflags.js';

describe('applyLaunchFlags', () => {
  it('sets the env var each flag spells, over one already set', () => {
    const env: NodeJS.ProcessEnv = { REIKA_AUTO_APPROVE: 'off', REIKA_SANDBOX: '1' };
    applyLaunchFlags({ yolo: true, noSandbox: true, mode: 'plan' }, env);
    expect(env).toEqual({
      REIKA_AUTO_APPROVE: 'bypass',
      REIKA_SANDBOX: '0',
      REIKA_DEFAULT_MODE: 'plan',
    });
  });

  it('leaves the env alone without a flag, so the vars still decide', () => {
    const env: NodeJS.ProcessEnv = { REIKA_AUTO_APPROVE: 'off' };
    applyLaunchFlags({}, env);
    expect(env).toEqual({ REIKA_AUTO_APPROVE: 'off' });
  });
});

describe('import order', () => {
  // config.ts records the launch keys when first imported; loaded with cli.tsx, it would miss the
  // flags and the last session's mode would beat --mode.
  it('keeps config.ts out of what cli.tsx loads statically', async () => {
    const esbuild = await import('esbuild');
    const result = await esbuild.build({
      entryPoints: [join(import.meta.dirname, 'cli.tsx')],
      bundle: true,
      splitting: true,
      write: false,
      metafile: true,
      outdir: 'out',
      platform: 'node',
      format: 'esm',
      packages: 'external',
      logLevel: 'silent',
    });
    const inputs = result.metafile.inputs;
    const loaded = new Set<string>();
    const visit = (path: string): void => {
      if (loaded.has(path)) return;
      loaded.add(path);
      for (const i of inputs[path]?.imports ?? []) {
        if (!i.external && i.kind === 'import-statement') visit(i.path);
      }
    };
    visit(Object.keys(inputs).find(p => p.endsWith('src/cli.tsx'))!);
    expect([...loaded].some(p => p.endsWith('src/launchflags.ts'))).toBe(true);
    expect([...loaded].filter(p => p.endsWith('src/config.ts'))).toEqual([]);
  });
});
