// The HTTP server and the WebSocket over real sockets, on a site made in a temporary directory.

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { gzipSync, gunzipSync } from 'node:zlib';
import WebSocket from 'ws';
import { createApp } from '../server/app.js';
import { parseFrameAncestors, readConfig } from '../server/config.js';
import { acceptsGzip, loadSite } from '../server/static.js';

const IMPORT_MAP = '{"imports":{"three":"./vendor/three/three.module.js"}}';
const INDEX = `<!DOCTYPE html><html><head><script type="importmap">${IMPORT_MAP}</script></head>` +
  '<body><script type="module" src="./cfg/lobby.js"></script></body></html>';
const WAD = Buffer.alloc(4096, 7);

let dir;
let app;
let base;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'threedoom-site-'));
  await mkdir(join(dir, 'cfg'));
  await writeFile(join(dir, 'index.html'), INDEX);
  await writeFile(join(dir, 'cfg', 'lobby.js'), 'export {};\n');
  await writeFile(join(dir, 'freedoom1.wad'), WAD);
  await writeFile(join(dir, 'freedoom1.wad.gz'), gzipSync(WAD));
  await writeFile(join(dir, 'COPYING'), 'GPL\n');
  await writeFile(join(dir, 'notes.exe'), 'not a type the site serves');
  const config = readConfig({ THREEDOOM_FRAME_ANCESTORS: "'self' https://*.example.com" });
  app = createApp({ config, site: await loadSite(dir) });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true });
});

const get = (path, headers = {}) => fetch(`http://${base}${path}`, { headers });

function open(path = '/ws', options = {}) {
  const ws = new WebSocket(`ws://${base}${path}`, options);
  ws.inbox = [];
  ws.on('message', (data, isBinary) => ws.inbox.push(isBinary ? [...data] : JSON.parse(data.toString())));
  return ws;
}

async function until(predicate, what, ms = 2000) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const closed = (ws) => new Promise((resolve) => ws.on('close', (code) => resolve(code)));

test('health answers the room\'s state', async () => {
  const res = await get('/health');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok', state: 'lobby', players: 0, seats: 4 });
});

test('the page carries a CSP that allows its import map, its socket and the configured frames, and nothing else', async () => {
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), INDEX);
  const csp = res.headers.get('content-security-policy');
  const hash = (await import('node:crypto')).createHash('sha256').update(IMPORT_MAP).digest('base64');
  assert.match(csp, new RegExp(`script-src 'self' 'sha256-${hash.replace(/[+/]/g, '\\$&')}'`));
  assert.match(csp, new RegExp(`connect-src 'self' ws://${base} wss://${base}`));
  assert.match(csp, /frame-ancestors 'self' https:\/\/\*\.example\.com/);
  assert.match(csp, /default-src 'self'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('set-cookie'), null);
});

test('a file the build gzipped goes gzipped to a browser that takes gzip, and plain to one that does not', async () => {
  const zipped = await get('/freedoom1.wad', { 'Accept-Encoding': 'gzip, deflate, br' });
  assert.equal(zipped.headers.get('content-encoding'), 'gzip');
  assert.deepEqual(Buffer.from(await zipped.arrayBuffer()), WAD, 'fetch inflates it to the same bytes');
  const raw = await new Promise((resolve) => {
    import('node:http').then(({ get: httpGet }) => httpGet(`http://${base}/freedoom1.wad`, { headers: { 'Accept-Encoding': 'gzip' } }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => resolve(Buffer.concat(chunks)));
    }));
  });
  assert.deepEqual(gunzipSync(raw), WAD);
  const plain = await get('/freedoom1.wad', { 'Accept-Encoding': 'identity' });
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(Number(plain.headers.get('content-length')), WAD.length);
  assert.equal(acceptsGzip('gzip;q=0'), false);
  assert.equal(acceptsGzip('br, *;q=0.5'), true);
});

test('only files in the site are served, by GET or HEAD, and a matching ETag answers 304', async () => {
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/freedoom1.wad.gz', '/notes.exe', '/cfg', '/nope']) {
    assert.equal((await get(path)).status, 404, path);
  }
  assert.equal((await fetch(`http://${base}/`, { method: 'POST', body: 'x' })).status, 405);
  const head = await fetch(`http://${base}/COPYING`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  const again = await get('/COPYING', { 'If-None-Match': head.headers.get('etag') });
  assert.equal(again.status, 304);
});

