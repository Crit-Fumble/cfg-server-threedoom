// Checks a running server from inside its network namespace (test/boot.sh runs it with the image's own node):
// what the page loads comes from the server with the bytes the Dockerfile's pins give, nothing else is served, and
// two players can meet, start and pass a tic through the relay, and one who drops can take their seat back.
//
//   node probe.mjs http://127.0.0.1:8080

import { createHash } from 'node:crypto';

const base = process.argv[2] ?? 'http://127.0.0.1:8080';
/** three.js 0.184.0's build/three.module.js, and Freedoom 0.13.0's freedoom1.wad. */
const SHA256 = {
  '/vendor/three/three.module.js': '61134198639a10885daf893fb29669ca26386e2a4cde76e8399f51e329f741f2',
  '/freedoom1.wad': '7323bcc168c5a45ff10749b339960e98314740a734c30d4b9f3337001f9e703d',
};

function check(ok, what) {
  if (!ok) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
  console.log(`   ok - ${what}`);
}

const health = await (await fetch(`${base}/health`)).json();
check(health.status === 'ok' && health.state === 'lobby' && health.players === 0, `health: ${JSON.stringify(health)}`);

const index = await fetch(`${base}/`);
const html = await index.text();
check(index.status === 200 && html.includes('"three": "./vendor/three/three.module.js"'), 'the page loads three.js from this server');
check(!/https?:\/\/[^"' ]*(jsdelivr|unpkg|googleapis|gstatic)/.test(html), 'the page names no CDN');
const csp = index.headers.get('content-security-policy') ?? '';
check(/default-src 'self'/.test(csp) && /frame-ancestors 'self'/.test(csp), 'the page has its CSP');

for (const [path, want] of Object.entries(SHA256)) {
  const res = await fetch(`${base}${path}`, { headers: { 'Accept-Encoding': 'gzip' } });
  const got = createHash('sha256').update(Buffer.from(await res.arrayBuffer())).digest('hex');
  check(res.status === 200 && got === want, `${path} is served with sha256 ${got.slice(0, 12)}…`);
}
const wad = await fetch(`${base}/freedoom1.wad`, { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } });
check(wad.headers.get('content-encoding') === 'gzip', `the WAD goes gzipped (${wad.headers.get('content-length')} bytes)`);

for (const path of ['/credits.html', '/COPYING', '/freedoom/COPYING.txt', '/freedoom/CREDITS.txt', '/vendor/three/LICENSE']) {
  check((await fetch(`${base}${path}`)).status === 200, `${path} is served`);
}
for (const path of ['/doom1.wad', '/M_CONT.png', '/tests/argv_query_test.js', '/server/main.js', '/package.json']) {
  check((await fetch(`${base}${path}`)).status === 404, `${path} is not`);
}

function player() {
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`);
  ws.binaryType = 'arraybuffer';
  ws.inbox = [];
  ws.onmessage = (e) => ws.inbox.push(typeof e.data === 'string' ? JSON.parse(e.data) : [...new Uint8Array(e.data)]);
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error('the socket did not open'));
  });
}

async function until(fn, what) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  check(false, `timed out waiting for ${what}`);
}

const a = await player();
const b = await player();
await until(() => b.inbox.some((m) => m.t === 'lobby' && m.players === 2), 'two players in the lobby');
a.send(JSON.stringify({ t: 'start' }));
await until(() => b.inbox.some((m) => m.t === 'start'), 'the start');
check(b.inbox.find((m) => m.t === 'start').player === 1, 'the second player is player 2');
b.send(new Uint8Array([1, 0, 0, 0, 0, 1, 25, 0, 0, 0, 0, 0, 0, 0]));
await until(() => a.inbox.some(Array.isArray), 'the tic');
check(a.inbox.find(Array.isArray)[1] === 1, 'player 2\'s tic reaches player 1, named');
const token = b.inbox.find((m) => m.t === 'start').token;
b.close();
const c = await player();
await until(() => c.inbox.some((m) => m.t === 'busy' && m.absent.includes(1)), 'player 2\'s seat waiting');
a.send(new Uint8Array([1, 0, 0, 0, 0, 2, 9, 0, 0, 0, 0, 0, 0, 0, 9, 0, 0, 0, 0, 0, 0, 0]));
await until(() => a.inbox.some((m) => Array.isArray(m) && m[0] === 2), 'still commands');
check(JSON.stringify(a.inbox.find((m) => Array.isArray(m) && m[0] === 2)) === '[2,1,1,0,0,0,1,0]',
  'player 2 dropped after tic 1, and stands still on player 1\'s machine');
c.send(JSON.stringify({ t: 'rejoin', player: 1, token }));
await until(() => c.inbox.some((m) => m.t === 'rejoined'), 'the rejoin');
check(c.inbox.filter(Array.isArray).length === 3, 'player 2\'s new page gets the game so far');
c.send(JSON.stringify({ t: 'ready' }));
await until(() => c.inbox.some((m) => m.t === 'go'), 'the seat handed back');
check(c.inbox.find((m) => m.t === 'go').tic === 2, 'player 2 takes their seat back from tic 2');
c.send(JSON.stringify({ t: 'quit' }));
await until(() => a.inbox.some((m) => Array.isArray(m) && m[0] === 3), 'the quit');
check(JSON.stringify(a.inbox.find((m) => Array.isArray(m) && m[0] === 3)) === '[3,1,2,0,0,0]', 'player 1 is told player 2 quit after tic 1');
a.send(JSON.stringify({ t: 'quit' }));
