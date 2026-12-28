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
    expect(commandEnv(true, env).REIKA_SANDBOXED).toBe('1');
    expect(commandEnv(false, { ...env, REIKA_SANDBOXED: '1' }).REIKA_SANDBOXED).toBe('1');
  });
});