test('two players meet in the lobby, start, pass tics, and one who drops takes their seat back with its token', async () => {
  const a = open();
  await until(() => a.inbox.length === 1, 'the first lobby message');
  const b = open();
  await until(() => b.inbox.length === 1 && a.inbox.length === 2, 'both in the lobby');
  assert.deepEqual(b.inbox[0], { t: 'lobby', v: 2, seats: 4, players: 2, you: 1, settings: { skill: 3, map: 'E1M1' } });
  assert.equal((await (await get('/health')).json()).players, 2);
  a.send(JSON.stringify({ t: 'start' }));
  await until(() => b.inbox.some((m) => m.t === 'start'), 'the start');
  const start = b.inbox.find((m) => m.t === 'start');
  assert.deepEqual({ ...start, game: undefined, token: undefined },
    { t: 'start', v: 2, game: undefined, player: 1, players: 2, skill: 3, episode: 1, map: 1, token: undefined });
  b.send(Buffer.from([1, 0, 0, 0, 0, 1, 25, 0, 0, 0, 0, 0, 0, 2]));
  await until(() => a.inbox.some(Array.isArray), 'the tics');
  assert.deepEqual(a.inbox.find(Array.isArray), [1, 1, 0, 0, 0, 0, 1, 25, 0, 0, 0, 0, 0, 0, 2]);

  const back = open();
  await until(() => back.inbox.length === 1, 'the game in progress');
  assert.deepEqual(back.inbox[0], { t: 'busy', v: 2, game: start.game, seats: 4, players: 2, absent: [] });
  b.terminate();
  await until(() => back.inbox.at(-1).absent?.length === 1, 'player 2 dropping');
  a.send(Buffer.from([1, 0, 0, 0, 0, 2, 9, 0, 0, 0, 0, 0, 0, 0, 9, 0, 0, 0, 0, 0, 0, 0]));
  await until(() => a.inbox.some((m) => Array.isArray(m) && m[0] === 2), 'still commands for player 2');
  assert.deepEqual(a.inbox.find((m) => Array.isArray(m) && m[0] === 2), [2, 1, 1, 0, 0, 0, 1, 0]);

  back.send(JSON.stringify({ t: 'rejoin', player: 1, token: start.token }));
  await until(() => back.inbox.filter(Array.isArray).length === 3, 'the game so far');
  const rejoined = back.inbox.find((m) => m.t === 'rejoined');
  assert.deepEqual(rejoined.history, [2, 2]);
  assert.deepEqual(back.inbox.filter(Array.isArray), [
    [4, 0, 0, 0, 0, 0, 2, 0, 9, 0, 0, 0, 0, 0, 0, 0, 9, 0, 0, 0, 0, 0, 0, 0],
    [4, 1, 0, 0, 0, 0, 1, 0, 25, 0, 0, 0, 0, 0, 0, 2],
    [2, 1, 1, 0, 0, 0, 1, 0],
  ]);
  back.send(JSON.stringify({ t: 'ready' }));
  await until(() => back.inbox.some((m) => m.t === 'go'), 'the seat handed back');
  assert.deepEqual(back.inbox.find((m) => m.t === 'go'), { t: 'go', tic: 2 });
  back.send(Buffer.from([1, 2, 0, 0, 0, 1, 7, 0, 0, 0, 0, 0, 0, 0]));
  await until(() => a.inbox.some((m) => Array.isArray(m) && m[0] === 1 && m[2] === 2), 'player 2 playing again');

  a.send(JSON.stringify({ t: 'quit' }));
  await until(() => back.inbox.some((m) => Array.isArray(m) && m[0] === 3), 'player 1 quitting');
  assert.deepEqual(back.inbox.find((m) => Array.isArray(m) && m[0] === 3), [3, 0, 2, 0, 0, 0]);
  const backClosed = closed(back);
  back.send(JSON.stringify({ t: 'quit' }));
  assert.equal(await backClosed, 1000);
  assert.equal((await (await get('/health')).json()).state, 'lobby', 'both quit: the room is a lobby again');
});

test('a socket on another path, or from a page on another host, is refused', async () => {
  const wrongPath = open('/net');
  const err = await new Promise((resolve) => wrongPath.on('unexpected-response', (_req, res) => resolve(res.statusCode)));
  assert.equal(err, 404);
  const foreign = open('/ws', { origin: 'https://elsewhere.example' });
  const status = await new Promise((resolve) => foreign.on('unexpected-response', (_req, res) => resolve(res.statusCode)));
  assert.equal(status, 403);
});

test('a message past 1 KB closes the socket', async () => {
  await until(async () => (await (await get('/health')).json()).players === 0, 'an empty room');
  const ws = open();
  await until(() => ws.inbox.length === 1, 'the lobby');
  const code = closed(ws);
  ws.send(Buffer.alloc(1025));
  assert.equal(await code, 1009);
});

test('settings from the environment are checked', () => {
  assert.deepEqual(readConfig({}), { seats: 4, settings: { skill: 3, map: 'E1M1' }, rejoinHours: 2, frameAncestors: "'self'" });
  assert.equal(readConfig({ THREEDOOM_REJOIN_HOURS: '8' }).rejoinHours, 8);
  assert.equal(readConfig({ THREEDOOM_SEATS: '1', THREEDOOM_MAP: 'E4M9', THREEDOOM_SKILL: '5' }).seats, 1);
  for (const env of [{ THREEDOOM_SEATS: '5' }, { THREEDOOM_SEATS: '0' }, { THREEDOOM_MAP: 'e1m1' }, { THREEDOOM_SKILL: '3.0' }, { THREEDOOM_REJOIN_HOURS: '0' },
    { THREEDOOM_REJOIN_HOURS: '9' }, { THREEDOOM_REJOIN_HOURS: '1.5' }]) {
    assert.throws(() => readConfig(env), JSON.stringify(env));
  }
  for (const bad of ['*', 'http://a.example', "'none'", 'https://a.example/path', "https://a.example; script-src 'unsafe-inline'"]) {
    assert.throws(() => parseFrameAncestors(bad), bad);
  }
  assert.equal(parseFrameAncestors('https://core.example.com https://*.example.net:8443'), 'https://core.example.com https://*.example.net:8443');
});
