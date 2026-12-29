// Records the README and landing media: docs/demo.gif, docs/demo-web.gif, docs/web.png and the link
// preview, docs/public/social-preview.png.
// Needs Chrome, ffmpeg and python3 with numpy, plus ttyd for the terminal (`brew install ttyd ffmpeg`).
// Start your model server, then run from anywhere:
//   node docs/demo/record.mjs terminal   the TUI, in a terminal drawn like the iTerm2 profile below
//   node docs/demo/record.mjs web        the same task in `reika web`
//   node docs/demo/record.mjs still      docs/web.png: one turn, with made-up sessions in the pane
//   node docs/demo/record.mjs banner     the link preview, around the first edit of a terminal turn
// Each run is a numbered take in /tmp/reika-demo-takes and never touches docs/. Watch the takes, then
// copy the one to keep with the command it prints. Captions say what the model did in that take, so
// they change with it: README.md, README.zh-CN.md, docs/index.md, docs/zh/index.md.
//
//   --mock               a scripted model instead of yours, to check the look without a GPU
//   REIKA_DEMO_MODEL=id  the model for the take
//   REIKA_DEMO_BIN=reika an installed build instead of this checkout's source
//   REIKA_CHROME_PATH    a browser other than Google Chrome
//
// Every take starts from a fresh git copy of docs/demo/project and runs under a temp HOME holding only
// a copy of ~/.config/reika/.env, so your sessions, skills and last mode never show. Headless Chrome
// draws both front ends, and its frames are stored losslessly: a 4:2:0 video, which is what VHS
// writes, smears coloured text before the gif is made.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../..');
const PROMPT =
  'withRetry in src/fetch.js never backs off, make it exponential and add a test for the delays';
const FPS = 12;
const TYPING_MS = 45;
const HOLD_MS = 6_000; // recorded past the turn's end, for the cut's hold
const TURN_TIMEOUT_MS = 30 * 60_000;
const SPEED = 3;
const TAKES = '/tmp/reika-demo-takes';
const MAX_BANNER_ROWS = 12;

// The project paths are short and fixed because the page and the sandbox note show them.
const KINDS = {
  terminal: { project: '/tmp/reika-demo', width: 1280, height: 760, keep: 'demo.gif' },
  web: { project: '/tmp/reika-demo-web', width: 1280, height: 760, keep: 'demo-web.gif' },
  still: { project: '/tmp/tinyfetch', width: 1440, height: 968, keep: 'web.png' },
  banner: {
    project: '/tmp/reika-demo',
    width: 1122,
    height: 760,
    keep: 'public/social-preview.png',
  },
};

// iTerm2's stock dark colours in Meslo LG L, on the web page's background so the landing's two gifs
// match. xterm rounds a cell down to whole pixels, so at 16 (9.63px a character) the letters sit too
// close; 16.61 makes a character 10px exactly.
const TERMINAL = {
  fontFamily: "'MesloLGL Nerd Font Mono', 'Meslo LG L', Menlo, monospace",
  fontSize: 16.61,
  padding: 20,
  theme: {
    background: '#141414',
    foreground: '#bbbbbb',
    cursor: '#bbbbbb',
    black: '#000000',
    red: '#bb0000',
    green: '#00bb00',
    yellow: '#bbbb00',
    blue: '#0000bb',
    magenta: '#bb00bb',
    cyan: '#00bbbb',
    white: '#bbbbbb',
    brightBlack: '#555555',
    brightRed: '#ff5555',
    brightGreen: '#55ff55',
    brightYellow: '#ffff55',
    brightBlue: '#5555ff',
    brightMagenta: '#ff55ff',
    brightCyan: '#55ffff',
    brightWhite: '#ffffff',
  },
};

