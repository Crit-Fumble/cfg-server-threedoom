// d_net.js and i_net.js as the image serves them, in node with a fake socket: the lead, the wire's field widths, the
// tics every player's commands are in for, a player dropping and coming back, a player quitting at a tic, and a packet
// out of order. test/boot.sh runs it in the image, where the page's modules are; d_net.rejoin.image.mjs, beside it,
// replays a game the way a rejoining browser does.
//
//   node --test test/d_net.image.mjs            (THREEDOOM_SRC names the modules' directory)

import assert from 'node:assert/strict';
import { test } from 'node:test';

const SRC = process.env.THREEDOOM_SRC ?? '/opt/threedoom/public/src';
const ds = await import(`${SRC}/doomstat.js`);
const net = await import(`${SRC}/d_net.js`);
const inet = await import(`${SRC}/i_net.js`);
const { _get_prndindex } = await import(`${SRC}/m_random.js`);

const socket = {
  readyState: 1,
  sent: [],
  closed: null,
  send(data) { this.sent.push(data); },
  close(code) { this.closed = code; },
};
const frames = () => socket.sent.filter((d) => typeof d !== 'string').map((b) => new DataView(b));

/** A relay TICS frame for `player`: forwardmove is the tic's number, and consistancy is `consistancy`. */
function relayed(player, starttic, count, consistancy = 0) {
  const view = new DataView(new ArrayBuffer(7 + count * 8));
  view.setUint8(0, 1);
  view.setUint8(1, player);
  view.setUint32(2, starttic, true);
  view.setUint8(6, count);
  for (let i = 0; i < count; i++) {
    view.setInt8(7 + i * 8, (starttic + i) % 100);
    view.setInt16(7 + i * 8 + 4, consistancy, true);
  }
  return view.buffer;
}

function neutral(player, starttic, count) {
  const view = new DataView(new ArrayBuffer(8));
  view.setUint8(0, 2);
  view.setUint8(1, player);
  view.setUint32(2, starttic, true);
  view.setUint16(6, count, true);
  return view.buffer;
}

function left(player, tic) {
  const view = new DataView(new ArrayBuffer(6));
  view.setUint8(0, 3);
  view.setUint8(1, player);
  view.setUint32(2, tic, true);
  return view.buffer;
}

const deliver = (data) => socket.onmessage({ data });
// Player 2 stands where its consistancy is not zero, so a still command, which carries none, would not match it.
const players = [{ cmd: {}, mo: null }, { cmd: {}, mo: { x: 0x10000, y: 0 } }];
const build = ({ cmd }) => Object.assign(cmd, { forwardmove: 1, sidemove: 0, angleturn: 0, chatchar: 0, buttons: 0 });

/** Runs every tic every player's commands are in for, as d_main.js's loop does, up to `limit` tics. */
function runAll(limit = 1000) {
  for (let ran = 0; ran < limit;) {
    const n = Math.min(net.D_NetUpdate(net.MAX_LEAD, build), limit - ran);
    if (n === 0) return;
    for (let i = 0; i < n; i++, ran++) {
      net.D_NetStageTiccmds(players, ds.playeringame);
      ds.set_gametic(ds.gametic + 1);
    }
  }
}

test('a start that names no seat of its game does not start it', () => {
  const start = { t: 'start', v: 2, game: 'g', players: 2, skill: 3, episode: 1, map: 1, token: 't' };
  for (const bad of [{ player: '__proto__' }, { player: 2 }, { player: -1 }, { player: '0' }, {}, { player: 0, players: 5 }, { player: 0, players: -1 }]) {
    inet.I_NetAttach(socket, { ...start, ...bad });
    assert.throws(() => inet.I_InitNetwork(), /cannot use/, JSON.stringify(bad));
  }
  inet.I_NetAttach(socket, { ...start, player: 1 });
  inet.I_InitNetwork();
  assert.equal(inet.doomcom.consoleplayer, 1);
});

