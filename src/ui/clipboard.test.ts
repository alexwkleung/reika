import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clipboardImageSupported,
  clipboardWriters,
  linuxClipboardImageReader,
  linuxClipboardToolMissing,
  missingClipboardToolNotice,
  osc52Sequence,
  parseAppleScriptData,
  parseLinuxClipboardOutput,
  readLinuxClipboardImage,
} from './clipboard.js';

describe('parseAppleScriptData', () => {
  it('decodes the «data PNGf…» literal osascript prints', () => {
    const out = parseAppleScriptData('«data PNGf89504E470D0A1A0A»\n');
    expect(out?.subarray(0, 4).toString('hex')).toBe('89504e47');
  });

  it('tolerates the whitespace osascript may wrap long payloads with', () => {
    const out = parseAppleScriptData('«data PNGf8950\n  4E47 0D0A1A0A»');
    expect(out?.toString('hex')).toBe('89504e470d0a1a0a');
  });

  it('accepts other four-character type codes (a TIFF-only clipboard)', () => {
    expect(parseAppleScriptData('«data TIFF4D4D002A»')?.toString('hex')).toBe('4d4d002a');
  });

  it('returns null for the text osascript prints when the clipboard holds a string', () => {
    expect(parseAppleScriptData('just some copied text')).toBeNull();
  });

  it('returns null for an empty payload rather than a zero-length image', () => {
    expect(parseAppleScriptData('«data PNGf»')).toBeNull();
  });
});

describe('linuxClipboardImageReader', () => {
  it('picks the tool the display server provides, Wayland first', () => {
    expect(linuxClipboardImageReader({ WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' })).toEqual({
      cmd: 'wl-paste',
      args: ['--no-newline', '--type', 'image/png'],
    });
    expect(linuxClipboardImageReader({ DISPLAY: ':0' })).toEqual({
      cmd: 'xclip',
      args: ['-selection', 'clipboard', '-t', 'image/png', '-o'],
    });
  });

  it('reads the Windows clipboard through PowerShell in WSL', () => {
    const reader = linuxClipboardImageReader({ WSL_DISTRO_NAME: 'Ubuntu', DISPLAY: ':0' });
    expect(reader?.cmd).toBe('powershell.exe');
    expect(reader?.encoding).toBe('base64');
  });

  it('has no reader without a display', () => {
    expect(linuxClipboardImageReader({})).toBeNull();
  });
});

describe('parseLinuxClipboardOutput', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00]);

  it('keeps PNG bytes as they are, raw or base64', () => {
    expect(parseLinuxClipboardOutput(png)).toEqual(png);
    expect(
      parseLinuxClipboardOutput(Buffer.from(`${png.toString('base64')}\r\n`), 'base64'),
    ).toEqual(png);
  });

  it('reads text or nothing as no image: xclip answers image/png with text it owns', () => {
    expect(parseLinuxClipboardOutput(Buffer.from('just text'))).toBeNull();
    expect(parseLinuxClipboardOutput(Buffer.alloc(0))).toBeNull();
    expect(parseLinuxClipboardOutput(Buffer.alloc(0), 'base64')).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('readLinuxClipboardImage', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reika-xclip-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const readWithXclip = (script: string, timeoutMs?: number) => {
    writeFileSync(join(dir, 'xclip'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return readLinuxClipboardImage({ DISPLAY: ':0', PATH: `${dir}:/usr/bin:/bin` }, timeoutMs);
  };

  it('returns the bytes unchanged, including ones that are not valid utf8', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00]);
    writeFileSync(join(dir, 'shot.png'), png);
    expect(await readWithXclip(`cat "${dir}/shot.png"`)).toEqual(png);
  });

  it('reads a failing tool as no image', async () => {
    expect(await readWithXclip('exit 1')).toBeNull();
  });

  it('tells a tool that never answers from an empty clipboard', async () => {
    expect(await readWithXclip('exec sleep 30', 200)).toBe('timed-out');
  });
});

describe('linuxClipboardToolMissing', () => {
  const missing = (): boolean => false;
  const present = (): boolean => true;

  it('names the reader tool that is not on PATH', () => {
    expect(linuxClipboardToolMissing({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux', missing)).toBe(
      'wl-paste',
    );
    expect(linuxClipboardToolMissing({ DISPLAY: ':0' }, 'linux', missing)).toBe('xclip');
    expect(linuxClipboardToolMissing({ WSL_DISTRO_NAME: 'Ubuntu' }, 'linux', missing)).toBe(
      'powershell.exe',
    );
  });

  it('reports nothing when the tool is present, non-Linux, or no reader applies', () => {
    expect(
      linuxClipboardToolMissing({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux', present),
    ).toBeNull();
    expect(
      linuxClipboardToolMissing({ WAYLAND_DISPLAY: 'wayland-0' }, 'darwin', missing),
    ).toBeNull();
    expect(linuxClipboardToolMissing({}, 'linux', missing)).toBeNull();
  });

  it('gives WSL the PowerShell notice, never the wl-clipboard/xclip one', () => {
    const wsl = missingClipboardToolNotice('powershell.exe', { WSL_DISTRO_NAME: 'Ubuntu' });
    expect(wsl).toContain('WSL');
    expect(wsl).toContain('powershell.exe');
    expect(wsl).not.toContain('wl-clipboard');
    const linux = missingClipboardToolNotice('wl-paste', { WAYLAND_DISPLAY: 'wayland-0' });
    expect(linux).toContain('wl-paste');
    expect(linux).toContain('wl-clipboard');
    expect(linux).not.toContain('WSL');
  });
});

describe('clipboardImageSupported', () => {
  it('is true where a reader exists, and false on a headless Linux', () => {
    expect(clipboardImageSupported('darwin', {})).toBe(true);
    expect(clipboardImageSupported('win32', {})).toBe(true);
    expect(clipboardImageSupported('linux', { WAYLAND_DISPLAY: 'wayland-0' })).toBe(true);
    expect(clipboardImageSupported('linux', {})).toBe(false);
    expect(clipboardImageSupported('freebsd', {})).toBe(false);
  });
});

describe('clipboardWriters', () => {
  const cmds = (w: ReturnType<typeof clipboardWriters>) =>
    w.map(x => (x === 'osc52' ? 'osc52' : x.cmd));

  it('uses the platform tool first and the terminal as the fallback', () => {
    expect(cmds(clipboardWriters('darwin', {}))).toEqual(['pbcopy', 'osc52']);
    expect(cmds(clipboardWriters('win32', {}))).toEqual(['powershell.exe', 'osc52']);
    expect(cmds(clipboardWriters('linux', { WAYLAND_DISPLAY: 'w', DISPLAY: ':0' }))).toEqual([
      'wl-copy',
      'xclip',
      'xsel',
      'osc52',
    ]);
    expect(cmds(clipboardWriters('linux', {}))).toEqual(['osc52']);
  });

  it('asks the terminal over SSH, where a local tool would set the remote clipboard', () => {
    expect(cmds(clipboardWriters('darwin', { SSH_TTY: '/dev/ttys001' }))).toEqual(['osc52']);
  });
});

describe('osc52Sequence', () => {
  it('base64-encodes the text, and wraps it for tmux passthrough inside tmux', () => {
    const b64 = Buffer.from('héllo').toString('base64');
    expect(osc52Sequence('héllo', {})).toBe(`\x1b]52;c;${b64}\x07`);
    expect(osc52Sequence('héllo', { TMUX: '1' })).toBe(`\x1bPtmux;\x1b\x1b]52;c;${b64}\x07\x1b\\`);
  });
});