// The still's history pane: [title, hours ago, messages].
const MADE_UP_SESSIONS = [
  ['Add jitter option to withRetry', 26, 42],
  ['Why does the timeout test hang on CI', 30, 67],
  ['Plan: streaming response bodies', 50, 31],
  ['Rename fetchJson to getJson across the package', 54, 88],
  ['Review PR #31', 75, 54],
  ['Write a README example for AbortSignal', 99, 19],
  ['Port the test suite to node:test', 123, 126],
  ['Explain how headers are merged', 147, 23],
];

const args = process.argv.slice(2);
const kind = args.find(a => !a.startsWith('--'));
const mock = args.includes('--mock');
const unknown = args.filter(a => a !== kind && a !== '--mock');
if (!Object.hasOwn(KINDS, kind ?? '') || unknown.length > 0) {
  console.error('usage: node docs/demo/record.mjs terminal|web|still|banner [--mock]');
  process.exit(2);
}
const { project, width, height, keep } = KINDS[kind];

const inTerminal = kind === 'terminal' || kind === 'banner';
// Link previews are shown small, so the banner's text is larger: 21.6 is a 13px character. Meslo LG S is
// the same letters with less line spacing, which fits the diff in the banner's window.
const fontSize = kind === 'banner' ? 21.6 : TERMINAL.fontSize;
const fontFamily =
  kind === 'banner'
    ? TERMINAL.fontFamily.replaceAll('LGL', 'LGS').replace('LG L', 'LG S')
    : TERMINAL.fontFamily;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const work = mkdtempSync(join(tmpdir(), 'reika-demo-record-'));
const home = join(work, 'home');
const frames = join(work, 'frames');
const children = [];

function start(command, commandArgs, options = {}) {
  const child = spawn(command, commandArgs, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
  child.output = '';
  child.stdout?.on('data', d => (child.output += d));
  child.stderr?.on('data', d => (child.output += d));
  child.on('error', err => (child.output += `${command}: ${err.message}`));
  children.push(child);
  return child;
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { stdio: 'inherit', ...options });
  if (result.status !== 0) {
    throw new Error(`${command} failed${result.error ? `: ${result.error.message}` : ''}`);
  }
}

async function outputMatch(child, pattern, what) {
  for (let i = 0; i < 240; i++) {
    const match = child.output.match(pattern);
    if (match) return match[0];
    if (child.exitCode !== null) break;
    await sleep(250);
  }
  throw new Error(`${what}:\n${child.output}`);
}

// The children write under `work` as they exit (Chrome's profile, reika's save), so wait for them.
async function cleanup() {
  await Promise.all(
    children.map(
      child =>
        new Promise(resolve => {
          if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
            return resolve();
          }
          child.once('exit', resolve);
          child.kill();
          setTimeout(() => (child.kill('SIGKILL'), resolve()), 5_000).unref();
        }),
    ),
  );
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

function prepareProject() {
  rmSync(project, { recursive: true, force: true });
  cpSync(join(HERE, 'project'), project, { recursive: true });
  run('git', ['init', '-q'], { cwd: project });
  run('git', ['add', '-A'], { cwd: project });
  run('git', ['commit', '-qm', 'init'], { cwd: project });
}

function prepareHome(model) {
  const config = join(home, '.config/reika');
  mkdirSync(config, { recursive: true });
  const env = join(homedir(), '.config/reika/.env');
  if (existsSync(env)) copyFileSync(env, join(config, '.env'));
  if (kind !== 'still') return;
  // A listing reads only the header line, and nothing here opens one. The folder name is
  // projectHistoryDir's (src/store/sessions.ts).
  const cwd = realpathSync(project);
  const hash = createHash('sha1').update(cwd).digest('hex').slice(0, 8);
  const dir = join(config, 'history/projects', `${basename(cwd)}-${hash}`);
  mkdirSync(dir, { recursive: true });
  MADE_UP_SESSIONS.forEach(([title, hoursAgo, messageCount], i) => {
    const savedAt = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
    const header = { version: 1, savedAt, model, cwd, messageCount, mode: 'agent', title };
    writeFileSync(join(dir, `made-up-${i}.jsonl`), JSON.stringify(header) + '\n');
  });
}

