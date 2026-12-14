// Ported from: linuxdoom-1.10/i_net.c, i_net.h
//
// Changed by Crit Fumble Gaming, LLC on 2026-12-14: upstream three-doom's file was a single-player stub, as the
// browser has no UDP. This one carries a co-op game over the WebSocket the page's lobby (cfg/lobby.js) opened to the
// relay on the same host, which plays the part of vanilla's ipxsetup: it numbers the players and passes each one's
// ticcmds to the others. With no relay start, it is the single-player stub it replaces. three-doom is free software
// under the GNU GPL v2: see /COPYING.
//
// Wire format, little-endian (the relay's server/protocol.js says the same):
//   sent      u8 type=1, u32 starttic, u8 numtics, numtics x ticcmd
//   received  u8 type=1, u8 player, u32 starttic, u8 numtics, numtics x ticcmd
//   ticcmd    s8 forwardmove, s8 sidemove, s16 angleturn, s16 consistancy, u8 chatchar, u8 buttons
//   and JSON text {"t":"left","player":p,"tic":t}: player p's last command was for tic t-1.

export const DOOMCOM_ID = 0x12345678; // vanilla magic
export const MAXNETNODES = 8;
const FRAME_TICS = 1;
const TICCMD_BYTES = 8;
const BACKUPTICS = 12;
/** Events the game has not taken yet. More than this is not a game in step, so the connection is dropped. */
const MAX_INCOMING = 256;

// doomcom mirrors the C struct shape; only the fields the rest of the engine reads are populated.
export let doomcom = null;

let socket = null;
let start = null;
let incoming = [];
let lost = false;
let backgroundDriver = null;

/** Called by the lobby before the game boots: the open socket, and the relay's start message for this machine. */
export function I_NetAttach(ws, startMessage) {
  socket = ws;
  start = startMessage;
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (event) => {
    const parsed = typeof event.data === 'string' ? parseText(event.data) : parseTics(event.data);
    if (parsed !== null) incoming.push(parsed);
    if (incoming.length > MAX_INCOMING) ws.close(4000, 'too far behind');
    // A hidden tab gets no animation frames; the other players' packets keep its share of the game going.
    if (backgroundDriver !== null && typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      backgroundDriver(performance.now());
    }
  };
  ws.onclose = () => { lost = true; };
}

function parseText(text) {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (msg?.t === 'left' && Number.isInteger(msg.player) && Number.isInteger(msg.tic)) {
    return { type: 'left', player: msg.player, tic: msg.tic };
  }
  return null;
}

function parseTics(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 7) return null;
  const view = new DataView(buffer);
  const numtics = view.getUint8(6);
  if (view.getUint8(0) !== FRAME_TICS || numtics < 1 || numtics > BACKUPTICS) return null;
  if (buffer.byteLength !== 7 + numtics * TICCMD_BYTES) return null;
  const cmds = [];
  for (let i = 0, at = 7; i < numtics; i++, at += TICCMD_BYTES) {
    cmds.push({
      forwardmove: view.getInt8(at),
      sidemove: view.getInt8(at + 1),
      angleturn: view.getInt16(at + 2, true),
      consistancy: view.getInt16(at + 4, true),
      chatchar: view.getUint8(at + 6),
      buttons: view.getUint8(at + 7),
    });
  }
  return { type: 'tics', player: view.getUint8(1), starttic: view.getUint32(2, true), cmds };
}

export function I_InitNetwork() {
  const players = start === null ? 1 : start.players;
  doomcom = {
    id: DOOMCOM_ID,
    intnum: 0,
    command: 0,
    remotenode: -1,
    datalength: 0,
    numnodes: players,
    ticdup: 1,
    extratics: 0,
    deathmatch: 0,
    savegame: 0,
    episode: start === null ? 1 : start.episode,
    map: start === null ? 1 : start.map,
    skill: start === null ? 2 : start.skill - 1,
    consoleplayer: start === null ? 0 : start.player,
    numplayers: players,
    angleoffset: 0,
    gametype: 0,
    drone: 0,
    data: new Uint8Array(1024),
  };
}

/** Sends this machine's commands for tics starttic.. to the relay. Each field is already in its wire range. */
export function I_NetSendTics(starttic, cmds) {
  if (socket === null || socket.readyState !== 1) return;
  const view = new DataView(new ArrayBuffer(6 + cmds.length * TICCMD_BYTES));
  view.setUint8(0, FRAME_TICS);
  view.setUint32(1, starttic, true);
  view.setUint8(5, cmds.length);
  cmds.forEach((cmd, i) => {
    const at = 6 + i * TICCMD_BYTES;
    view.setInt8(at, cmd.forwardmove);
    view.setInt8(at + 1, cmd.sidemove);
    view.setInt16(at + 2, cmd.angleturn, true);
    view.setInt16(at + 4, cmd.consistancy, true);
    view.setUint8(at + 6, cmd.chatchar);
    view.setUint8(at + 7, cmd.buttons);
  });
  socket.send(view.buffer);
}

/** Everything received since the last call, in the order it came. */
export function I_NetTakeIncoming() {
  const taken = incoming;
  incoming = [];
  return taken;
}

/** Closes the connection to the relay, which tells the other players this machine has left. */
export function I_NetClose() {
  if (socket !== null && socket.readyState <= 1) socket.close(1000, 'quit');
}

/** Whether the connection to the relay has closed. */
export function I_NetLost() {
  return lost;
}

/** d_main.js's frame, run without drawing: called for each packet while the tab is hidden. */
export function I_NetSetBackgroundDriver(fn) {
  backgroundDriver = fn;
}