test('a two-player start, the lead, the wire widths and lockstep', () => {
  inet.I_NetAttach(socket, { t: 'start', v: 2, game: 'g', player: 0, players: 2, skill: 3, episode: 1, map: 1, token: 't' });
  net.D_CheckNetGame();
  assert.equal(net.D_NetActive(), true);
  assert.equal(net.D_NetCatchingUp(), false);
  assert.equal(ds.netgame, true);
  assert.deepEqual(ds.playeringame.slice(0, 3), [true, true, false]);
  assert.equal(ds.consoleplayer, 0);

  const wide = ({ cmd }) => Object.assign(cmd, { forwardmove: 200, sidemove: -3, angleturn: 40000, chatchar: 0, buttons: 257 });
  assert.equal(net.D_NetUpdate(10, wide), 0, 'nothing runs before player 2\'s commands come');
  assert.equal(frames().length, 1);
  const [frame] = frames();
  assert.equal(frame.getUint32(1, true), 0, 'starttic');
  assert.equal(frame.getUint8(5), net.MAX_LEAD, 'no more than BACKUPTICS/2-1 built ahead of the game');
  assert.equal(frame.getInt8(6), -56, '200 sent as a signed byte');
  assert.equal(frame.getInt16(8, true), 40000 - 65536, 'angleturn sent as a signed short');

  deliver(relayed(1, 0, 3));
  assert.equal(net.D_NetUpdate(0, wide), 3, 'three tics have both players\' commands');
  assert.deepEqual(net.D_NetStatus().waitingFor, []);

  const active = net.D_NetStageTiccmds(players, ds.playeringame);
  assert.equal(active.length, 2);
  assert.equal(players[0].cmd.forwardmove, -56, 'this machine runs exactly what the others receive');
  assert.equal(players[0].cmd.angleturn, 40000 - 65536);
  assert.equal(players[0].cmd.buttons, 1);
  assert.equal(players[1].cmd.forwardmove, 0, 'player 2\'s command for tic 0');
  ds.set_gametic(3);
  assert.equal(net.D_NetUpdate(0, wide), 0);
  assert.deepEqual(net.D_NetStatus().waitingFor, [1], 'the game waits for player 2');
});

test('a player who drops stands still on every machine, unchecked, and is announced again when back', () => {
  deliver(neutral(1, 3, 20));
  runAll();
  assert.equal(ds.gametic, 23, 'still commands hold nobody up');
  assert.deepEqual([players[1].cmd.forwardmove, players[1].cmd.buttons], [0, 0]);
  assert.equal(players[0].message, 'Player 2 dropped out');
  assert.equal(net.D_NetStatus().outOfStep, null, 'a still command carries no consistancy to check');
  const expected = (((0x10000 >> 8) ^ 0) ^ (_get_prndindex() << 8)) << 16 >> 16;
  deliver(relayed(1, 23, 4, expected));
  runAll();
  assert.equal(players[1].cmd.forwardmove, 26, 'player 2\'s own commands again');
  assert.equal(players[0].message, 'Player 2 is back');
  assert.equal(net.D_NetStatus().outOfStep, null);
});

test('a player who quits is dropped at the tic the relay names, and holds nobody up after it', () => {
  deliver(relayed(1, 27, 2, (256 ^ (_get_prndindex() << 8)) << 16 >> 16));
  deliver(left(1, 29));
  runAll(40);
  assert.equal(ds.playeringame[1], false, 'gone at tic 29');
  assert.equal(players[0].message, 'Player 2 left the game');
  const at = ds.gametic;
  runAll(10);
  assert.ok(ds.gametic > at, 'the game goes on alone');
  assert.equal(net.D_NetStatus().outOfStep, null);
});

test('a packet out of order breaks the game, and says so', () => {
  deliver(relayed(0, 0, 1));
  net.D_NetUpdate(0, build);
  assert.match(net.D_NetStatus().broken, /player 1/);
  assert.equal(inet.I_NetLost(), false);
  socket.onclose();
  assert.equal(net.D_NetStatus().lost, true);
  inet.I_NetClose();
  assert.equal(socket.sent.at(-1), '{"t":"quit"}', 'a player who quits says so before the socket closes');
});
