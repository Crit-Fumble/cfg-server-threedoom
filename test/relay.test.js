// The room's rules, with fake connections and a fake clock.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKUPTICS, MAX_FRAME_BYTES, parseClientTics, parseControl, relayTics } from '../server/protocol.js';
import { CLOSE, GRACE_MS, MAX_BUFFERED_BYTES, MAX_WATCHERS, RATES, Room } from '../server/relay.js';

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
  clear() { this.sent = []; }
}

function room({ seats = 4, clock = { t: 0 }, log, historyMaxTics } = {}) {
  return new Room({ seats, settings: { skill: 3, map: 'E1M1' }, now: () => clock.t, log, historyMaxTics });
}

const text = (obj) => Buffer.from(JSON.stringify(obj));

/** A client TICS frame: `cmds` is an array of 8-byte arrays, or a count of commands with forwardmove = their tic. */
function tics(starttic, cmds = 1) {
  const list = typeof cmds === 'number' ? Array.from({ length: cmds }, (_, i) => [(starttic + i) % 100, 0, 0, 0, 0, 0, 0, 0]) : cmds;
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

/** Every player sends `count` tics, one at a time, from where each is. */
function play(r, conns, count) {
  for (let i = 0; i < count; i++) {
    for (const c of conns) {
      const peer = r.peers.get(c);
      if (peer?.role === 'player' && r.game.seats[peer.player].state === 'live') r.message(c, tics(r.game.seats[peer.player].count, 1), true);
    }
  }
}

/**
 * What a machine holds once it has read these frames: each player's commands by tic, as the 8 bytes the wire carries
 * or 'still', and the tic each player who quit is dropped at.
 */
function decode(frames) {
  const cmds = [[], [], [], []];
  const left = {};
  for (const f of frames) {
    const b = Buffer.from(f);
    const [type, player] = b;
    const start = b.readUInt32LE(2);
    if (type === 1 || type === 4) {
      const n = type === 1 ? b[6] : b.readUInt16LE(6);
      const at = type === 1 ? 7 : 8;
      assert.equal(cmds[player].length, start, `player ${player}'s commands follow on`);
      for (let i = 0; i < n; i++) cmds[player].push([...b.subarray(at + i * 8, at + i * 8 + 8)].join());
    } else if (type === 2) {
      assert.equal(cmds[player].length, start, `player ${player}'s still commands follow on`);
      for (let i = 0; i < b.readUInt16LE(6); i++) cmds[player].push('still');
    } else if (type === 3) {
      left[player] = start;
    }
  }
  return { cmds, left };
}

test('joining seats players in order and tells each its place and the settings', () => {
  const { conns } = lobby(3);
  assert.deepEqual(conns.map((c) => c.last().you), [0, 1, 2]);
  assert.deepEqual(conns[2].last(), { t: 'lobby', v: 2, seats: 4, players: 3, you: 2, settings: { skill: 3, map: 'E1M1' } });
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

test('the start numbers players by seat, sends everyone the same settings, and each its own seat token', () => {
  const { r, conns } = lobby(3);
  r.message(conns[0], text({ t: 'settings', skill: 4, map: 'E3M2' }), false);
  r.message(conns[2], text({ t: 'start' }), false);
  assert.equal(r.state, 'lobby', 'a player who is not the leader cannot start');
  r.message(conns[0], text({ t: 'start' }), false);
  assert.equal(r.state, 'playing');
  const starts = conns.map((c) => c.last());
  starts.forEach((s, player) => {
    assert.deepEqual({ ...s, game: undefined, token: undefined },
      { t: 'start', v: 2, game: undefined, player, players: 3, skill: 4, episode: 3, map: 2, token: undefined });
    assert.match(s.token, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(s.game, starts[0].game);
  });
  assert.equal(new Set(starts.map((s) => s.token)).size, 3, 'every token is its own');
});

test('a lone player can start: a one-seat server is a solo game, with no seat to come back to', () => {
  const { r, conns } = lobby(1, { seats: 1 });
  r.message(conns[0], text({ t: 'start' }), false);
  assert.equal(conns[0].last().token, null);
  assert.equal(conns[0].last().players, 1);
  const late = new FakeConn('late');
  assert.equal(r.join(late), false, 'nobody watches a solo game');
  assert.deepEqual(late.closed, { code: CLOSE.inProgress, reason: 'game in progress' });
  r.leave(conns[0]);
  assert.equal(r.state, 'lobby', 'a solo game ends when its player goes');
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
  assert.equal(r.game.seats[1].count, 4);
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
    ['a claim from a player already seated', text({ t: 'rejoin', player: 0, token: 'A'.repeat(22) }), false],
  ];
  for (const [what, data, isBinary] of cases) {
    const { r, conns } = started(2);
    r.message(conns[0], data, isBinary);
    assert.equal(conns[0].closed?.code, CLOSE.badMessage, what);
    assert.equal(conns[1].frames().filter((f) => f[0] === 1).length, 0, `${what} is not passed on`);
    assert.equal(r.peers.has(conns[0]), false, `${what} removes the sender`);
    assert.equal(r.game.seats[0].state, 'left', `${what} gives up the sender's seat`);
  }
  assert.equal(parseClientTics(new Uint8Array(MAX_FRAME_BYTES)), null);
  for (const bad of [
    { t: 'rejoin', player: 4, token: 'A'.repeat(22) },
    { t: 'rejoin', player: 0, token: 'A'.repeat(21) },
    { t: 'rejoin', player: 0, token: `${'A'.repeat(21)}=` },
    { t: 'rejoin', player: '0', token: 'A'.repeat(22) },
    { t: 'rejoin', player: 0, token: 'A'.repeat(22), extra: 1 },
    { t: 'ready', tic: 3 },
  ]) assert.equal(parseControl(JSON.stringify(bad)), null, JSON.stringify(bad));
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

test('a player who quits is announced with the tic after which every machine drops them, and cannot come back', () => {
  const { r, conns } = started(3);
  const token = conns[1].last().token;
  r.message(conns[1], tics(0, 5), true);
  r.message(conns[1], text({ t: 'quit' }), false);
  assert.deepEqual(conns[1].closed, { code: 1000, reason: 'quit' });
  for (const c of [conns[0], conns[2]]) assert.deepEqual([...c.frames().at(-1)], [3, 1, 5, 0, 0, 0]);
  r.leave(conns[1]);
  assert.equal(conns[0].frames().filter((f) => f[0] === 3).length, 1, 'the close that follows is not a second leave');
  r.message(conns[0], tics(0, 1), true);
  assert.equal(conns[2].frames().at(-1)[1], 0, 'the game goes on for the others');
  assert.equal(conns[2].frames().filter((f) => f[0] === 2).length, 0, 'and nobody plays for the one who quit');
  const back = new FakeConn('back');
  r.join(back);
  assert.deepEqual(back.last().absent, []);
  r.message(back, text({ t: 'rejoin', player: 1, token }), false);
  assert.equal(back.closed?.code, CLOSE.notYourSeat);
});

test('a player who drops keeps their seat: everyone else gets still commands for it, and nobody waits on it', () => {
  const { r, conns } = started(3);
  play(r, conns, 4);
  r.message(conns[0], tics(4, 3), true);
  r.leave(conns[1]);
  assert.equal(r.game.seats[1].state, 'absent');
  for (const c of [conns[0], conns[2]]) assert.deepEqual([...c.frames().at(-1)], [2, 1, 4, 0, 0, 0, 3, 0], 'up to the furthest sent');
  r.message(conns[2], tics(4, 5), true);
  for (const c of [conns[0], conns[2]]) assert.deepEqual([...c.frames().at(-1)], [2, 1, 7, 0, 0, 0, 2, 0]);
  for (let tic = 9; tic < 9 + 3 * BACKUPTICS; tic++) {
    if (tic >= 7) r.message(conns[0], tics(tic === 9 ? 7 : tic, tic === 9 ? 3 : 1), true);
    r.message(conns[2], tics(tic, 1), true);
  }
  assert.equal(conns[0].closed, null, 'the seat holds nobody back');
  assert.equal(r.game.seats[1].count, r.game.seats[2].count);
});

test('a browser that held a seat takes it back with its token, replays the game so far and goes live at the next tic', () => {
  const lines = [];
  const { r, conns } = started(3, { log: (l) => lines.push(l) });
  const tokens = conns.map((c) => c.last().token);
  play(r, conns, 10);
  r.message(conns[0], text({ t: 'quit' }), false);
  play(r, conns, 3);
  r.leave(conns[2]);
  play(r, conns, 6);
  const watching = new FakeConn('watching');
  assert.equal(r.join(watching), true);
  assert.deepEqual(watching.last(), { t: 'busy', v: 2, game: r.game.id, seats: 4, players: 3, absent: [2] });

  const back = new FakeConn('back');
  r.join(back);
  r.message(back, text({ t: 'rejoin', player: 2, token: tokens[2] }), false);
  assert.equal(back.closed, null);
  const rejoined = back.json().find((m) => m.t === 'rejoined');
  assert.deepEqual({ ...rejoined, token: undefined }, {
    t: 'rejoined', v: 2, game: r.game.id, player: 2, players: 3, skill: 3, episode: 1, map: 1, token: undefined, history: [10, 19, 19],
  });
  assert.notEqual(rejoined.token, tokens[2], 'a new token');
  assert.deepEqual(watching.last().absent, [], 'the seat is taken');

  const history = decode(back.frames());
  const seen = decode(conns[1].frames());
  assert.deepEqual(history.left, { 0: 10 }, 'player 1 quit after tic 9');
  assert.deepEqual(history.cmds[2], [...Array.from({ length: 13 }, (_, t) => `${t},0,0,0,0,0,0,0`), ...Array(6).fill('still')]);
  assert.deepEqual(history.cmds[0], seen.cmds[0], 'player 1\'s commands, as player 2 got them');
  assert.equal(history.cmds[1].length, 19);
  assert.deepEqual(history.cmds[2], seen.cmds[2]);

  back.clear();
  play(r, conns, 2);
  const still = back.frames().filter((f) => f[0] === 2 && f[1] === 2).map((f) => [f.readUInt32LE(2), f.readUInt16LE(6)]);
  assert.deepEqual(still, [[19, 1], [20, 1]], 'still commands for its seat until it is ready');
  r.message(back, text({ t: 'ready' }), false);
  r.message(back, text({ t: 'ready' }), false);
  assert.deepEqual(back.json().filter((m) => m.t === 'go'), [{ t: 'go', tic: 21 }], 'handed back once, at the next tic');
  r.message(back, tics(21, 2), true);
  assert.equal(back.closed, null);
  assert.deepEqual([...conns[1].frames().at(-1)].slice(0, 7), [1, 2, 21, 0, 0, 0, 2]);
  play(r, conns, 2);
  assert.equal(conns[1].frames().filter((f) => f[0] === 2 && f[1] === 2 && f.readUInt32LE(2) >= 21).length, 0,
    'no more still commands once it plays');
  assert.equal(lines.some((l) => tokens.some((t) => l.includes(t)) || l.includes(rejoined.token)), false, 'no token logged');
});

test('a wrong token, a token already used, a second claimant and a claim to a live seat are all refused', () => {
  const { r, conns } = started(2);
  const token = conns[1].last().token;
  play(r, conns, 3);
  r.leave(conns[1]);
  const claim = (player, t) => {
    const c = new FakeConn('claim');
    r.join(c);
    r.message(c, text({ t: 'rejoin', player, token: t }), false);
    return c;
  };
  const wrong = claim(1, 'B'.repeat(22));
  assert.deepEqual(wrong.closed, { code: CLOSE.notYourSeat, reason: 'not your seat' });
  assert.equal(r.peers.has(wrong), false);
  assert.equal(claim(0, conns[0].last().token).closed?.code, CLOSE.notYourSeat, 'player 1 is still connected');
  assert.equal(claim(1, conns[0].last().token).closed?.code, CLOSE.notYourSeat, 'another seat\'s token');
  const first = claim(1, token);
  assert.equal(first.closed, null);
  assert.equal(claim(1, token).closed?.code, CLOSE.notYourSeat, 'the seat is being taken back');
  r.leave(first);
  assert.equal(r.game.seats[1].state, 'absent', 'the claimant dropped too: the seat waits again');
  assert.equal(claim(1, token).closed?.code, CLOSE.notYourSeat, 'the old token was used up');
  const newToken = first.json().find((m) => m.t === 'rejoined').token;
  const last = claim(1, newToken);
  assert.equal(last.closed, null);
  r.message(last, tics(r.game.seats[1].count, 1), true);
  assert.equal(last.closed?.code, CLOSE.badMessage, 'no commands of its own before the seat is handed back');
  assert.equal(r.game.seats[1].state, 'left');
});

test('watchers are capped, and are closed when the game ends', () => {
  const { r, conns } = started(2);
  const watchers = Array.from({ length: MAX_WATCHERS }, (_, i) => new FakeConn(`w${i}`));
  for (const w of watchers) assert.equal(r.join(w), true);
  const extra = new FakeConn('extra');
  assert.equal(r.join(extra), false);
  assert.equal(extra.closed.code, CLOSE.inProgress);
  r.message(watchers[0], tics(0, 1), true);
  assert.equal(watchers[0].closed.code, CLOSE.badMessage, 'a watcher sends no game frames');
  r.message(watchers[1], text({ t: 'start' }), false);
  assert.equal(watchers[1].closed.code, CLOSE.badMessage, 'nor anything but a claim');
  for (const c of conns) r.message(c, text({ t: 'quit' }), false);
  assert.equal(r.state, 'lobby');
  assert.deepEqual(watchers[2].closed, { code: CLOSE.inProgress, reason: 'game over' });
  assert.equal(r.peers.size, 0);
});

test('when nobody is connected, the game waits for a player to come back, then the room goes back to the lobby', () => {
  const clock = { t: 0 };
  const { r, conns } = started(2, { clock });
  const tokens = conns.map((c) => c.last().token);
  play(r, conns, 5);
  r.leave(conns[0]);
  r.leave(conns[1]);
  assert.equal(r.state, 'playing');
  clock.t = GRACE_MS - 1;
  r.sweep();
  assert.equal(r.state, 'playing', 'still within the grace period');
  const back = new FakeConn('back');
  r.join(back);
  r.message(back, text({ t: 'rejoin', player: 0, token: tokens[0] }), false);
  r.message(back, text({ t: 'ready' }), false);
  clock.t = 3 * GRACE_MS;
  r.sweep();
  assert.equal(r.state, 'playing', 'someone came back');
  r.leave(back);
  clock.t = 4 * GRACE_MS - 1;
  r.sweep();
  assert.equal(r.state, 'playing');
  clock.t = 4 * GRACE_MS;
  r.sweep();
  assert.equal(r.state, 'lobby');
  assert.equal(r.game, null);
});

test('past the history\'s cap, a dropped seat is given up and a player who drops has left', () => {
  const { r, conns } = started(3, { historyMaxTics: 20 });
  const token = conns[2].last().token;
  play(r, conns, 5);
  r.leave(conns[2]);
  const watcher = new FakeConn('watcher');
  r.join(watcher);
  play(r, conns, 16);
  assert.equal(r.game.rejoin, false);
  assert.equal(r.game.seats[2].state, 'left');
  assert.deepEqual([...conns[0].frames().filter((f) => f[0] === 3).at(-1)], [3, 2, 21, 0, 0, 0], 'dropped at the tic it was played to');
  assert.equal(watcher.closed?.code, CLOSE.inProgress);
  const late = new FakeConn('late');
  assert.equal(r.join(late), false);
  r.leave(conns[1]);
  assert.equal(r.game.seats[1].state, 'left');
  assert.equal(r.game.seats.every((s) => s.history === null), true, 'the history is let go');
  assert.equal(token.length, 22);
});

test('when the last player quits, the room is a lobby again and keeps the last settings', () => {
  const { r, conns } = lobby(2);
  r.message(conns[0], text({ t: 'settings', skill: 2, map: 'E1M4' }), false);
  r.message(conns[0], text({ t: 'start' }), false);
  r.message(conns[0], text({ t: 'quit' }), false);
  assert.equal(r.state, 'playing');
  r.message(conns[1], text({ t: 'quit' }), false);
  assert.equal(r.state, 'lobby');
  const next = new FakeConn('next');
  assert.equal(r.join(next), true);
  assert.deepEqual(next.last().settings, { skill: 2, map: 'E1M4' });
});

test('a player whose connection cannot keep up is closed, and their seat waits for them', () => {
  const { r, conns } = started(2);
  conns[1].bufferedAmount = MAX_BUFFERED_BYTES + 1;
  r.message(conns[0], tics(0, 1), true);
  assert.equal(conns[1].closed?.code, CLOSE.tooSlow);
  assert.equal(r.game.seats[1].state, 'absent');
  assert.deepEqual([...conns[0].frames().at(-1)], [2, 1, 0, 0, 0, 0, 1, 0]);
});

test('relayTics puts the player number after the type byte', () => {
  assert.deepEqual([...relayTics(3, tics(7, 1))], [1, 3, 7, 0, 0, 0, 1, 7, 0, 0, 0, 0, 0, 0, 0]);
});
