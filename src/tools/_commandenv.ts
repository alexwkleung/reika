import { SANDBOXED_ENV } from './_sandbox.js';

// What a command run through bash inherits: everything but reika's own settings. `env | grep -i reika`
// is an ordinary thing for a model to run and it put the provider's API key into the context and the
// saved session. Left out rather than masked, because a placeholder in a tool result is something a
// small model tries to repair (#209). All of REIKA_*, not only the keys: reika copies its .env into
// process.env, and a project that reads those names then behaves differently here than in a shell.
export function commandEnv(
  sandboxed: boolean,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(
    // Compared in upper case because Windows treats variable names as case-insensitive. The sandbox
    // marker stays: a reika started inside a sandboxed command is still confined by it (#1176).
    Object.entries(env).filter(
      ([name]) => name === SANDBOXED_ENV || !name.toUpperCase().startsWith('REIKA_'),
    ),
  );
  return sandboxed ? { ...kept, [SANDBOXED_ENV]: '1' } : kept;
}