// The model id the page will show for the take, so the made-up sessions name the same one.
function modelName() {
  if (mock) return 'mock-model';
  if (process.env.REIKA_DEMO_MODEL) return process.env.REIKA_DEMO_MODEL;
  if (process.env.REIKA_MODEL) return process.env.REIKA_MODEL;
  const env = join(homedir(), '.config/reika/.env');
  const line = existsSync(env) && readFileSync(env, 'utf8').match(/^\s*REIKA_MODEL=(.*)$/m);
  return line ? line[1].replace(/["']/g, '').split(',')[0].trim() : undefined;
}

async function reikaEnv(model) {
  const env = {
    ...process.env,
    HOME: home,
    REIKA_DEFAULT_MODE: 'agent',
    REIKA_SANDBOX_WRITE_PATHS: '', // the sandbox note prints them
    COLORTERM: 'truecolor',
    ...(process.env.REIKA_DEMO_MODEL ? { REIKA_MODEL: model } : {}),
  };
  // The shell this runs from would otherwise decide how the TUI draws.
  for (const key of ['NO_COLOR', 'FORCE_COLOR', 'CI', 'TERM_PROGRAM', 'TMUX']) delete env[key];
  if (!mock) return env;
  const server = start(process.execPath, [join(HERE, 'mock-model.mjs')]);
  const url = await outputMatch(server, /http:\S+/, 'the mock model did not start');
  return {
    ...env,
    REIKA_MODEL: model,
    REIKA_BASE_URL: url,
    REIKA_API_KEY: 'x',
    REIKA_CONTEXT_WINDOW: '32000',
    REIKA_PROFILES: '',
    REIKA_VISION_MODEL: '',
  };
}

function reikaCommand(...reikaArgs) {
  const bin = process.env.REIKA_DEMO_BIN;
  if (bin) return [bin, ...reikaArgs];
  return [
    join(ROOT, 'node_modules/.bin/tsx'),
    '--tsconfig',
    join(ROOT, 'tsconfig.json'),
    join(ROOT, 'src/cli.tsx'),
    ...reikaArgs,
  ];
}

// Returns the page to open.
async function startFrontEnd(env) {
  if (!inTerminal) {
    // The server reads the built page, so a stale dist/web would record an old one.
    if (!process.env.REIKA_DEMO_BIN)
      run('pnpm', ['run', 'build:web'], { cwd: ROOT, stdio: 'ignore' });
    const [command, ...rest] = reikaCommand('web');
    const reika = start(command, rest, { cwd: project, env });
    return outputMatch(reika, /http:\/\/127\.0\.0\.1:\d+\/#code=\S+/, 'reika web printed no link');
  }
  const options = {
    fontFamily,
    fontSize,
    theme: JSON.stringify(TERMINAL.theme),
    rendererType: 'canvas',
    disableLeaveAlert: true,
    disableResizeOverlay: true,
  };
  const ttyd = start(
    'ttyd',
    [
      ...['-p', '0', '-i', '127.0.0.1', '-W', '-O', '-m', '1', '-w', project],
      ...Object.entries(options).flatMap(([key, value]) => ['-t', `${key}=${value}`]),
      ...reikaCommand(),
    ],
    { env },
  );
  const port = (await outputMatch(ttyd, /port: \d+/, 'ttyd did not start')).slice('port: '.length);
  return `http://127.0.0.1:${port}/`;
}

async function openChrome() {
  const profile = join(work, 'chrome');
  const chrome = start(
    process.env.REIKA_CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--hide-scrollbars',
      `--window-size=${width},${height}`,
      'about:blank',
    ],
  );
  const endpoint = await outputMatch(chrome, /ws:\/\/\S+/, 'Chrome opened no DevTools port');
  const pages = await (await fetch(`http://${new URL(endpoint).host}/json/list`)).json();
  const ws = new WebSocket(pages.find(t => t.type === 'page').webSocketDebuggerUrl);
  const pending = new Map();
  const shots = [];
  let seq = 0;
  const cdp = (method, params = {}) => {
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject, method }));
  };
  ws.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg.method === 'Page.screencastFrame') {
      const { data, metadata, sessionId } = msg.params;
      const file = join(frames, `${String(shots.length).padStart(6, '0')}.png`);
      writeFileSync(file, Buffer.from(data, 'base64'));
      shots.push({ file, at: metadata.timestamp * 1000 });
      void cdp('Page.screencastFrameAck', { sessionId });
      return;
    }
    const waiting = pending.get(msg.id);
    if (!waiting) return;
    pending.delete(msg.id);
    if (msg.error) waiting.reject(new Error(`${waiting.method}: ${msg.error.message}`));
    else waiting.resolve(msg.result);
  };
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
  const evaluate = async expression => {
    const r = await cdp('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error(`${expression}: ${r.exceptionDetails.text}`);
    return r.result.value;
  };
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  const resize = (w, h) =>
    cdp('Emulation.setDeviceMetricsOverride', {
      width: w,
      height: h,
      deviceScaleFactor: 1,
      mobile: false,
    });
  await resize(width, height);
  return { cdp, evaluate, resize, shots, close: () => ws.close() };
}

