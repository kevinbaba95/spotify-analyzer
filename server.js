// Start server for the version of Rewind that people install from publik.
// Shows "Sign in with publik" first, then serves the app from this folder.
// rewind.kstutz.ch doesn't use this file: it serves the same static files directly.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSignedIn } from './publik.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const PUBLIK = process.env.PUBLIK_ORIGIN || 'https://publikhq.com'; // PUBLIK_ORIGIN: tests only
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

// What the gate page should show right now. Answers go back through `pending`.
const gate = { ready: false, screen: null, embedUrl: null };
let pending = null;

const ui = {
  show: (screen, signal) => new Promise(resolve => {
    gate.screen = screen;
    pending = { kind: 'action', resolve };
    signal.addEventListener('abort', () => { gate.screen = null; }, { once: true });
  }),
  signIn: embedUrl => new Promise(resolve => {
    gate.embedUrl = embedUrl;
    pending = { kind: 'signin', resolve: result => { gate.embedUrl = null; resolve(result); } };
  }),
};

function answer(kind, value) {
  if (pending?.kind !== kind) return false;
  if (kind === 'action' && !gate.screen?.buttons.some(b => b.action === value)) return false;
  if (kind === 'signin' && value !== 'done' && value !== 'closed') return false;
  const { resolve } = pending;
  pending = null;
  resolve(value);
  return true;
}

const GATE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Rewind: Sign in with publik</title>
<link rel="stylesheet" href="/css/styles.css">
<style>
  body { min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box; }
  main { max-width: 420px; text-align: center; display: grid; gap: 14px; justify-items: center; }
  h1, p { margin: 0; }
</style>
</head>
<body>
<main>
  <h1 id="title">Starting Rewind…</h1>
  <p id="body" role="status"></p>
  <p id="note" class="fine"></p>
  <div id="buttons" class="btn-row"></div>
  <p class="fine">publik counts when you open Rewind and how long you use it. It never sees your listening history.</p>
</main>
<script src="${PUBLIK}/embed.js"></script>
<script>
  const el = id => document.getElementById(id);
  const post = (path, value) => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value }) });
  let drawn = '', signingIn = false;
  function draw(s) {
    const now = JSON.stringify(s);
    if (now === drawn) return;
    drawn = now;
    el('title').textContent = s.title;
    el('body').textContent = s.body;
    el('note').textContent = s.note || '';
    el('buttons').replaceChildren(...s.buttons.map(b => {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'btn btn-primary'; btn.textContent = b.label;
      btn.onclick = () => { btn.disabled = true; drawn = ''; post('/publik/action', b.action); };
      return btn;
    }));
  }
  async function signIn(embedUrl) {
    signingIn = true;
    let result = 'closed';
    try {
      if (!window.Publik) throw new Error('embed.js did not load');
      if ((await window.Publik.signIn({ embedUrl })).signedIn) result = 'done';
    } catch (e) {
      console.error(e);
      alert('The publik sign-in could not load. Check your connection, reload this page and try again.');
    }
    await post('/publik/signin', result);
    signingIn = false;
  }
  async function tick() {
    try {
      const s = await (await fetch('/publik/state')).json();
      if (s.ready) return location.reload();
      if (s.embedUrl && !signingIn) signIn(s.embedUrl);
      else if (s.screen) draw(s.screen);
    } catch {
      drawn = '';
      el('title').textContent = 'Rewind has stopped';
      el('body').textContent = 'Start it again to continue.';
      el('note').textContent = ''; el('buttons').replaceChildren();
    }
    setTimeout(tick, 400);
  }
  tick();
</script>
</body>
</html>`;

const send = (res, status, type, body) => {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
  res.end(body);
};
const json = (res, status, value) => send(res, status, 'application/json', JSON.stringify(value));

async function readBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1000) throw new Error('too large');
  }
  return JSON.parse(body);
}

/** Only the app's own files: never the token, the sources around it or anything outside this folder. */
function appFile(pathname) {
  if (pathname === '/' || pathname === '/index.html') return join(ROOT, 'index.html');
  const file = normalize(join(ROOT, pathname));
  return ['css', 'js'].some(dir => file.startsWith(join(ROOT, dir) + sep)) ? file : null;
}

async function handle(req, res) {
  // Reject other websites: a foreign Host (DNS rebinding) or a cross-site POST.
  const host = req.headers.host || '';
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return send(res, 403, 'text/plain', 'Forbidden');
  const { pathname } = new URL(req.url, `http://${host}`);

  if (req.method === 'POST' && (pathname === '/publik/action' || pathname === '/publik/signin')) {
    if (req.headers.origin !== `http://${host}`) return send(res, 403, 'text/plain', 'Forbidden');
    const { value } = await readBody(req);
    return json(res, 200, { ok: answer(pathname === '/publik/action' ? 'action' : 'signin', value) });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', 'Method not allowed');
  if (pathname === '/publik/state') return json(res, 200, gate);

  const file = appFile(decodeURIComponent(pathname));
  if (!file) return send(res, 404, 'text/plain', 'Not found');
  // Until sign-in, only the stylesheet the gate page uses is served.
  if (!gate.ready && !file.endsWith('.css')) return send(res, 200, TYPES['.html'], GATE_PAGE);
  const data = await readFile(file).catch(() => null);
  return data ? send(res, 200, TYPES[extname(file)] || 'application/octet-stream', data) : send(res, 404, 'text/plain', 'Not found');
}

const server = createServer((req, res) => {
  handle(req, res).catch(() => { if (!res.headersSent) send(res, 400, 'text/plain', 'Bad request'); });
});
server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Close the other program, or set PORT to another number.` : e.message);
  process.exit(1);
});
// The self-test prints one line and exits, so it needs no server.
if (!process.env.PUBLIK_SELF_TEST) server.listen(PORT, '127.0.0.1', () => console.log(`Rewind is running at http://localhost:${PORT}`));

await ensureSignedIn(ui);
gate.ready = true;
