// The room's rules, with fake connections and a fake clock.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKUPTICS, MAX_FRAME_BYTES, parseClientTics, parseControl, relayTics } from '../server/protocol.js';
import { CLOSE, MAX_BUFFERED_BYTES, RATES, Room } from '../server/relay.js';

class FakeConn {
  constructor(name) {
    this.name = name;
    this.sent = [];
    this.closed = null;
    this.bufferedAmount = 0;
  }
  send(data) { this.sent.push(data); }
  close(code, reason) { this.closed = { code, reason }; }
  json() { return this.sent.filter((d) => typeof d === 'string').map((d) => JSON.parse(d)); }
  last() { return this.json().at(-1); }
  frames() { return this.sent.filter((d) => typeof d !== 'string'); }
}

function room({ seats = 4, clock = { t: 0 } } = {}) {
  return new Room({ seats, settings: { skill: 3, map: 'E1M1' }, now: () => clock.t });
}

const text = (obj) => Buffer.from(JSON.stringify(obj));

/** A client TICS frame: `cmds` is an array of 8-byte arrays, or a count of zeroed commands. */
function tics(starttic, cmds = 1) {
  const list = typeof cmds === 'number' ? Array.from({ length: cmds }, () => [0, 0, 0, 0, 0, 0, 0, 0]) : cmds;
  const buf = Buffer.alloc(6 + list.length * 8);
  buf.writeUInt8(1, 0);
  buf.writeUInt32LE(starttic, 1);
  buf.writeUInt8(list.length, 5);
  list.forEach((c, i) => Buffer.from(c).copy(buf, 6 + i * 8));
  return buf;
}

function lobby(n, opts) {
  const r = room(opts);
  const conns = Array.from({ length: n }, (_, i) => new FakeConn(`c${i}`));
  for (const c of conns) assert.equal(r.join(c), true);
  return { r, conns };
}

function started(n, opts) {
  const { r, conns } = lobby(n, opts);
  r.message(conns[0], text({ t: 'start' }), false);
  return { r, conns };
}

test('joining seats players in order and tells each its place and the settings', () => {
  const { conns } = lobby(3);
  assert.deepEqual(conns.map((c) => c.last().you), [0, 1, 2]);
  assert.deepEqual(conns[2].last(), { t: 'lobby', v: 1, seats: 4, players: 3, you: 2, settings: { skill: 3, map: 'E1M1' } });
});

test('a seat freed in the lobby is the next one taken, and the players behind it move up', () => {
  const { r, conns } = lobby(3);
  r.leave(conns[0]);
  assert.equal(conns[1].last().you, 0);
  assert.equal(conns[2].last().you, 1);
  const late = new FakeConn('late');
  r.join(late);
  assert.equal(late.last().you, 0, 'takes seat 0, so it is numbered first');
  assert.equal(conns[1].last().you, 1);
});

test('a fifth connection is refused, and so is one past the seats the server has', () => {
  const { r } = lobby(4);
  const fifth = new FakeConn('fifth');
  assert.equal(r.join(fifth), false);
  assert.deepEqual(fifth.closed, { code: CLOSE.full, reason: 'server full' });
  const solo = room({ seats: 1 });
  solo.join(new FakeConn('a'));
  const second = new FakeConn('b');
  assert.equal(solo.join(second), false);
  assert.equal(second.closed.code, CLOSE.full);
  assert.throws(() => new Room({ seats: 5, settings: { skill: 3, map: 'E1M1' } }));
});

test('only the leader changes the settings, and only to a valid skill and map', () => {
  const { r, conns } = lobby(2);
  r.message(conns[1], text({ t: 'settings', skill: 5, map: 'E2M3' }), false);
  assert.deepEqual(r.settings, { skill: 3, map: 'E1M1' }, 'ignored from a player who is not the leader');
  assert.equal(conns[1].closed, null);
  r.message(conns[0], text({ t: 'settings', skill: 5, map: 'E2M3' }), false);
  assert.deepEqual(conns[1].last().settings, { skill: 5, map: 'E2M3' });
  for (const bad of [{ t: 'settings', skill: 6, map: 'E1M1' }, { t: 'settings', skill: 3, map: 'MAP01' }]) {
    assert.equal(parseControl(JSON.stringify(bad)), null);
  }
});

