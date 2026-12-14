// d_net.js and i_net.js as the image serves them, in node with a fake socket: the lead, the wire's field widths,
// the tics every player's commands are in for, a player leaving at a tic, and a packet out of order.
// test/boot.sh runs it in the image, where the page's modules are:
//
//   node --test test/d_net.image.mjs            (THREEDOOM_SRC names the modules' directory)

import assert from 'node:assert/strict';
import { test } from 'node:test';

const SRC = process.env.THREEDOOM_SRC ?? '/opt/threedoom/public/src';
const ds = await import(`${SRC}/doomstat.js`);
const net = await import(`${SRC}/d_net.js`);
const inet = await import(`${SRC}/i_net.js`);

const socket = {
  readyState: 1,
  sent: [],
  closed: null,
  send(buffer) { this.sent.push(new DataView(buffer)); },
  close(code) { this.closed = code; },
};

/** A relay TICS frame for `player`, with forwardmove set to the tic's number. */
function relayed(player, starttic, count) {
  const view = new DataView(new ArrayBuffer(7 + count * 8));
  view.setUint8(0, 1);
  view.setUint8(1, player);
  view.setUint32(2, starttic, true);
  view.setUint8(6, count);
  for (let i = 0; i < count; i++) view.setInt8(7 + i * 8, (starttic + i) % 100);
  return view.buffer;
}

const deliver = (data) => socket.onmessage({ data });
const players = [{ cmd: {} }, { cmd: {} }];

test('a two-player start, the lead, the wire widths and lockstep', () => {
  inet.I_NetAttach(socket, { t: 'start', v: 1, player: 0, players: 2, skill: 3, episode: 1, map: 1 });
  net.D_CheckNetGame();
  assert.equal(net.D_NetActive(), true);
  assert.equal(ds.netgame, true);
  assert.deepEqual(ds.playeringame.slice(0, 3), [true, true, false]);
  assert.equal(ds.consoleplayer, 0);

  const build = ({ cmd }) => Object.assign(cmd, { forwardmove: 200, sidemove: -3, angleturn: 40000, chatchar: 0, buttons: 257 });
  assert.equal(net.D_NetUpdate(10, build), 0, 'nothing runs before player 2\'s commands come');
  assert.equal(socket.sent.length, 1);
  const frame = socket.sent[0];
  assert.equal(frame.getUint32(1, true), 0, 'starttic');
  assert.equal(frame.getUint8(5), net.MAX_LEAD, 'no more than BACKUPTICS/2-1 built ahead of the game');
  assert.equal(frame.getInt8(6), -56, '200 sent as a signed byte');
  assert.equal(frame.getInt16(8, true), 40000 - 65536, 'angleturn sent as a signed short');

  deliver(relayed(1, 0, 3));
  assert.equal(net.D_NetUpdate(0, build), 3, 'three tics have both players\' commands');
  assert.deepEqual(net.D_NetStatus().waitingFor, []);

  const active = net.D_NetStageTiccmds(players, ds.playeringame);
  assert.equal(active.length, 2);
  assert.equal(players[0].cmd.forwardmove, -56, 'this machine runs exactly what the others receive');
  assert.equal(players[0].cmd.angleturn, 40000 - 65536);
  assert.equal(players[0].cmd.buttons, 1);
  assert.equal(players[1].cmd.forwardmove, 0, 'player 2\'s command for tic 0');
  ds.set_gametic(3);
  assert.equal(net.D_NetUpdate(0, build), 0);
  assert.deepEqual(net.D_NetStatus().waitingFor, [1], 'the game waits for player 2');
});

test('a player who leaves is dropped at the tic the relay names, and holds nobody up after it', () => {
  deliver(relayed(1, 3, 2));
  deliver(JSON.stringify({ t: 'left', player: 1, tic: 5 }));
  const build = ({ cmd }) => Object.assign(cmd, { forwardmove: 1, sidemove: 0, angleturn: 0, chatchar: 0, buttons: 0 });
  assert.equal(net.D_NetUpdate(5, build), 5, 'tics 3-7: player 2\'s two, then this machine\'s alone');
  ds.set_gametic(4);
  net.D_NetStageTiccmds(players, ds.playeringame);
  assert.equal(players[1].cmd.forwardmove, 4, 'player 2\'s last command but one');
  assert.equal(ds.playeringame[1], true);
  ds.set_gametic(5);
  net.D_NetStageTiccmds(players, ds.playeringame);
  assert.equal(ds.playeringame[1], false, 'gone at tic 5');
  assert.equal(players[0].message, 'Player 2 left the game');
  assert.equal(net.D_NetStatus().outOfStep, null);
});

test('a packet out of order breaks the game, and says so', () => {
  deliver(relayed(0, 0, 1));
  assert.match(net.D_NetUpdate(0, () => {}) >= 0 && net.D_NetStatus().broken, /player 0/);
  assert.equal(inet.I_NetLost(), false);
  socket.onclose();
  assert.equal(net.D_NetStatus().lost, true);
});
