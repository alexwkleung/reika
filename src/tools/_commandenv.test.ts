import { describe, expect, it } from 'vitest';
import { commandEnv } from './_commandenv.js';

describe('commandEnv', () => {
  const env = {
    PATH: '/usr/bin',
    GH_TOKEN: 'kept',
    REIKA_API_KEY: 'k1',
    REIKA_GO_API_KEY: 'k2',
    REIKA_MODEL: 'm',
    reika_lower_api_key: 'k3',
  };

  it("drops every reika setting and keeps the user's own variables", () => {
    expect(commandEnv(false, env)).toEqual({ PATH: '/usr/bin', GH_TOKEN: 'kept' });
  });

  it('marks a sandboxed child, and passes on a marker it inherited', () => {
    expect(commandEnv({ network: true }, env).REIKA_SANDBOXED).toBe('1');
    expect(commandEnv(false, { ...env, REIKA_SANDBOXED: '1' }).REIKA_SANDBOXED).toBe('1');
  });

  it('turns package download retries off only where there is no network (#1497)', () => {
    const retries = { npm_config_fetch_retries: '0', pnpm_config_fetch_retries: '0' };
    expect(commandEnv({ network: false }, env)).toMatchObject(retries);
    for (const sandbox of [false, { network: true }] as const) {
      expect(commandEnv(sandbox, env)).not.toHaveProperty('npm_config_fetch_retries');
      expect(commandEnv(sandbox, env)).not.toHaveProperty('pnpm_config_fetch_retries');
    }
  });
});
