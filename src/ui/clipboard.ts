import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sniffKnownImageMime } from '../ocr/vision.js';

const run = promisify(execFile);

// A screenshot pasted as hex through a pipe is ~2× its byte size; generous so a large
// retina capture can't silently truncate.
const MAX_BUFFER = 128 * 1024 * 1024;

// The terminal never hands us image bytes — a paste is always text — so reading the system
// clipboard ourselves is the only way in. Platform-gated rather than dependency-backed:
// every OS ships something that can do this, and none of them are worth an npm package.
export function clipboardImageSupported(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform === 'darwin' || platform === 'win32') return true;
  return platform === 'linux' && linuxClipboardImageReader(env) !== null;
}

// Encoded PNG bytes from the clipboard, or null when it holds no image (text, files, empty).
// Never throws for the ordinary "no image there" case — that's a normal ctrl-v outcome. 'timed-out'
// stays apart from null: the clipboard may well hold an image, so "no image" would be wrong.
export async function readClipboardImage(): Promise<Buffer | null | 'timed-out'> {
  if (process.platform === 'darwin') return readDarwin();
  if (process.platform === 'win32') return readWin32();
  if (process.platform === 'linux') return readLinuxClipboardImage();
  return null;
}

// AppleScript returns the data inline as «data PNGf89504E47…», so this is one subprocess with
// no temp file to clean up and no half-written file to handle on error. Costs a hex round-trip
// (~350ms for 67KB), which beats the bookkeeping of the write-to-file variant.
async function readDarwin(): Promise<Buffer | null> {
  try {
    const { stdout } = await run('osascript', ['-e', 'get the clipboard as «class PNGf»'], {
      maxBuffer: MAX_BUFFER,
    });
    return parseAppleScriptData(stdout);
  } catch {
    // Coercion fails when the clipboard holds anything that isn't an image.
    return null;
  }
}

// Windows PowerShell rather than pwsh: System.Windows.Forms.Clipboard needs the .NET Framework
// assemblies that only Windows PowerShell 5.1 is guaranteed to have, and -STA because the
// clipboard API refuses to run on an MTA thread. Writes to a temp file instead of stdout —
// PowerShell mangles binary on the way out.
async function readWin32(): Promise<Buffer | null> {
  const dir = await mkdtemp(join(tmpdir(), 'reika-clip-'));
  const out = join(dir, 'clip.png');
  try {
    await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-Command',
        `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; ` +
          `$img = [System.Windows.Forms.Clipboard]::GetImage(); ` +
          `if ($null -eq $img) { exit 3 }; ` +
          `$img.Save('${out.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`,
      ],
      { maxBuffer: MAX_BUFFER },
    );
    return await readFile(out);
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Linux and WSL (#1244): the terminal only carries text, so read the display server's clipboard
// with the tool that owns it. WSL's clipboard is Windows', reached through its PowerShell.
export type ClipboardImageCommand = { cmd: string; args: string[]; encoding?: 'base64' };

const WSL_POWERSHELL_ARGS = [
  '-NoProfile',
  '-NonInteractive',
  '-STA',
  '-Command',
  'Add-Type -AssemblyName System.Windows.Forms,System.Drawing; ' +
    '$img = [System.Windows.Forms.Clipboard]::GetImage(); ' +
    'if ($null -eq $img) { exit 3 }; ' +
    '$ms = New-Object System.IO.MemoryStream; ' +
    '$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); ' +
    '[Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))',
];

function isWsl(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);
}

// The reader for this environment, in the order the display server decides it: WSL has no
// clipboard of its own, Wayland owns wl-copy/wl-paste, and X11 has xclip. Exported for tests:
// the command choice is the decision, and the binary itself needs a desktop to answer.
export function linuxClipboardImageReader(env: NodeJS.ProcessEnv): ClipboardImageCommand | null {
  if (isWsl(env)) return { cmd: 'powershell.exe', args: WSL_POWERSHELL_ARGS, encoding: 'base64' };
  if (env.WAYLAND_DISPLAY) {
    return { cmd: 'wl-paste', args: ['--no-newline', '--type', 'image/png'] };
  }
  if (env.DISPLAY) {
    return { cmd: 'xclip', args: ['-selection', 'clipboard', '-t', 'image/png', '-o'] };
  }
  return null;
}

// Whether `cmd` resolves on PATH (or is an existing path). A heuristic for the missing-tool
// notice only — the read itself still surfaces any real failure as "no image".
function commandExists(cmd: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (cmd.includes('/') || cmd.includes('\\')) return existsSync(cmd);
  const dirs = (env.PATH ?? '').split(platform === 'win32' ? ';' : ':');
  const names = platform === 'win32' ? [cmd, `${cmd}.exe`] : [cmd];
  return dirs.some(dir => dir !== '' && names.some(name => existsSync(join(dir, name))));
}

// The Linux/WSL reader tool, when this environment calls for one but it is not on PATH.
// Separate from a plain "no image" read failure: wl-paste/xclip/powershell.exe missing is
// actionable in a way a text-only clipboard is not. `exists` is injectable for tests.
export function linuxClipboardToolMissing(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (cmd: string) => boolean = cmd => commandExists(cmd, env, platform),
): string | null {
  if (platform !== 'linux') return null;
  const reader = linuxClipboardImageReader(env);
  return reader !== null && !exists(reader.cmd) ? reader.cmd : null;
}

