import { readFileSync } from 'node:fs';

// dotenv 16's line grammar, kept exact so a `.env` that worked before reads the same. Not
// util.parseEnv: that one drops `KEY: value` lines and trips on a leading BOM.
const ENV_LINE =
  /^\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?$/gm;

export function parseEnvFile(text: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const [, key, raw = ''] of text.replace(/\r\n?/g, '\n').matchAll(ENV_LINE)) {
    const trimmed = raw.trim();
    const value = trimmed.replace(/^(['"`])([\s\S]*)\1$/gm, '$2');
    parsed[key] = trimmed.startsWith('"')
      ? value.replace(/\\n/g, '\n').replace(/\\r/g, '\r')
      : value;
  }
  return parsed;
}

export function readTextOrEmpty(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

export function setMissingEnv(text: string, env: NodeJS.ProcessEnv): void {
  for (const [key, value] of Object.entries(parseEnvFile(text))) {
    if (!Object.hasOwn(env, key)) env[key] = value;
  }
}
