#!/usr/bin/env node
// `reika search` and `reika fetch` through an installed reika, with no model and no turn: the two
// commands whose page extractor (defuddle + linkedom) is a lazy import, which is where a bundling
// fault shows. release-check's import pass never reaches that path.
// Usage: release-web.mjs <path to reika bin> <cwd> <home>
import { spawn } from 'node:child_process';
import http from 'node:http';

const [bin, cwd, home] = process.argv.slice(2);
// No underscores: the extractor emits markdown and would escape them.
const MARKER = 'webclimarker7731';

const server = http.createServer((req, res) => {
  if (req.url?.startsWith('/search')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        results: [
          { title: 'Release check', url: `${origin}/page`, content: `snippet with ${MARKER}` },
        ],
      }),
    );
    return;
  }
  if (req.url === '/page') {
    res.writeHead(200, { 'content-type': 'text/html' });
    const body = `The page text carries ${MARKER} for the extractor. `.repeat(12);
    res.end(
      `<html><head><title>Web</title></head><body><article><h1>Web</h1><p>${body}</p></article></body></html>`,
    );
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

// No REIKA_MODEL anywhere: both commands have to run without one.
function reika(args) {
  return new Promise(resolve => {
    const child = spawn(bin, args, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TERM: 'dumb',
        REIKA_CDP_SEARCH: '0',
        REIKA_SEARXNG_URL: origin,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', c => (stdout += c));
    child.stderr.on('data', c => (stderr += c));
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

const problems = [];
function check(what, r, run) {
  const said = [];
  run(said);
  if (said.length === 0) return;
  problems.push(what);
  console.error(`--- ${what}\nexit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
  console.error(said.join('\n'));
}

const search = await reika(['search', '--json', 'release check']);
check('search', search, said => {
  if (search.code !== 0) said.push(`exited ${search.code}`);
  let got;
  try {
    got = JSON.parse(search.stdout);
  } catch {
    said.push('printed no JSON');
    return;
  }
  if (got.results?.[0]?.snippet?.includes(MARKER) !== true) said.push('lost the snippet');
});

const fetched = await reika(['fetch', '--allow-private', `${origin}/page`]);
check('fetch', fetched, said => {
  if (fetched.code !== 0) said.push(`exited ${fetched.code}`);
  if (!fetched.stdout.includes(MARKER)) said.push('lost the page text');
  if (fetched.stdout.includes('<article>')) said.push('printed raw HTML');
  if (fetched.stdout.includes('untrusted')) said.push('added the model-only page header');
  if (fetched.stderr !== '') said.push('wrote to stderr on a good fetch');
});

server.close();
if (problems.length) {
  console.error(`${problems.join(', ')} failed`);
  process.exit(1);
}
console.log('web commands ok: search printed its results, fetch extracted the page, no model');
