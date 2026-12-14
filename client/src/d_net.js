// Lockstep for co-op: the part linuxdoom-1.10's d_net.c plays, over the relay i_net.js talks to.
//
// Added by Crit Fumble Gaming, LLC on 2026-12-14 to three-doom, which is free software under the GNU GPL v2: see
// /COPYING. Upstream ports no d_net.c; this file follows its rules in the browser loop d_main.js already has.
//
// Every machine runs the same game from the same commands. Each tic, every player's machine builds its own ticcmd
// and sends it on; a machine runs tic N only once it holds every player's command for tic N, so the game runs at
// the pace of the slowest player's machine and connection. As in d_net.c, a machine builds no more than
// BACKUPTICS/2-1 commands ahead of the tic it runs. The relay's WebSocket delivers every packet once and in order,
// so d_net.c's resends, acknowledgements and retransmit requests have no work here.
//
// Each command carries a consistancy value, as vanilla's does: the sender's view of its own player 12 tics before,
// which every machine compares with its own record. Unlike vanilla, a mismatch does not end the game: the page says
// the machines have fallen out of step.

import * as doomstat from './doomstat.js';
import { MAXPLAYERS } from './doomdef.js';
import { ticcmd_t } from './d_ticcmd.js';
import { G_CollectActivePlayers } from './g_multiplayer.js';
import { I_InitNetwork, I_NetClose, I_NetLost, I_NetSendTics, I_NetTakeIncoming, doomcom } from './i_net.js';
import { _get_prndindex } from './m_random.js';

const BACKUPTICS = doomstat.BACKUPTICS;
/** d_net.c:NetUpdate: maketic may lead gametic by this many commands. */
export const MAX_LEAD = BACKUPTICS / 2 - 1;
/** Commands held per player: more than any player can be ahead of this machine's gametic. */
const RING = 32;

let active = false;
let numplayers = 1;
let consoleplayer = 0;
let maketic = 0;
const received = new Array(MAXPLAYERS).fill(0);
const leaveTic = new Array(MAXPLAYERS).fill(Infinity);
const ring = Array.from({ length: MAXPLAYERS }, () => Array.from({ length: RING }, () => new ticcmd_t()));
const consistancy = Array.from({ length: MAXPLAYERS }, () => new Int16Array(BACKUPTICS));
const scratch = { cmd: new ticcmd_t() };
let outOfStep = null;
let broken = null;
let stalledSince = null;

/** d_net.c:D_CheckNetGame: reads the relay's start from i_net.js and sets up the players. */
export function D_CheckNetGame() {
  I_InitNetwork();
  numplayers = doomcom.numplayers;
  consoleplayer = doomcom.consoleplayer;
  doomstat.set_consoleplayer(consoleplayer);
  doomstat.set_displayplayer(consoleplayer);
  if (numplayers < 2) return;
  active = true;
  doomstat.set_netgame(true);
  for (let i = 0; i < numplayers; i++) doomstat.playeringame[i] = true;
}

/** d_net.c:D_QuitNetGame, the first step of I_Quit: the relay tells the others, after this machine's last tic. */
export function D_QuitNetGame() {
  I_NetClose();
}

/** Whether this is a co-op game with more than one player, where the game loop runs in lockstep. */
export function D_NetActive() {
  return active;
}

/** The wire's field widths, so this machine runs exactly the command the others receive. */
function storeCmd(target, source) {
  target.forwardmove = (source.forwardmove << 24) >> 24;
  target.sidemove = (source.sidemove << 24) >> 24;
  target.angleturn = (source.angleturn << 16) >> 16;
  target.consistancy = (source.consistancy << 16) >> 16;
  target.chatchar = source.chatchar & 0xff;
  target.buttons = source.buttons & 0xff;
}

