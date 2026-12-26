import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const listen = s => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const until = async fn => {
  for (let i = 0; i < 100; i++) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('timed out');
};

/** A stand-in for publik, so the tests need no network and no real token. */
async function fakePublik() {
  const state = { claimed: false, events: [], installs: [] };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const reply = (status, v) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (req.url === '/api/v1/installs') state.installs.push(JSON.parse(body));
    if (req.url === '/api/v1/installs') return reply(201, { key: 'pk_test', install_id: JSON.parse(body).install_id });
    if (req.url === '/api/v1/wallet') return reply(200, { claim_state: state.claimed ? 'claimed' : 'anonymous', embed_url: `http://127.0.0.1:${state.port}/embed/claim/x` });
    if (req.url === '/api/v1/telemetry') { state.events.push(JSON.parse(body)); return reply(200, {}); }
    reply(404, {});
  });
  state.port = await listen(server);
  state.close = () => { server.closeAllConnections(); server.close(); };
  return state;
}

function start(publik, port, extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'rewind-test-'));
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, LOCALAPPDATA: home, PORT: String(port),
    PUBLIK_ORIGIN: `http://127.0.0.1:${publik.port}`, PUBLIK_APP_TOKEN: 'pat_test', ...extra };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  const exited = new Promise(r => child.on('exit', r));
  return { exited, output: () => out, stop: async () => { child.kill(); await exited; rmSync(home, { recursive: true, force: true }); } };
}

async function freePort() {
  const s = createServer();
  const port = await listen(s);
  await new Promise(r => s.close(r));
  return port;
}

test('publik version: nothing opens before sign-in, everything after it', async () => {
  const publik = await fakePublik();
  const port = await freePort();
  const app = start(publik, port);
  const base = `http://127.0.0.1:${port}`;
  const state = async () => (await fetch(`${base}/publik/state`)).json();
  const post = (path, value, origin = base) => fetch(base + path, { method: 'POST', headers: { origin }, body: JSON.stringify({ value }) });
  try {
    await until(async () => (await state()).screen?.id === 'sign_in');
    assert.match(await (await fetch(base)).text(), /Sign in with publik/);
    assert.doesNotMatch(await (await fetch(`${base}/js/app.js`)).text(), /^import /m);
    assert.equal((await post('/publik/action', 'sign_in', 'https://evil.example')).status, 403);

    // Closing the sign-in without finishing leads back to the gate.
    await post('/publik/action', 'sign_in');
    await until(async () => (await state()).embedUrl);
    await post('/publik/signin', 'done');
    await until(async () => (await state()).screen?.id === 'sign_in');
    assert.equal((await state()).ready, false);

    publik.claimed = true;
    await post('/publik/action', 'sign_in');
    await until(async () => (await state()).embedUrl);
    await post('/publik/signin', 'done');
    await until(async () => (await state()).ready);
    assert.match(await (await fetch(base)).text(), /id="upload-btn"/);
    assert.match((await fetch(`${base}/js/app.js`)).headers.get('content-type'), /javascript/);
    for (const p of ['/publik-app-token.txt', '/server.js', '/js/..%2fpackage.json']) assert.equal((await fetch(base + p)).status, 404, p);
    await until(async () => publik.events.length);
    assert.equal(publik.events[0].event, 'app_opened');
    assert.equal(publik.events[0].app, 'rewind');
    // The computer's name stays on the computer.
    for (const sent of [...publik.installs, ...publik.events]) assert.ok(!JSON.stringify(sent).includes(hostname()) && !('device_name' in sent));
  } finally { await app.stop(); publik.close(); }
});

test('publik self-test prints one line and exits', async () => {
  const publik = await fakePublik();
  const app = start(publik, 0, { PUBLIK_SELF_TEST: '1' });
  try {
    assert.equal(await app.exited, 0);
    assert.equal(app.output(), 'publik self-test: ok rewind 1.0.0\n');
  } finally { await app.stop(); publik.close(); }
});
