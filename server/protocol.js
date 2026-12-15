// The relay's wire format, as pure functions: no sockets here.
//
// Control frames are JSON text, at most MAX_TEXT_BYTES. Game frames are binary: a run of ticcmds, the input one
// player gave for each game tic, in linuxdoom-1.10's ticcmd_t layout. The relay reads only their header, to check the
// run follows the last one that player sent, and adds the sender's player number before passing them on.
//
//   client -> relay  TICS     u8 type=1, u32le starttic, u8 numtics, numtics x ticcmd
//   relay -> client  TICS     u8 type=1, u8 player, u32le starttic, u8 numtics, numtics x ticcmd
//                    NEUTRAL  u8 type=2, u8 player, u32le starttic, u16le numtics: still commands for a dropped seat
//                    LEFT     u8 type=3, u8 player, u32le tic: the player quit, and their last command was for tic-1
//                    HISTORY  u8 type=4, u8 player, u32le starttic, u16le numtics, numtics x ticcmd: for a rejoin
//   ticcmd (8 bytes)          s8 forwardmove, s8 sidemove, s16le angleturn, s16le consistancy, u8 chatchar, u8 buttons

export const PROTOCOL_VERSION = 2;
export const MAX_PLAYERS = 4;
/** linuxdoom-1.10 d_net.h: the most commands one packet carries. */
export const BACKUPTICS = 12;
export const TICCMD_BYTES = 8;
export const FRAME = Object.freeze({ tics: 1, neutral: 2, left: 3, history: 4 });
/** The most commands one HISTORY frame carries, and one NEUTRAL frame stands for. */
export const HISTORY_FRAME_TICS = 4096;
export const NEUTRAL_FRAME_TICS = 0xffff;
export const CLIENT_TICS_HEADER = 6;
export const RELAY_TICS_HEADER = 7;
/** The WebSocket layer refuses any message larger than this. */
export const MAX_FRAME_BYTES = 1024;
export const MAX_TEXT_BYTES = 256;

/** A seat token: 16 random bytes, base64url. */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export const SKILLS = Object.freeze([1, 2, 3, 4, 5]);
/** Freedoom: Phase 1 has four episodes of nine maps, as the retail game it replaces. */
export const MAPS = Object.freeze(
  [1, 2, 3, 4].flatMap((episode) => [1, 2, 3, 4, 5, 6, 7, 8, 9].map((map) => `E${episode}M${map}`)),
);

/** `E1M1` as numbers, or null for anything not in MAPS. */
export function parseMap(name) {
  if (typeof name !== 'string' || !MAPS.includes(name)) return null;
  return { episode: Number(name[1]), map: Number(name[3]) };
}

/** A client's TICS frame, checked for shape, or null. `bytes` is a Buffer or Uint8Array. */
export function parseClientTics(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < CLIENT_TICS_HEADER) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(0) !== FRAME.tics) return null;
  const numtics = view.getUint8(5);
  if (numtics < 1 || numtics > BACKUPTICS) return null;
  if (bytes.length !== CLIENT_TICS_HEADER + numtics * TICCMD_BYTES) return null;
  return { starttic: view.getUint32(1, true), numtics };
}

/** The frame the relay passes on: the client's frame with the sender's player number after its type byte. */
export function relayTics(player, bytes) {
  const out = new Uint8Array(bytes.length + 1);
  out[0] = FRAME.tics;
  out[1] = player;
  out.set(bytes.subarray(1), 2);
  return out;
}

/** NEUTRAL: every machine runs a still command for `player` at each of these tics. */
export function neutralFrame(player, starttic, numtics) {
  const out = Buffer.alloc(8);
  out.writeUInt8(FRAME.neutral, 0);
  out.writeUInt8(player, 1);
  out.writeUInt32LE(starttic, 2);
  out.writeUInt16LE(numtics, 6);
  return out;
}

/** LEFT: `player` quit, and every machine drops them before `tic`. */
export function leftFrame(player, tic) {
  const out = Buffer.alloc(6);
  out.writeUInt8(FRAME.left, 0);
  out.writeUInt8(player, 1);
  out.writeUInt32LE(tic, 2);
  return out;
}

/** HISTORY: `player`'s commands from `starttic`, for a machine rejoining the game. `cmds` holds 8 bytes a tic. */
export function historyFrame(player, starttic, cmds) {
  const out = Buffer.alloc(8 + cmds.length);
  out.writeUInt8(FRAME.history, 0);
  out.writeUInt8(player, 1);
  out.writeUInt32LE(starttic, 2);
  out.writeUInt16LE(cmds.length / TICCMD_BYTES, 6);
  out.set(cmds, 8);
  return out;
}

/**
 * A control message from a client, or null when it is not one. In the lobby, its leader changes the game's settings
 * or starts it. During a game, a browser that held a seat claims it back with the seat's token, says when it has
 * caught up, and a player quits.
 */
export function parseControl(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_TEXT_BYTES) return null;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return null;
  const keys = Object.keys(msg).length;
  if (['start', 'ready', 'quit'].includes(msg.t) && keys === 1) return { t: msg.t };
  if (msg.t === 'settings' && keys === 3 && SKILLS.includes(msg.skill) && parseMap(msg.map)) {
    return { t: 'settings', skill: msg.skill, map: msg.map };
  }
  if (msg.t === 'rejoin' && keys === 3 && Number.isInteger(msg.player) && msg.player >= 0 && msg.player < MAX_PLAYERS
    && typeof msg.token === 'string' && TOKEN_PATTERN.test(msg.token)) {
    return { t: 'rejoin', player: msg.player, token: msg.token };
  }
  return null;
}
