// Ported from: linuxdoom-1.10/i_net.c, i_net.h
//
// Changed by Crit Fumble Gaming, LLC on 2026-12-14: upstream three-doom's file was a single-player stub, as the
// browser has no UDP. This one carries a co-op game over the WebSocket the page's lobby (cfg/lobby.js) opened to the
// relay on the same host, which plays the part of vanilla's ipxsetup: it numbers the players and passes each one's
// ticcmds to the others. With no relay start, it is the single-player stub it replaces. three-doom is free software
// under the GNU GPL v2: see /COPYING.
//
// Wire format, little-endian (the relay's server/protocol.js says the same):
//   sent      TICS     u8 type=1, u32 starttic, u8 numtics, numtics x ticcmd
//   received  TICS     u8 type=1, u8 player, u32 starttic, u8 numtics, numtics x ticcmd
//             NEUTRAL  u8 type=2, u8 player, u32 starttic, u16 numtics: still commands for a seat whose player dropped
//             LEFT     u8 type=3, u8 player, u32 tic: the player quit, and their last command was for tic-1
//             HISTORY  u8 type=4, u8 player, u32 starttic, u16 numtics, numtics x ticcmd: the game so far, on a rejoin
//   ticcmd    s8 forwardmove, s8 sidemove, s16 angleturn, s16 consistancy, u8 chatchar, u8 buttons
//   and JSON text: received {"t":"go","tic":t}, the seat is this machine's again from tic t; sent {"t":"ready"} once
//   a rejoining machine has caught up, and {"t":"quit"}.

export const DOOMCOM_ID = 0x12345678; // vanilla magic
export const MAXNETNODES = 8;
const FRAME = { tics: 1, neutral: 2, left: 3, history: 4 };
const TICCMD_BYTES = 8;
const BACKUPTICS = 12;
/** The player numbers of a full game: vanilla's MAXPLAYERS of them. */
const SEATS = [0, 1, 2, 3];
/** Bytes received that the game has not taken yet. More than this is not a game in step, so the connection is dropped. */
const MAX_INCOMING_BYTES = 32 * 1024 * 1024;

// doomcom mirrors the C struct shape; only the fields the rest of the engine reads are populated.
export let doomcom = null;

let socket = null;
let start = null;
let incoming = [];
let incomingBytes = 0;
let lost = false;
let backgroundDriver = null;

/** Called by the lobby before the game boots: the open socket, and the relay's start (or rejoined) message. */
export function I_NetAttach(ws, startMessage) {
  socket = ws;
  start = startMessage;
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (event) => {
    const parsed = typeof event.data === 'string' ? parseText(event.data) : parseFrame(event.data);
    if (parsed !== null) {
      incoming.push(parsed);
      incomingBytes += typeof event.data === 'string' ? event.data.length : event.data.byteLength;
    }
    if (incomingBytes > MAX_INCOMING_BYTES) ws.close(4000, 'too far behind');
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
  if (msg?.t === 'go' && Number.isInteger(msg.tic)) return { type: 'go', tic: msg.tic };
  return null;
}

function parseFrame(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 6) return null;
  const view = new DataView(buffer);
  const type = view.getUint8(0);
  const player = view.getUint8(1);
  const starttic = view.getUint32(2, true);
  if (type === FRAME.left) return buffer.byteLength === 6 ? { type: 'left', player, tic: starttic } : null;
  if (buffer.byteLength < 7) return null;
  if (type === FRAME.tics) {
    const numtics = view.getUint8(6);
    if (numtics < 1 || numtics > BACKUPTICS || buffer.byteLength !== 7 + numtics * TICCMD_BYTES) return null;
    return { type: 'tics', player, starttic, numtics, bytes: new Uint8Array(buffer, 7) };
  }
  if (buffer.byteLength < 8) return null;
  const numtics = view.getUint16(6, true);
  if (numtics < 1) return null;
  if (type === FRAME.neutral) return buffer.byteLength === 8 ? { type: 'neutral', player, starttic, numtics } : null;
  if (type === FRAME.history && buffer.byteLength === 8 + numtics * TICCMD_BYTES) {
    return { type: 'tics', history: true, player, starttic, numtics, bytes: new Uint8Array(buffer, 8) };
  }
  return null;
}

/** The seat the relay's start names, which indexes the engine's player arrays: one this game does not have stops the start. */
function seatOf({ player, players }) {
  const seat = SEATS.includes(players - 1) && Number.isInteger(players) ? SEATS.slice(0, players).indexOf(player) : -1;
  if (seat === -1) throw new Error('The server sent a start this game cannot use.');
  return seat;
}

export function I_InitNetwork() {
  const consoleplayer = start === null ? 0 : seatOf(start);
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
    consoleplayer,
    numplayers: players,
    angleoffset: 0,
    gametype: 0,
    drone: 0,
    data: new Uint8Array(1024),
  };
}

/** On a rejoin: how many tics of each player's commands the relay is sending of the game so far. Else null. */
export function I_NetHistory() {
  return start?.t === 'rejoined' ? start.history : null;
}

/** Sends this machine's commands for tics starttic.. to the relay: `cmds` holds each one's 8 wire bytes. */
export function I_NetSendTics(starttic, cmds) {
  if (socket === null || socket.readyState !== 1) return;
  const frame = new Uint8Array(6 + cmds.length);
  const view = new DataView(frame.buffer);
  view.setUint8(0, FRAME.tics);
  view.setUint32(1, starttic, true);
  view.setUint8(5, cmds.length / TICCMD_BYTES);
  frame.set(cmds, 6);
  socket.send(frame.buffer);
}

/** A rejoining machine has caught up with the game: the relay may hand its seat back. */
export function I_NetSendReady() {
  if (socket !== null && socket.readyState === 1) socket.send('{"t":"ready"}');
}

/** Everything received since the last call, in the order it came. */
export function I_NetTakeIncoming() {
  const taken = incoming;
  incoming = [];
  incomingBytes = 0;
  return taken;
}

/** Tells the relay this machine's player has quit, which it tells the other players, and closes the connection. */
export function I_NetClose() {
  if (socket === null || socket.readyState > 1) return;
  if (socket.readyState === 1) socket.send('{"t":"quit"}');
  socket.close(1000, 'quit');
}

/** Whether the connection to the relay has closed. */
export function I_NetLost() {
  return lost;
}

/** d_main.js's frame, run without drawing: called for each packet while the tab is hidden. */
export function I_NetSetBackgroundDriver(fn) {
  backgroundDriver = fn;
}
