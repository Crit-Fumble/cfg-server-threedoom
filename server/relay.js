// The room: vanilla ipxsetup's part, played by a WebSocket hub. One server is one room of 1 to `seats` players.
//
// In the lobby, players gather and the first of them, the leader, picks the map and skill and starts the game. The
// relay then numbers the players in the order they joined and sends each one the same settings with its own player
// number, as vanilla's key player did with its setup packet. From then on it passes each player's ticcmds to the
// others and nothing else: it never makes up a command, and it sends no text a player wrote.
//
// Nobody joins a game once it has started. A player who leaves is gone for good: the others are told after which
// tic, so every machine drops that player at the same point in the game. When the last player leaves, the room goes
// back to the lobby.
//
// `conn` is anything with send(data), close(code, reason) and bufferedAmount: a `ws` socket in main.js, a fake in
// the tests.

import {
  BACKUPTICS, MAX_PLAYERS, PROTOCOL_VERSION, parseClientTics, parseControl, parseMap, relayTics,
} from './protocol.js';

/** Close codes the page explains. */
export const CLOSE = Object.freeze({
  badMessage: 4000,
  inProgress: 4001,
  full: 4002,
  tooMany: 4003,
  tooSlow: 4004,
});

/** Per connection: binary frames at a game's 35 tics a second with room to batch, and a trickle of control frames. */
export const RATES = Object.freeze({
  binary: { perSecond: 70, burst: 140 },
  text: { perSecond: 5, burst: 20 },
});

/** A peer whose unsent data passes this is too far behind to ever catch up. */
export const MAX_BUFFERED_BYTES = 256 * 1024;

function bucket({ perSecond, burst }, now) {
  return { perSecond, burst, tokens: burst, last: now };
}

function take(b, now) {
  b.tokens = Math.min(b.burst, b.tokens + ((now - b.last) / 1000) * b.perSecond);
  b.last = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

export class Room {
  /**
   * @param {object} o
   * @param {number} o.seats players per game, 1 to 4
   * @param {{skill: number, map: string}} o.settings the lobby's starting settings
   * @param {(line: string) => void} [o.log]
   * @param {() => number} [o.now] milliseconds, for the rate limits
   */
  constructor({ seats, settings, log = () => {}, now = () => Date.now() }) {
    if (!Number.isInteger(seats) || seats < 1 || seats > MAX_PLAYERS) throw new Error(`seats must be 1-${MAX_PLAYERS}`);
    this.seats = seats;
    this.settings = { skill: settings.skill, map: settings.map };
    this.log = log;
    this.now = now;
    this.state = 'lobby';
    /** @type {Map<object, {seat: number, player: number|null, count: number, binary: object, text: object}>} */
    this.peers = new Map();
  }

  snapshot() {
    return { state: this.state, players: this.peers.size, seats: this.seats };
  }

  /** Seats a new connection, or closes it and returns false. */
  join(conn) {
    if (this.state !== 'lobby') {
      conn.close(CLOSE.inProgress, 'game in progress');
      return false;
    }
    if (this.peers.size >= this.seats) {
      conn.close(CLOSE.full, 'server full');
      return false;
    }
    const taken = new Set([...this.peers.values()].map((p) => p.seat));
    let seat = 0;
    while (taken.has(seat)) seat++;
    const now = this.now();
    this.peers.set(conn, { seat, player: null, count: 0, binary: bucket(RATES.binary, now), text: bucket(RATES.text, now) });
    this.broadcastLobby();
    return true;
  }

  /** A frame from a connection. `data` is a Buffer; `isBinary` says which kind of frame it came in. */
  message(conn, data, isBinary) {
    const peer = this.peers.get(conn);
    if (!peer) return;
    if (!take(isBinary ? peer.binary : peer.text, this.now())) {
      this.kick(conn, CLOSE.tooMany, 'too many messages');
      return;
    }
    if (isBinary) this.tics(conn, peer, data);
    else this.control(conn, peer, data.toString('utf8'));
  }

  /** A connection has closed. Safe to call more than once. */
  leave(conn) {
    const peer = this.peers.get(conn);
    if (!peer) return;
    this.peers.delete(conn);
    if (this.state === 'lobby') {
      this.broadcastLobby();
      return;
    }
    this.log(`player ${peer.player + 1} left after tic ${peer.count}`);
    const left = JSON.stringify({ t: 'left', player: peer.player, tic: peer.count });
    for (const other of this.peers.keys()) other.send(left);
    if (this.peers.size === 0) {
      this.state = 'lobby';
      this.log('the room is empty: back to the lobby');
    }
  }

  kick(conn, code, reason) {
    conn.close(code, reason);
    this.leave(conn);
  }

  control(conn, peer, text) {
    const msg = parseControl(text);
    if (msg === null) {
      this.kick(conn, CLOSE.badMessage, 'bad message');
      return;
    }
    // A leader may have changed, or the game started, while this was in flight: those are ignored, not refused.
    if (this.state !== 'lobby' || peer !== this.leader()) return;
    if (msg.t === 'settings') {
      this.settings = { skill: msg.skill, map: msg.map };
      this.broadcastLobby();
    } else {
      this.start();
    }
  }

  tics(conn, peer, data) {
    const frame = parseClientTics(data);
    if (frame === null || this.state !== 'playing' || frame.starttic !== peer.count) {
      this.kick(conn, CLOSE.badMessage, 'bad message');
      return;
    }
    const others = [...this.peers.entries()].filter(([c]) => c !== conn);
    // A player's machine sends a tic's command only a few tics before it runs it, and it runs a tic only once every
    // other player's command for it has come: a run further ahead than this is not from the game.
    const slowest = Math.min(...others.map(([, p]) => p.count));
    if (others.length > 0 && peer.count + frame.numtics > slowest + BACKUPTICS) {
      this.kick(conn, CLOSE.badMessage, 'too far ahead');
      return;
    }
    peer.count += frame.numtics;
    const out = relayTics(peer.player, data);
    for (const [other] of others) {
      other.send(out);
      if (other.bufferedAmount > MAX_BUFFERED_BYTES) this.kick(other, CLOSE.tooSlow, 'too slow');
    }
  }

  leader() {
    let first = null;
    for (const peer of this.peers.values()) if (first === null || peer.seat < first.seat) first = peer;
    return first;
  }

  /** The lobby's players in the order they will be numbered: by seat. */
  ordered() {
    return [...this.peers.entries()].sort(([, a], [, b]) => a.seat - b.seat);
  }

  start() {
    const players = this.ordered();
    const { episode, map } = parseMap(this.settings.map);
    this.state = 'playing';
    players.forEach(([conn, peer], player) => {
      peer.player = player;
      peer.count = 0;
      conn.send(JSON.stringify({
        t: 'start', v: PROTOCOL_VERSION, player, players: players.length, skill: this.settings.skill, episode, map,
      }));
    });
    this.log(`game started: ${players.length} player(s), ${this.settings.map}, skill ${this.settings.skill}`);
  }

  broadcastLobby() {
    this.ordered().forEach(([conn], you) => {
      conn.send(JSON.stringify({
        t: 'lobby', v: PROTOCOL_VERSION, seats: this.seats, players: this.peers.size, you, settings: this.settings,
      }));
    });
  }
}
