type Env = Record<string, string | undefined>;

// Whether the terminal takes OSC 8 hyperlinks. There is no query for it, so this is a list of the
// ones known to; an unknown terminal gets `text (url)`, which loses nothing. FORCE_HYPERLINK overrides.
export function supportsHyperlink(
  stream: { isTTY?: boolean },
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.FORCE_HYPERLINK) return parseInt(env.FORCE_HYPERLINK, 10) !== 0;
  if (!stream.isTTY || env.TERM === 'dumb') return false;
  if (env.FORCE_COLOR === '0' || env.FORCE_COLOR === 'false') return false;
  if (env.WT_SESSION !== undefined) return true;
  if (platform === 'win32' || env.CI || env.TEAMCITY_VERSION) return false;

  const [major = 0, minor = 0] = (env.TERM_PROGRAM_VERSION ?? '')
    .split('.')
    .map(n => parseInt(n, 10));
  switch (env.TERM_PROGRAM) {
    case 'iTerm.app':
      return major > 3 || (major === 3 && minor >= 1);
    case 'WezTerm':
      return major >= 20200620;
    case 'vscode':
      return major > 1 || (major === 1 && minor >= 72);
    case 'ghostty':
      return true;
  }
  if (env.VTE_VERSION) return vteTakesHyperlinks(env.VTE_VERSION);
  return env.TERM === 'alacritty' || env.TERM === 'xterm-kitty';
}

// VTE packs its version (`6003` is 0.60.3). 0.50.0 crashes on a hyperlink.
function vteTakesHyperlinks(version: string): boolean {
  if (version === '0.50.0' || version === '5000') return false;
  if (/^\d{3,4}$/.test(version)) return parseInt(version, 10) >= 5000;
  const [major = 0, minor = 0] = version.split('.').map(n => parseInt(n, 10));
  return major > 0 || minor >= 50;
}
