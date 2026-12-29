import { SANDBOXED_ENV } from './_sandbox.js';

// What a command run through bash inherits: everything but reika's own settings. `env | grep -i reika`
// is an ordinary thing for a model to run and it put the provider's API key into the context and the
// saved session. Left out rather than masked, because a placeholder in a tool result is something a
// small model tries to repair (#209). All of REIKA_*, not only the keys: reika copies its .env into
// process.env, and a project that reads those names then behaves differently here than in a shell.
//
// With no network, a package manager's retries only delay the failure: pnpm installs missing
// dependencies before `pnpm run`, unprompted, and retried each download for over a minute (#1497).
// Not `verify_deps_before_run`, which would override a project that turned that install off.
export function commandEnv(
  sandbox: false | { network: boolean },
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(
    // Compared in upper case because Windows treats variable names as case-insensitive. The sandbox
    // marker stays: a reika started inside a sandboxed command is still confined by it (#1176).
    Object.entries(env).filter(
      ([name]) => name === SANDBOXED_ENV || !name.toUpperCase().startsWith('REIKA_'),
    ),
  );
  if (!sandbox) return kept;
  return {
    ...kept,
    [SANDBOXED_ENV]: '1',
    ...(sandbox.network ? {} : { npm_config_fetch_retries: '0', pnpm_config_fetch_retries: '0' }),
  };
}