function takeIncoming() {
  const gametic = doomstat.gametic;
  for (const event of I_NetTakeIncoming()) {
    const p = event.player;
    if (!Number.isInteger(p) || p < 0 || p >= numplayers || p === consoleplayer || leaveTic[p] !== Infinity) {
      broken ??= `a packet named player ${p}`;
      continue;
    }
    if (event.type === 'left') {
      leaveTic[p] = event.tic;
      continue;
    }
    if (event.starttic !== received[p] || received[p] + event.cmds.length - gametic > RING) {
      broken ??= `player ${p + 1}'s commands arrived out of order`;
      continue;
    }
    event.cmds.forEach((cmd, i) => storeCmd(ring[p][(event.starttic + i) % RING], cmd));
    received[p] += event.cmds.length;
  }
}

/** The first tic some player's command has not arrived for. A player who has left holds nothing up. */
function lowtic() {
  let low = Infinity;
  for (let p = 0; p < numplayers; p++) {
    if (leaveTic[p] === Infinity) low = Math.min(low, p === consoleplayer ? maketic : received[p]);
  }
  return low;
}

/**
 * d_net.c:NetUpdate and TryRunTics, for one browser frame: builds and sends this machine's commands for `newtics`
 * tics of elapsed time, as far as the lead allows, then returns how many tics every player's commands are in for.
 */
export function D_NetUpdate(newtics, build) {
  takeIncoming();
  const gametic = doomstat.gametic;
  const sent = [];
  for (let i = 0; i < newtics && maketic - gametic < MAX_LEAD; i++) {
    build(scratch);
    scratch.cmd.consistancy = consistancy[consoleplayer][maketic % BACKUPTICS];
    const cmd = ring[consoleplayer][maketic % RING];
    storeCmd(cmd, scratch.cmd);
    sent.push(cmd);
    maketic++;
  }
  if (sent.length > 0) I_NetSendTics(maketic - sent.length, sent);
  const runnable = Math.max(0, lowtic() - gametic);
  if (runnable === 0) stalledSince ??= performance.now();
  else stalledSince = null;
  return runnable;
}

function consistancyOf(player, prndindex) {
  const mo = player?.mo;
  const position = mo === null || mo === undefined ? 0 : (mo.x >> 8) ^ (mo.y >> 8);
  return ((position ^ (prndindex << 8)) << 16) >> 16;
}

/**
 * g_game.c:G_Ticker's netcmd copy, for the tic about to run: drops any player who left before it, gives every
 * player in the game its command for it, and checks each command's consistancy. Returns the active players as
 * g_multiplayer.js's G_StagePlayerTiccmds does, or null while a level is still being set up.
 */
export function D_NetStageTiccmds(players, playeringame) {
  const tic = doomstat.gametic;
  const buf = tic % BACKUPTICS;
  for (let p = 0; p < numplayers; p++) {
    if (leaveTic[p] > tic || playeringame[p] !== true) continue;
    playeringame[p] = false;
    const local = players[consoleplayer];
    if (local !== null && local !== undefined) local.message = `Player ${p + 1} left the game`;
  }
  const prndindex = _get_prndindex();
  for (let p = 0; p < numplayers; p++) {
    if (playeringame[p] !== true) continue;
    const cmd = ring[p][tic % RING];
    const player = players[p];
    if (player !== null && player !== undefined) storeCmd(player.cmd, cmd);
    if (tic > BACKUPTICS && cmd.consistancy !== consistancy[p][buf] && outOfStep === null) {
      outOfStep = { tic, player: p };
      console.error(`three-doom: player ${p + 1}'s game is out of step with this one at tic ${tic}`);
    }
    consistancy[p][buf] = consistancyOf(player, prndindex);
  }
  return G_CollectActivePlayers(players, playeringame);
}

/** For the page: who the game is waiting for, and anything gone wrong. */
export function D_NetStatus() {
  const gametic = doomstat.gametic;
  const waitingFor = [];
  for (let p = 0; p < numplayers; p++) {
    if (p !== consoleplayer && leaveTic[p] === Infinity && received[p] <= gametic) waitingFor.push(p);
  }
  return {
    active,
    gametic,
    maketic,
    consoleplayer,
    numplayers,
    waitingFor,
    stalledMs: stalledSince === null ? 0 : performance.now() - stalledSince,
    outOfStep,
    broken,
    lost: I_NetLost(),
  };
}