test('the start handshake numbers players by seat and sends everyone the same settings', () => {
  const { r, conns } = lobby(3);
  r.message(conns[0], text({ t: 'settings', skill: 4, map: 'E3M2' }), false);
  r.message(conns[2], text({ t: 'start' }), false);
  assert.equal(r.state, 'lobby', 'a player who is not the leader cannot start');
  r.message(conns[0], text({ t: 'start' }), false);
  assert.equal(r.state, 'playing');
  conns.forEach((c, player) => {
    assert.deepEqual(c.last(), { t: 'start', v: 1, player, players: 3, skill: 4, episode: 3, map: 2 });
  });
  const late = new FakeConn('late');
  assert.equal(r.join(late), false, 'nobody joins a game that has started');
  assert.deepEqual(late.closed, { code: CLOSE.inProgress, reason: 'game in progress' });
});

test('a lone player can start: a one-seat server is a solo game', () => {
  const { r, conns } = lobby(1, { seats: 1 });
  r.message(conns[0], text({ t: 'start' }), false);
  assert.deepEqual(conns[0].last(), { t: 'start', v: 1, player: 0, players: 1, skill: 3, episode: 1, map: 1 });
});

test('each tic run reaches every other player once, with the sender named, and never comes back', () => {
  const { r, conns } = started(3);
  const cmd = [10, -5, 0x34, 0x12, 0, 0, 0, 1];
  r.message(conns[1], tics(0, [cmd]), true);
  assert.equal(conns[1].frames().length, 0);
  for (const c of [conns[0], conns[2]]) {
    const [frame] = c.frames();
    assert.deepEqual([...frame], [1, 1, 0, 0, 0, 0, 1, ...cmd.map((b) => b & 0xff)]);
  }
  r.message(conns[1], tics(1, 3), true);
  assert.equal(conns[0].frames().length, 2);
  assert.equal(r.peers.get(conns[1]).count, 4);
});

test('a run must follow the sender\'s last one, and none comes before the game starts', () => {
  const { r, conns } = started(2);
  r.message(conns[0], tics(0, 2), true);
  r.message(conns[0], tics(3, 1), true);
  assert.deepEqual(conns[0].closed, { code: CLOSE.badMessage, reason: 'bad message' });
  const early = lobby(2);
  early.r.message(early.conns[1], tics(0, 1), true);
  assert.equal(early.conns[1].closed.code, CLOSE.badMessage);
});

test('a player cannot run further ahead of the slowest than a game would', () => {
  const { r, conns } = started(3);
  r.message(conns[1], tics(0, 2), true);
  r.message(conns[2], tics(0, 2), true);
  r.message(conns[0], tics(0, BACKUPTICS), true);
  r.message(conns[0], tics(BACKUPTICS, 2), true);
  assert.equal(conns[0].closed, null, `${2 + BACKUPTICS} tics against a slowest of 2 is allowed`);
  r.message(conns[0], tics(2 + BACKUPTICS, 1), true);
  assert.deepEqual(conns[0].closed, { code: CLOSE.badMessage, reason: 'too far ahead' });
});

