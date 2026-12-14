import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// A screenshot pasted as hex through a pipe is ~2× its byte size; generous so a large
// retina capture can't silently truncate.
const MAX_BUFFER = 128 * 1024 * 1024;

// The terminal never hands us image bytes — a paste is always text — so reading the system
// clipboard ourselves is the only way in. Platform-gated rather than dependency-backed:
// every OS ships something that can do this, and none of them are worth an npm package.
export function clipboardImageSupported(): boolean {
  return process.platform === 'darwin' || process.platform === 'win32';
}

// Encoded PNG bytes from the clipboard, or null when it holds no image (text, files, empty).
// Never throws for the ordinary "no image there" case — that's a normal ctrl-v outcome.
export async function readClipboardImage(): Promise<Buffer | null> {
  if (process.platform === 'darwin') return readDarwin();
  if (process.platform === 'win32') return readWin32();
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