// xterm draws to a canvas, so its text is read from the buffer, scrollback included.
const VISIBLE_TEXT = inTerminal
  ? `(() => { const b = window.term?.buffer.active; if (!b) return '';
        return Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true)).join('\\n'); })()`
  : 'document.body.innerText';

async function waitFor(chrome, what, expression, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await chrome.evaluate(expression)) return;
    await sleep(250);
  }
  throw new Error(`never saw ${what}:\n${await chrome.evaluate(VISIBLE_TEXT)}`);
}

async function openFrontEnd(chrome, url) {
  await chrome.cdp('Page.navigate', { url });
  if (inTerminal) {
    await waitFor(chrome, 'the terminal', '!!window.term', 30_000);
    // The body carries the padding, so the terminal's own fit sees the smaller box.
    await chrome.evaluate(`(() => { const s = document.createElement('style');
      s.textContent = 'html,body{background:${TERMINAL.theme.background}!important}' +
        'body{box-sizing:border-box;padding:${TERMINAL.padding}px!important}' +
        '.terminal{padding:0!important;height:100%!important}.xterm-viewport{overflow:hidden!important}';
      document.head.append(s); window.dispatchEvent(new Event('resize')); })()`);
  }
  const ready = inTerminal
    ? `${VISIBLE_TEXT}.includes('Type / for commands')`
    : `!!document.querySelector('.status-strip')`;
  await waitFor(chrome, 'a session', ready, 60_000);
  await chrome.evaluate(
    `document.querySelector('${inTerminal ? '.xterm-helper-textarea' : 'textarea.composer-input'}').focus()`,
  );
  await sleep(1_500);
}

