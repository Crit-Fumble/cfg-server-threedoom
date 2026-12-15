// d_net.js and i_net.js as the image serves them, replaying a game the way a browser that rejoins it does: the game
// so far from the relay, run without building a command, then ready, then the seat handed back at the relay's tic.
// Its own file, so its modules start fresh. test/boot.sh runs it in the image.
//
//   node --test test/d_net.rejoin.image.mjs     (THREEDOOM_SRC names the modules' directory)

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
  send(data) { this.sent.push(data); },
  close() {},
};
const deliver = (data) => socket.onmessage({ data });

/** A HISTORY (type 4) or TICS (type 1) frame: forwardmove is the tic's number, consistancy is `consistancy`. */
function cmds(type, player, starttic, count, consistancy) {
  const header = type === 4 ? 8 : 7;
  const view = new DataView(new ArrayBuffer(header + count * 8));
  view.setUint8(0, type);
  view.setUint8(1, player);
  view.setUint32(2, starttic, true);
  if (type === 4) view.setUint16(6, count, true);
  else view.setUint8(6, count);
  for (let i = 0; i < count; i++) {
    view.setInt8(header + i * 8, (starttic + i) % 100);
    view.setInt16(header + i * 8 + 4, consistancy, true);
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

test('a rejoining machine replays the game so far, says when it has caught up, and plays from the relay\'s tic', () => {
  const players = [{ cmd: {}, mo: null }, { cmd: {}, mo: null }];
  inet.I_NetAttach(socket, {
    t: 'rejoined', v: 2, game: 'g', player: 1, players: 2, skill: 3, episode: 1, map: 1, token: 't', history: [20, 20],
  });
  net.D_CheckNetGame();
  assert.equal(net.D_NetCatchingUp(), true);
  assert.equal(ds.consoleplayer, 1);

  // Every player stands nowhere, so every machine's record of every player's consistancy is the random index's alone.
  const c = (_get_prndindex() << 8) << 16 >> 16;
  deliver(cmds(4, 0, 0, 20, c));
  deliver(cmds(4, 1, 0, 15, c));
  deliver(neutral(1, 15, 5));
  let builds = 0;
  const build = ({ cmd }) => {
    builds++;
    Object.assign(cmd, { forwardmove: 7, sidemove: 0, angleturn: 0, chatchar: 0, buttons: 0 });
  };
  assert.equal(net.D_NetUpdate(5, build), 20, 'the whole game so far can run');
  assert.equal(socket.sent.length, 0, 'not ready yet, and no commands of its own');
  assert.equal(net.D_NetMayRunTic(), true);
  const seen = [];
  for (let tic = 0; tic < 20; tic++) {
    net.D_NetStageTiccmds(players, ds.playeringame);
    seen.push(players[1].cmd.forwardmove);
    ds.set_gametic(tic + 1);
  }
  assert.deepEqual(seen, [...Array.from({ length: 15 }, (_, t) => t), 0, 0, 0, 0, 0], 'its own seat as the relay kept it');
  assert.equal(net.D_NetStatus().outOfStep, null, 'every replayed command matches this machine\'s own record');
  assert.deepEqual(net.D_NetStatus().catchingUp, { tic: 20, of: 20 });

  assert.equal(net.D_NetUpdate(5, build), 0);
  assert.deepEqual(socket.sent, ['{"t":"ready"}'], 'caught up: ready, once');
  deliver(cmds(1, 0, 20, 2, c));
  deliver(neutral(1, 20, 2));
  net.D_NetUpdate(5, build);
  assert.deepEqual(socket.sent, ['{"t":"ready"}']);

  deliver(JSON.stringify({ t: 'go', tic: 22 }));
  const before = builds;
  assert.equal(net.D_NetUpdate(5, build), 2);
  assert.equal(net.D_NetCatchingUp(), false);
  assert.equal(builds - before, 3, 'up to the lead: tics 22 to 24');
  const frame = new DataView(socket.sent.at(-1));
  assert.deepEqual([frame.getUint8(0), frame.getUint32(1, true), frame.getUint8(5), frame.getInt8(6)], [1, 22, 3, 7]);
  assert.equal(net.D_NetStatus().caughtUp.tic, 22);

  deliver(cmds(1, 1, 25, 1, c));
  net.D_NetUpdate(0, build);
  assert.match(net.D_NetStatus().broken, /player 2/, 'once handed back, nobody else sends this seat\'s commands');
});
