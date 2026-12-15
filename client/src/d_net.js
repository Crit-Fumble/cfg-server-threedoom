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
//
// A player who drops keeps their seat: the relay sends every machine a still command for it, which carries no
// consistancy, until that player's browser takes the seat back. That browser boots the game afresh, gets every
// player's commands from tic 0 and replays them, silently and without drawing, as fast as it can (a demo of the game
// so far: exact, where a savegame would not be). Once caught up it says so, and the relay names the tic its own
// commands start again from.

import * as doomstat from './doomstat.js';
import { MAXPLAYERS } from './doomdef.js';
import { ticcmd_t } from './d_ticcmd.js';
import { G_CollectActivePlayers } from './g_multiplayer.js';
import {
  I_InitNetwork, I_NetClose, I_NetHistory, I_NetLost, I_NetSendReady, I_NetSendTics, I_NetTakeIncoming, doomcom,
} from './i_net.js';
import { _get_prndindex } from './m_random.js';

const BACKUPTICS = doomstat.BACKUPTICS;
/** d_net.c:NetUpdate: maketic may lead gametic by this many commands. */
export const MAX_LEAD = BACKUPTICS / 2 - 1;
const TICCMD_BYTES = 8;
const CHUNK_TICS = 1024;
/** While catching up, the most of each browser frame spent running the game, so the page stays responsive. */
const CATCHUP_FRAME_MS = 50;
/** Caught up: within this many tics of every command this machine holds. */
const READY_SLACK = 2;

/** One player's commands by tic, as the wire's 8 bytes, and which of them the relay sent for an empty seat. */
class Commands {
  constructor() {
    this.chunks = new Map();
  }

  chunk(tic) {
    const key = Math.floor(tic / CHUNK_TICS);
    let chunk = this.chunks.get(key);
    if (chunk === undefined) {
      chunk = { bytes: new Uint8Array(CHUNK_TICS * TICCMD_BYTES), neutral: new Uint8Array(CHUNK_TICS) };
      chunk.view = new DataView(chunk.bytes.buffer);
      this.chunks.set(key, chunk);
    }
    return chunk;
  }

  /** The command at bytes[at..at+8], or a still one when `bytes` is null. */
  put(tic, bytes, at) {
    const chunk = this.chunk(tic);
    const i = tic % CHUNK_TICS;
    if (bytes === null) chunk.bytes.fill(0, i * TICCMD_BYTES, (i + 1) * TICCMD_BYTES);
    else chunk.bytes.set(bytes.subarray(at, at + TICCMD_BYTES), i * TICCMD_BYTES);
    chunk.neutral[i] = bytes === null ? 1 : 0;
  }

  /** Reads the command for `tic` into `cmd`; true when it is a still one. */
  read(tic, cmd) {
    const chunk = this.chunk(tic);
    const at = (tic % CHUNK_TICS) * TICCMD_BYTES;
    cmd.forwardmove = chunk.view.getInt8(at);
    cmd.sidemove = chunk.view.getInt8(at + 1);
    cmd.angleturn = chunk.view.getInt16(at + 2, true);
    cmd.consistancy = chunk.view.getInt16(at + 4, true);
    cmd.chatchar = chunk.view.getUint8(at + 6);
    cmd.buttons = chunk.view.getUint8(at + 7);
    return chunk.neutral[tic % CHUNK_TICS] === 1;
  }

  /** Lets go of every command before `tic`. */
  forget(tic) {
    for (const key of this.chunks.keys()) if ((key + 1) * CHUNK_TICS <= tic) this.chunks.delete(key);
  }
}