async function sendPrompt(chrome) {
  for (const text of PROMPT) {
    await chrome.cdp('Input.insertText', { text });
    await sleep(TYPING_MS);
  }
  await sleep(500);
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await chrome.cdp('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter });
  await chrome.cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
}

const turnEnds = chrome =>
  waitFor(chrome, 'the turn to end', `${VISIBLE_TEXT}.includes('Worked for')`, TURN_TIMEOUT_MS);

function nextTake(extension) {
  mkdirSync(TAKES, { recursive: true });
  const name = mock ? `${kind}-mock` : kind;
  for (let n = 1; ; n++) {
    if (!existsSync(join(TAKES, `${name}-${n}.${extension}`))) return join(TAKES, `${name}-${n}`);
  }
}

async function recordGif(chrome) {
  const started = Date.now();
  await chrome.cdp('Page.startScreencast', { format: 'png', maxWidth: width, maxHeight: height });
  await sleep(1_000);
  await sendPrompt(chrome);
  const sent = Date.now();
  await turnEnds(chrome);
  const ended = Date.now();
  await sleep(HOLD_MS);
  await chrome.cdp('Page.stopScreencast');
  const stopped = Date.now();
  await sleep(300);
  const { shots } = chrome;
  if (shots.length === 0) throw new Error('the screencast sent no frames');

  // Chrome sends a frame only when the page changes, so each one is held until the next.
  const lines = shots.flatMap((shot, i) => {
    const next = shots[i + 1]?.at ?? Math.max(stopped, shot.at + 1000 / FPS);
    return [
      `file '${shot.file}'`,
      `duration ${Math.max(0.001, (next - shot.at) / 1000).toFixed(3)}`,
    ];
  });
  lines.push(`file '${shots.at(-1).file}'`);
  const list = join(work, 'frames.txt');
  writeFileSync(list, lines.join('\n') + '\n');
  const take = nextTake('gif');
  run('ffmpeg', [
    ...['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list],
    ...['-vf', `fps=${FPS}`, '-c:v', 'ffv1', `${take}.mkv`],
  ]);
  const seconds = at => Math.max(0, (at - Math.min(started, shots[0].at)) / 1000).toFixed(1);
  const cut = [seconds(ended), `${take}.mkv`, String(SPEED), `${take}.gif`, seconds(sent + 1_000)];
  run(join(ROOT, 'scripts/demo-cut.sh'), cut);
  console.log(
    `\nturn took ${((ended - sent) / 1000).toFixed(0)}s, sped up ${SPEED}x. To cut it again:`,
  );
  console.log(`  scripts/demo-cut.sh ${cut.join(' ')}`);
  return [
    [`${take}.gif`, `docs/${keep}`],
    [`${take}-poster.png`, `docs/${keep.replace('.gif', '-poster.png')}`],
  ];
}

async function takeStill(chrome) {
  await sendPrompt(chrome);
  await turnEnds(chrome);
  // Left at the bottom: scrolled up, the page draws its Jump to latest pill over the reply.
  await chrome.evaluate(`document.activeElement?.blur()`);
  await sleep(1_500);
  const { data } = await chrome.cdp('Page.captureScreenshot', { format: 'png' });

  // Headless Chrome has no window, so the frame `reika web --window` opens in is drawn here.
  const bar = 32;
  const margin = 56;
  const dots = ['#ff5f57', '#febc2e', '#28c840'].map(c => `<i style="background:${c}"></i>`);
  const html = `<style>
      body { margin: ${margin}px }
      main { width: ${width}px; border-radius: 12px; overflow: hidden; background: #1e1e1e;
        box-shadow: 0 0 0 1px #0009, inset 0 0 0 1px #fff3, 0 18px 40px #0008 }
      header { height: ${bar}px; display: flex; align-items: center; gap: 9px; padding-left: 10px;
        font: 600 13px system-ui; color: #b5b5b5 }
      i { width: 14px; height: 14px; border-radius: 50% }
      span { margin-left: 8px }
      img { display: block }
    </style><main><header>${dots.join('')}<span>reika</span></header>
    <img src="data:image/png;base64,${data}"></main>`;
  return drawTake(chrome, width + 2 * margin, height + bar + 2 * margin, html);
}

async function takeBanner(chrome) {
  await sendPrompt(chrome);
  await turnEnds(chrome);
  const text = (await chrome.evaluate(VISIBLE_TEXT)).split('\n');
  const edited = text.findIndex(line => line.includes('Edited src/fetch.js at'));
  // The diff is the numbered rows under the edit; a wrapped row ends it, and reads badly anyway.
  let end = edited + 2;
  while (/^\s+\d+\s/.test(text[end] ?? '')) end++;
  const rows = end - (edited - 1);
  if (edited < 1 || rows < 5) throw new Error('no edit of src/fetch.js with a diff; take it again');
  if (rows > MAX_BANNER_ROWS) throw new Error(`the diff is too long (${rows} rows); take it again`);
  const box = await chrome.evaluate(`(() => {
    window.term.scrollToLine(${edited - 1});
    const screen = document.querySelector('.xterm-screen').getBoundingClientRect();
    const first = ${edited - 1} - window.term.buffer.active.viewportY;
    return { top: screen.top, row: screen.height / window.term.rows, first };
  })()`);
  await sleep(500);
  const { data } = await chrome.cdp('Page.captureScreenshot', {
    format: 'png',
    clip: { x: 0, y: box.top + box.first * box.row, width, height: rows * box.row, scale: 1 },
  });
  const logo = readFileSync(join(ROOT, 'docs/assets/reika-dark.svg'), 'utf8');
  const html = `<style>
      body { margin: 0; width: 1280px; height: 640px; position: relative; overflow: hidden;
        background: radial-gradient(720px 260px at 50% 0, #281b27, #141114) }
      svg { overflow: visible }
      .logo > svg { width: 233px; height: 89px }
      .logo { position: absolute; left: 80px; top: 76px }
      p { position: absolute; right: 80px; top: 89px; margin: 0; text-align: right;
        font: 23px/31px Helvetica, Arial, sans-serif; color: #cfc3cf }
      b { color: #efe3ef }
      main { position: absolute; left: 79px; top: 186px; width: ${width}px; height: 368px;
        display: flex; flex-direction: column; border-radius: 12px; overflow: hidden;
        background: ${TERMINAL.theme.background}; box-shadow: 0 0 0 1px #3a2f39, 0 18px 50px #0008 }
      header { flex: none; height: 26px; display: flex; align-items: center; gap: 7px; padding-left: 13px;
        background: #232023 }
      i { width: 11px; height: 11px; border-radius: 50%; background: #4a414a }
      img { display: block; margin: auto 0 }
    </style><div class="logo">${logo}</div>
    <p>A coding agent CLI for local and hosted models,<br><b>designed around small local models first.</b></p>
    <main><header><i></i><i></i><i></i></header><img src="data:image/png;base64,${data}"></main>`;
  return drawTake(chrome, 1280, 640, html);
}

async function drawTake(chrome, w, h, html) {
  await chrome.resize(w, h);
  await chrome.cdp('Page.navigate', { url: 'about:blank' });
  await chrome.cdp('Emulation.setDefaultBackgroundColorOverride', {
    color: { r: 0, g: 0, b: 0, a: 0 },
  });
  await chrome.evaluate(`(async () => {
    document.documentElement.innerHTML = ${JSON.stringify(html)};
    await document.querySelector('img').decode();
  })()`);
  const { data } = await chrome.cdp('Page.captureScreenshot', { format: 'png' });
  const take = `${nextTake('png')}.png`;
  writeFileSync(take, Buffer.from(data, 'base64'));
  return [[take, `docs/${keep}`]];
}

let failed = false;
try {
  mkdirSync(frames);
  const model = modelName();
  prepareProject();
  prepareHome(model);
  const url = await startFrontEnd(await reikaEnv(model));
  const chrome = await openChrome();
  await openFrontEnd(chrome, url);
  const take = { still: takeStill, banner: takeBanner }[kind] ?? recordGif;
  const files = await take(chrome);
  chrome.close();
  console.log(`\nwrote ${files.map(([from]) => from).join(' and ')}`);
  if (!mock) {
    console.log('To keep this take:');
    console.log(`  ${files.map(([from, to]) => `cp ${from} ${to}`).join(' && ')}`);
  }
} catch (err) {
  failed = true;
  console.error(String(err?.message ?? err));
} finally {
  await cleanup();
  process.exit(failed ? 1 : 0);
}