test('malformed frames are dropped and close the connection that sent them', () => {
  const cases = [
    ['an unknown frame type', Buffer.from([2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]), true],
    ['zero commands', Buffer.from([1, 0, 0, 0, 0, 0]), true],
    ['more commands than a packet holds', tics(0, BACKUPTICS + 1), true],
    ['a length that does not match its count', Buffer.concat([tics(0, 1), Buffer.from([0])]), true],
    ['a short header', Buffer.from([1, 0, 0]), true],
    ['text that is not JSON', Buffer.from('{"t":'), false],
    ['JSON that is not a message', text({ t: 'chat', text: 'hello' }), false],
    ['a start with extra fields', text({ t: 'start', player: 3 }), false],
    ['an array', text(['start']), false],
    ['text past the size cap', text({ t: 'start', pad: 'x'.repeat(300) }), false],
  ];
  for (const [what, data, isBinary] of cases) {
    const { r, conns } = started(2);
    r.message(conns[0], data, isBinary);
    assert.equal(conns[0].closed?.code, CLOSE.badMessage, what);
    assert.equal(conns[1].frames().length, 0, `${what} is not passed on`);
    assert.equal(r.peers.has(conns[0]), false, `${what} removes the sender`);
  }
  assert.equal(parseClientTics(new Uint8Array(MAX_FRAME_BYTES)), null);
});

test('a connection over its message rate is closed; one at the game\'s rate is not', () => {
  const clock = { t: 0 };
  const { r, conns } = started(2, { clock });
  for (let tic = 0; tic < 35 * 4; tic++) {
    clock.t = Math.floor((tic * 1000) / 35);
    r.message(conns[0], tics(tic, 1), true);
    r.message(conns[1], tics(tic, 1), true);
  }
  assert.equal(conns[0].closed, null, 'four seconds at 35 frames a second');
  for (let i = 0; i <= RATES.binary.burst && !conns[0].closed; i++) {
    r.message(conns[0], tics(140 + i, 1), true);
    r.message(conns[1], tics(140 + i, 1), true);
  }
  assert.equal(conns[0].closed?.code, CLOSE.tooMany, 'a burst past the bucket, with the clock stopped');
  const chatty = lobby(2, { clock: { t: 0 } });
  for (let i = 0; i <= RATES.text.burst; i++) chatty.r.message(chatty.conns[1], text({ t: 'start' }), false);
  assert.equal(chatty.conns[1].closed?.code, CLOSE.tooMany);
});

test('a player who leaves is announced with the tic after which every machine drops them', () => {
  const { r, conns } = started(3);
  r.message(conns[1], tics(0, 5), true);
  r.leave(conns[1]);
  for (const c of [conns[0], conns[2]]) assert.deepEqual(c.last(), { t: 'left', player: 1, tic: 5 });
  r.leave(conns[1]);
  assert.equal(conns[0].json().filter((m) => m.t === 'left').length, 1, 'a second close is not a second leave');
  r.message(conns[0], tics(0, 1), true);
  assert.equal(conns[2].frames().at(-1)[1], 0, 'the game goes on for the others');
});

test('when the last player leaves, the room is a lobby again and keeps the last settings', () => {
  const { r, conns } = lobby(2);
  r.message(conns[0], text({ t: 'settings', skill: 2, map: 'E1M4' }), false);
  r.message(conns[0], text({ t: 'start' }), false);
  r.leave(conns[0]);
  assert.equal(r.state, 'playing');
  r.leave(conns[1]);
  assert.equal(r.state, 'lobby');
  const next = new FakeConn('next');
  assert.equal(r.join(next), true);
  assert.deepEqual(next.last().settings, { skill: 2, map: 'E1M4' });
});

test('a player whose connection cannot keep up is closed and announced', () => {
  const { r, conns } = started(2);
  conns[1].bufferedAmount = MAX_BUFFERED_BYTES + 1;
  r.message(conns[0], tics(0, 1), true);
  assert.equal(conns[1].closed?.code, CLOSE.tooSlow);
  assert.deepEqual(conns[0].last(), { t: 'left', player: 1, tic: 0 });
});

test('relayTics puts the player number after the type byte', () => {
  assert.deepEqual([...relayTics(3, tics(7, 1))], [1, 3, 7, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
});