let active = false;
let numplayers = 1;
let consoleplayer = 0;
let maketic = 0;
/** On a rejoin, each player's commands the relay is sending of the game so far; null once caught up. */
let history = null;
let readySent = false;
let catchupStarted = 0;
/** On a rejoin, when the seat was handed back: how long the replay took from the game loop's first frame, and the tic. */
let caughtUp = null;
let frameStarted = 0;
const received = new Array(MAXPLAYERS).fill(0);
const leaveTic = new Array(MAXPLAYERS).fill(Infinity);
const commands = Array.from({ length: MAXPLAYERS }, () => new Commands());
const wasNeutral = new Array(MAXPLAYERS).fill(false);
const consistancy = Array.from({ length: MAXPLAYERS }, () => new Int16Array(BACKUPTICS));
const scratch = { cmd: new ticcmd_t() };
const absentCmd = new ticcmd_t();
const outgoing = new Uint8Array(BACKUPTICS * TICCMD_BYTES);
const outgoingView = new DataView(outgoing.buffer);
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
  history = I_NetHistory();
}

/** d_net.c:D_QuitNetGame, the first step of I_Quit: the relay tells the others, after this machine's last tic. */
export function D_QuitNetGame() {
  I_NetClose();
}

/** Whether this is a co-op game with more than one player, where the game loop runs in lockstep. */
export function D_NetActive() {
  return active;
}

/** Whether this machine is replaying a game it has rejoined: d_main.js plays no sound and draws nothing then. */
export function D_NetCatchingUp() {
  return history !== null;
}

/** d_main.js asks before each tic: while catching up, a frame runs tics for CATCHUP_FRAME_MS at most. */
export function D_NetMayRunTic() {
  return history === null || performance.now() - frameStarted < CATCHUP_FRAME_MS;
}

/** A command in the wire's field widths, so this machine runs exactly the command the others receive. */
function encode(cmd, at) {
  outgoingView.setInt8(at, cmd.forwardmove);
  outgoingView.setInt8(at + 1, cmd.sidemove);
  outgoingView.setInt16(at + 2, cmd.angleturn, true);
  outgoingView.setInt16(at + 4, cmd.consistancy, true);
  outgoingView.setUint8(at + 6, cmd.chatchar);
  outgoingView.setUint8(at + 7, cmd.buttons);
}

/** The relay hands this machine its seat back: its own commands start again at `tic`. */
function go(tic) {
  if (history === null || received[consoleplayer] !== tic) {
    broken ??= 'the server handed this seat back at the wrong tic';
    return;
  }
  history = null;
  maketic = tic;
  caughtUp = { ms: Math.round(performance.now() - catchupStarted), tic };
  // Nothing was drawn while catching up: the first frame shows the game as it is, with no screen wipe to wait out.
  doomstat.set_wipegamestate(doomstat.gamestate);
}

function takeIncoming() {
  for (const event of I_NetTakeIncoming()) {
    if (event.type === 'go') {
      go(event.tic);
      continue;
    }
    const p = event.player;
    // This machine's own seat comes only from the relay, and only while catching up: the game so far, and still
    // commands until it is handed back.
    const ownAllowed = history !== null && (event.type === 'neutral' || event.history === true);
    if (!Number.isInteger(p) || p < 0 || p >= numplayers || leaveTic[p] !== Infinity || (p === consoleplayer && !ownAllowed)) {
      broken ??= `a packet named player ${p + 1}`;
      continue;
    }
    if (event.type === 'left') {
      leaveTic[p] = event.tic;
      continue;
    }
    if (event.starttic !== received[p]) {
      broken ??= `player ${p + 1}'s commands arrived out of order`;
      continue;
    }
    for (let i = 0; i < event.numtics; i++) commands[p].put(received[p] + i, event.bytes ?? null, i * TICCMD_BYTES);
    received[p] += event.numtics;
  }
}

/** The first tic some player's command has not arrived for. A player who has quit holds nothing up. */
function lowtic() {
  let low = Infinity;
  for (let p = 0; p < numplayers; p++) {
    if (leaveTic[p] !== Infinity && received[p] >= leaveTic[p]) continue;
    low = Math.min(low, p === consoleplayer && history === null ? maketic : received[p]);
  }
  return low;
}