// The warning shown when the reader tool itself is missing. WSL reads the Windows clipboard
// through PowerShell, so suggesting wl-clipboard/xclip there would send the user to the wrong
// fix. Exported for tests: the WSL/Linux split is the decision.
export function missingClipboardToolNotice(
  cmd: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return isWsl(env)
    ? `Image paste in WSL needs ${cmd} on PATH — it reads the Windows clipboard through PowerShell. Restore it, then copy an image again.`
    : `Image paste needs ${cmd} installed (wl-clipboard on Wayland, xclip on X11) — the clipboard could not be read. Install it, then copy an image again.`;
}

// PNG bytes from a reader's stdout, or null for anything else. The check matters on X11: when xclip
// owns the selection (our own text copy uses it) it answers a request for image/png with its text.
export function parseLinuxClipboardOutput(stdout: Buffer, encoding?: 'base64'): Buffer | null {
  const bytes = encoding === 'base64' ? Buffer.from(stdout.toString('latin1'), 'base64') : stdout;
  return sniffKnownImageMime(bytes) === 'image/png' ? bytes : null;
}

// `env` and `timeoutMs` are parameters for the tests, which run it against a stand-in xclip.
export async function readLinuxClipboardImage(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 10_000,
): Promise<Buffer | null | 'timed-out'> {
  const reader = linuxClipboardImageReader(env);
  if (!reader) return null;
  try {
    // Raw bytes: a PNG read as utf8 would be corrupted, so stdout is kept as a buffer.
    // The timeout bounds a hung tool (a clipboard owner that never answers must not hang
    // ctrl-v); 10s leaves PowerShell cold-start in WSL ample room.
    const { stdout } = await run(reader.cmd, reader.args, {
      maxBuffer: MAX_BUFFER,
      encoding: 'buffer',
      timeout: timeoutMs,
      env,
    });
    return parseLinuxClipboardOutput(stdout, reader.encoding);
  } catch (err) {
    // `killed` with no error code is the timeout; output over maxBuffer is killed too, with a code.
    const { killed, code } = err as { killed?: boolean; code?: unknown };
    if (killed && typeof code !== 'string') return 'timed-out';
    // Missing tool, a text-only clipboard, or a display that is gone: all read as "no image".
    return null;
  }
}

// Pulls the bytes out of AppleScript's «data PNGf…» literal. Exported for tests: the osascript
// call itself needs a real clipboard, but this parse is where the format assumptions live.
export function parseAppleScriptData(stdout: string): Buffer | null {
  // \w{4} is the type code (PNGf, TIFF, …); whitespace is stripped from the hex body only,
  // since osascript is free to wrap a long literal across lines.
  const match = /«data \w{4}([0-9A-Fa-f\s]*)»/.exec(stdout);
  if (!match) return null;
  const bytes = Buffer.from(match[1].replace(/\s+/g, ''), 'hex');
  return bytes.length > 0 ? bytes : null;
}

// How /copy reaches a clipboard, in the order tried. A local tool is the sure way; the OSC 52
// escape asks the terminal to set its own clipboard, which is the only route that lands on the
// user's machine from an SSH session (a local tool there sets the remote machine's), but the
// terminal may refuse it without saying so. Exported for tests: the order is the decision.
export type ClipboardWriter = { cmd: string; args: string[] } | 'osc52';

export function clipboardWriters(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): ClipboardWriter[] {
  if (env.SSH_TTY || env.SSH_CONNECTION) return ['osc52'];
  if (platform === 'darwin') return [{ cmd: 'pbcopy', args: [] }, 'osc52'];
  if (platform === 'win32') {
    return [
      {
        cmd: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Console]::InputEncoding = [Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())',
        ],
      },
      'osc52',
    ];
  }
  const tools: ClipboardWriter[] = [];
  if (env.WAYLAND_DISPLAY) tools.push({ cmd: 'wl-copy', args: [] });
  if (env.DISPLAY) {
    tools.push({ cmd: 'xclip', args: ['-selection', 'clipboard'] });
    tools.push({ cmd: 'xsel', args: ['--clipboard', '--input'] });
  }
  return [...tools, 'osc52'];
}

// The OSC 52 sequence, wrapped for tmux's passthrough when inside it: tmux otherwise swallows it.
export function osc52Sequence(text: string, env: NodeJS.ProcessEnv): string {
  const seq = `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`;
  return env.TMUX ? `\x1bPtmux;${seq.replace(/\x1b/g, '\x1b\x1b')}\x1b\\` : seq;
}

export type ClipboardWrite = { ok: true; via: 'tool' | 'osc52' } | { ok: false };

export async function writeClipboardText(text: string): Promise<ClipboardWrite> {
  for (const writer of clipboardWriters(process.platform, process.env)) {
    if (writer === 'osc52') {
      if (!process.stdout.isTTY) continue;
      process.stdout.write(osc52Sequence(text, process.env));
      return { ok: true, via: 'osc52' };
    }
    if (await pipeTo(writer.cmd, writer.args, text)) return { ok: true, via: 'tool' };
  }
  return { ok: false };
}

// Resolves false for a missing tool, a non-zero exit or a hang, so the next writer gets its turn.
function pipeTo(cmd: string, args: string[], text: string): Promise<boolean> {
  return new Promise(resolve => {
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    // wl-copy and xclip stay running to serve the selection, so a write that has not exited by
    // now has still landed; only a missing tool or an error exit counts as a failure.
    const timer = setTimeout(() => finish(true), 2000);
    child.on('error', () => finish(false));
    child.on('close', code => finish(code === 0));
    child.stdin.on('error', () => finish(false));
    child.stdin.end(text);
  });
}
