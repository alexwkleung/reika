// Pastes a clipboard image into the built TUI through a real X11 terminal (#1244): xdotool presses
// ctrl-v in xterm, reika reads the clipboard with xclip, and the mock model server must receive the
// same PNG bytes. Unit tests stop at the command choice. Usage, after `pnpm run build`:
//   xvfb-run -a node scripts/x11-paste-check.mjs
// Needs xterm, xclip, xdotool and util-linux `script`.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
const PROMPT = 'what is in this picture';
const REPLY = 'PASTE_OK';

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

// Noise, so it does not compress: a real screenshot is large enough that X11 hands it over in
// pieces (INCR), which a tiny image would not exercise.
function noisePng(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Array.from({ length: height }, () =>
    Buffer.concat([Buffer.from([0]), randomBytes(width * 3)]),
  );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function startMockServer(onRequest) {
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'test', object: 'model' }] }));
      return;
    }
    const parts = [];
    req.on('data', part => parts.push(part));
    req.on('end', () => {
      onRequest(Buffer.concat(parts).toString('utf8'));
      const send = (delta, finish) =>
        res.write(
          `data: ${JSON.stringify({
            id: 'mock',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`,
        );
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      send({ role: 'assistant', content: REPLY }, null);
      send({}, 'stop');
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const work = mkdtempSync(join(tmpdir(), 'reika-x11-'));
const screenLog = join(work, 'screen.log');
const screenText = () =>
  existsSync(screenLog)
    ? readFileSync(screenLog, 'utf8').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    : '';

async function waitForScreen(text, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (screenText().includes(text)) return;
    await sleep(100);
  }
  throw new Error(`"${text}" never appeared on screen`);
}

// stdio ignored: xclip stays running to serve the selection, and an inherited pipe never closes.
function setClipboard(target, bytes) {
  const file = join(work, 'clipboard');
  writeFileSync(file, bytes);
  execFileSync('xclip', ['-selection', 'clipboard', '-t', target, '-i', file], {
    stdio: 'ignore',
    timeout: 10_000,
  });
}

const xdotool = (...args) => execFileSync('xdotool', args, { stdio: 'inherit', timeout: 60_000 });

const requests = [];
const server = await startMockServer(body => requests.push(body));
const home = join(work, 'home');
const project = join(work, 'project');
mkdirSync(home);
mkdirSync(project);

const env = {
  PATH: process.env.PATH,
  DISPLAY: process.env.DISPLAY,
  XAUTHORITY: process.env.XAUTHORITY,
  LANG: 'C.UTF-8',
  SHELL: '/bin/sh',
  HOME: home,
  REIKA_MODEL: 'test',
  REIKA_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
  REIKA_API_KEY: 'x',
  REIKA_VISION: 'native',
  REIKA_CONTEXT_WINDOW: '32000',
  REIKA_AUTOSAVE: '0',
};

let terminal;
try {
  terminal = spawn(
    'xterm',
    ['-geometry', '120x40', '-e', 'script', '-qfc', `"${process.execPath}" "${CLI}"`, screenLog],
    { cwd: project, env, stdio: 'inherit' },
  );
  terminal.on('error', err => console.error(`xterm: ${err.message}`));

  await waitForScreen('attach files');
  await sleep(1000);
  // No window manager under Xvfb, so nothing gives the window focus. Keys then go through XTEST
  // (no --window): xterm ignores the synthetic events --window sends.
  xdotool('search', '--sync', '--onlyvisible', '--class', 'xterm', 'windowfocus', '--sync');

  setClipboard('UTF8_STRING', Buffer.from('just text'));
  xdotool('key', 'ctrl+v');
  await waitForScreen('No image on the clipboard');
  console.log('ok: a text-only clipboard reads as no image');

  const png = noisePng(500, 400);
  setClipboard('image/png', png);
  xdotool('key', 'ctrl+v');
  await waitForScreen('Attached [Image 1]');
  console.log(`ok: ctrl-v attached the ${png.length}-byte image`);

  xdotool('type', '--delay', '60', PROMPT);
  await waitForScreen(PROMPT);
  xdotool('key', 'Return');
  await waitForScreen(REPLY);
  const turn = requests.find(body => body.includes(PROMPT));
  if (!turn) throw new Error('no request carried the prompt');
  if (!turn.includes(png.toString('base64'))) {
    throw new Error('the request did not carry the clipboard image byte for byte');
  }
  console.log('ok: the model received the same bytes');
} catch (err) {
  console.error(`FAIL: ${err.message}\n--- last screen output ---\n${screenText().slice(-3000)}`);
  process.exitCode = 1;
} finally {
  terminal?.kill();
  server.close();
  server.closeAllConnections();
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