/**
 * d_net.c:NetUpdate and TryRunTics, for one browser frame: builds and sends this machine's commands for `newtics`
 * tics of elapsed time, as far as the lead allows, then returns how many tics every player's commands are in for.
 */
export function D_NetUpdate(newtics, build) {
  frameStarted = performance.now();
  takeIncoming();
  const gametic = doomstat.gametic;
  if (history !== null) {
    if (catchupStarted === 0) catchupStarted = frameStarted;
    // Input given while catching up is let go, not saved up for the first command after.
    build(scratch);
    const arrived = history.every((tics, p) => received[p] >= tics);
    if (!readySent && arrived && lowtic() - gametic <= READY_SLACK) {
      readySent = true;
      I_NetSendReady();
    }
    stalledSince = null;
    return Math.max(0, lowtic() - gametic);
  }
  let built = 0;
  for (let i = 0; i < newtics && maketic - gametic < MAX_LEAD; i++) {
    build(scratch);
    scratch.cmd.consistancy = consistancy[consoleplayer][maketic % BACKUPTICS];
    encode(scratch.cmd, built * TICCMD_BYTES);
    commands[consoleplayer].put(maketic, outgoing, built * TICCMD_BYTES);
    maketic++;
    built++;
  }
  if (built > 0) I_NetSendTics(maketic - built, outgoing.subarray(0, built * TICCMD_BYTES));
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
 * g_game.c:G_Ticker's netcmd copy, for the tic about to run: drops any player who quit before it, gives every player
 * in the game its command for it, and checks each command's consistancy. Returns the active players as
 * g_multiplayer.js's G_StagePlayerTiccmds does, or null while a level is still being set up.
 */
export function D_NetStageTiccmds(players, playeringame) {
  const tic = doomstat.gametic;
  const buf = tic % BACKUPTICS;
  const local = players[consoleplayer];
  const tell = (text) => {
    if (local !== null && local !== undefined) local.message = text;
  };
  for (let p = 0; p < numplayers; p++) {
    if (leaveTic[p] > tic || playeringame[p] !== true) continue;
    playeringame[p] = false;
    tell(`Player ${p + 1} left the game`);
  }
  const prndindex = _get_prndindex();
  for (let p = 0; p < numplayers; p++) {
    if (playeringame[p] !== true) continue;
    const player = players[p];
    const cmd = player === null || player === undefined ? absentCmd : player.cmd;
    const neutral = commands[p].read(tic, cmd);
    if (neutral !== wasNeutral[p] && p !== consoleplayer) tell(neutral ? `Player ${p + 1} dropped out` : `Player ${p + 1} is back`);
    wasNeutral[p] = neutral;
    if (!neutral && tic > BACKUPTICS && cmd.consistancy !== consistancy[p][buf] && outOfStep === null) {
      outOfStep = { tic, player: p };
      console.error(`three-doom: player ${p + 1}'s game is out of step with this one at tic ${tic}`);
    }
    consistancy[p][buf] = consistancyOf(player, prndindex);
  }
  if (tic % CHUNK_TICS === 0) for (const c of commands) c.forget(tic);
  return G_CollectActivePlayers(players, playeringame);
}

/** For the page: who the game waits for, who has dropped, how far a rejoin has caught up, and anything gone wrong. */
export function D_NetStatus() {
  const gametic = doomstat.gametic;
  const waitingFor = [];
  const absent = [];
  for (let p = 0; p < numplayers; p++) {
    if (p === consoleplayer || leaveTic[p] !== Infinity) continue;
    if (received[p] <= gametic) waitingFor.push(p);
    if (wasNeutral[p]) absent.push(p);
  }
  return {
    active,
    gametic,
    maketic,
    consoleplayer,
    numplayers,
    waitingFor,
    absent,
    stalledMs: stalledSince === null ? 0 : performance.now() - stalledSince,
    catchingUp: history === null ? null : { tic: gametic, of: Math.max(...history, ...received.slice(0, numplayers)) },
    caughtUp,
    outOfStep,
    broken,
    lost: I_NetLost(),
  };
}
