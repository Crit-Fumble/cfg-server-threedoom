// The room: vanilla ipxsetup's part, played by a WebSocket hub. One server is one room of 1 to `seats` players.
//
// In the lobby, players gather and the first of them, the leader, picks the map and skill and starts the game. The
// relay then numbers the players in the order they joined and sends each one the same settings and its own player
// number, as vanilla's key player did with its setup packet. From then on it passes each player's ticcmds to the
// others, and sends no text a player wrote.
//
// In co-op, each player also gets a seat token, and the relay keeps every player's commands from tic 0. A player
// whose page closes or loses its connection has dropped: their seat stays in the game, and the relay gives every
// machine a still command for it, as fast as the others play, so nobody waits on it. The same browser can claim the
// seat back with its token, once: the relay sends it every player's commands from tic 0, it replays the game without
// drawing until it has caught up, says so, and the relay hands it the seat from the next tic nobody has a command for.
// A player who quits from the game's menu has left for good: every machine drops that player after the tic the relay
// names. Nobody new joins a game once it has started.
//
// The room goes back to the lobby when every player has left, or when nobody has been connected for GRACE_MS.
//
// `conn` is anything with send(data), close(code, reason) and bufferedAmount: a `ws` socket in main.js, a fake in
// the tests.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  BACKUPTICS, CLIENT_TICS_HEADER, HISTORY_FRAME_TICS, MAX_PLAYERS, NEUTRAL_FRAME_TICS, PROTOCOL_VERSION, TICCMD_BYTES,
  historyFrame, leftFrame, neutralFrame, parseClientTics, parseControl, parseMap, relayTics,
} from './protocol.js';

/** Close codes the page explains. */
export const CLOSE = Object.freeze({
  badMessage: 4000,
  inProgress: 4001,
  full: 4002,
  tooMany: 4003,
  tooSlow: 4004,
  notYourSeat: 4005,
});

/** Per connection: binary frames at a game's 35 tics a second with room to batch, and a trickle of control frames. */
export const RATES = Object.freeze({
  binary: { perSecond: 70, burst: 140 },
  text: { perSecond: 5, burst: 20 },
});

/** A peer whose unsent data passes this is too far behind to ever catch up. */
export const MAX_BUFFERED_BYTES = 256 * 1024;
/** How long a game nobody is connected to waits for a player to come back, before the room goes back to the lobby. */
export const GRACE_MS = 120_000;
/** Connections that may wait on a running game, for players coming back to their seats. */
export const MAX_WATCHERS = 8;
/** Game tics in an hour of play: the game runs 35 a second. */
export const TICS_PER_HOUR = 35 * 60 * 60;
/** The game tics of commands kept for players who rejoin, unless the server is told otherwise: two hours. Past it, a
 * player who drops has left. */
export const HISTORY_MAX_TICS = TICS_PER_HOUR * 2;

const HISTORY_CHUNK_TICS = 8192;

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

const newToken = () => randomBytes(16).toString('base64url');

function sameToken(held, offered) {
  if (typeof held !== 'string' || held.length !== offered.length) return false;
  return timingSafeEqual(Buffer.from(held), Buffer.from(offered));
}

/** One player's commands from tic 0, 8 bytes a tic, and the runs of them the relay made up while the seat was empty. */
class History {
  constructor() {
    this.chunks = [];
    this.length = 0;
    /** [from, to) runs of still commands, in order. */
    this.neutral = [];
  }

  #grow(length) {
    while (this.chunks.length * HISTORY_CHUNK_TICS < length) this.chunks.push(Buffer.alloc(HISTORY_CHUNK_TICS * TICCMD_BYTES));
  }

  push(cmds) {
    const tics = cmds.length / TICCMD_BYTES;
    this.#grow(this.length + tics);
    for (let i = 0; i < tics; i++, this.length++) {
      const chunk = this.chunks[Math.floor(this.length / HISTORY_CHUNK_TICS)];
      chunk.set(cmds.subarray(i * TICCMD_BYTES, (i + 1) * TICCMD_BYTES), (this.length % HISTORY_CHUNK_TICS) * TICCMD_BYTES);
    }
  }

  pushNeutral(tics) {
    const last = this.neutral.at(-1);
    if (last !== undefined && last[1] === this.length) last[1] += tics;
    else this.neutral.push([this.length, this.length + tics]);
    this.length += tics;
    this.#grow(this.length);
  }

  slice(from, to) {
    const out = Buffer.alloc((to - from) * TICCMD_BYTES);
    for (let tic = from; tic < to;) {
      const at = tic % HISTORY_CHUNK_TICS;
      const n = Math.min(to - tic, HISTORY_CHUNK_TICS - at);
      this.chunks[Math.floor(tic / HISTORY_CHUNK_TICS)].copy(out, (tic - from) * TICCMD_BYTES, at * TICCMD_BYTES, (at + n) * TICCMD_BYTES);
      tic += n;
    }
    return out;
  }

  /** The frames that give a rejoining machine this player's commands: theirs as HISTORY, the relay's as NEUTRAL. */
  frames(player) {
    const out = [];
    const theirs = (from, to) => {
      for (let t = from; t < to; t += HISTORY_FRAME_TICS) {
        out.push(historyFrame(player, t, this.slice(t, Math.min(to, t + HISTORY_FRAME_TICS))));
      }
    };
    let tic = 0;
    for (const [from, to] of this.neutral) {
      theirs(tic, from);
      for (let t = from; t < to; t += NEUTRAL_FRAME_TICS) out.push(neutralFrame(player, t, Math.min(NEUTRAL_FRAME_TICS, to - t)));
      tic = to;
    }
    theirs(tic, this.length);
    return out;
  }
}

export class Room {
  /**
   * @param {object} o
   * @param {number} o.seats players per game, 1 to 4
   * @param {{skill: number, map: string}} o.settings the lobby's starting settings
   * @param {(line: string) => void} [o.log]
   * @param {() => number} [o.now] milliseconds, for the rate limits and the grace period
   * @param {number} [o.historyMaxTics]
   */
  constructor({ seats, settings, log = () => {}, now = () => Date.now(), historyMaxTics = HISTORY_MAX_TICS }) {
    if (!Number.isInteger(seats) || seats < 1 || seats > MAX_PLAYERS) throw new Error(`seats must be 1-${MAX_PLAYERS}`);
    this.seats = seats;
    this.settings = { skill: settings.skill, map: settings.map };
    this.log = log;
    this.now = now;
    this.historyMaxTics = historyMaxTics;
    this.state = 'lobby';
    /**
     * Every open connection. role: 'lobby' (order: arrival), 'player' (player: its number) or 'watcher' (connected
     * to a running game, which it may claim a seat in).
     * @type {Map<object, {role: string, order?: number, player?: number, binary: object, text: object, bufferLimit: number}>}
     */
    this.peers = new Map();
    /** The running game: its seats by player number. A seat's state is 'live', 'absent', 'catching' or 'left'. */
    this.game = null;
    this.slow = new Set();
  }

  snapshot() {
    const players = this.game === null ? this.peers.size : this.game.seats.filter((s) => s.conn !== null).length;
    return { state: this.state, players, seats: this.seats };
  }

  newPeer(role) {
    const now = this.now();
    return { role, binary: bucket(RATES.binary, now), text: bucket(RATES.text, now), bufferLimit: MAX_BUFFERED_BYTES };
  }

  /** Seats a new connection in the lobby, or lets it watch a running game it may hold a seat in; else closes it. */
  join(conn) {
    if (this.state === 'playing') {
      const watchers = [...this.peers.values()].filter((p) => p.role === 'watcher').length;
      if (!this.game.rejoin || watchers >= MAX_WATCHERS) {
        conn.close(CLOSE.inProgress, 'game in progress');
        return false;
      }
      this.peers.set(conn, this.newPeer('watcher'));
      conn.send(this.busyMessage());
      return true;
    }
    if (this.peers.size >= this.seats) {
      conn.close(CLOSE.full, 'server full');
      return false;
    }
    const taken = new Set([...this.peers.values()].map((p) => p.order));
    let order = 0;
    while (taken.has(order)) order++;
    this.peers.set(conn, { ...this.newPeer('lobby'), order });
    this.broadcastLobby();
    return true;
  }

  /** A frame from a connection. `data` is a Buffer; `isBinary` says which kind of frame it came in. */
  message(conn, data, isBinary) {
    const peer = this.peers.get(conn);
    if (!peer) return;
    if (!take(isBinary ? peer.binary : peer.text, this.now())) {
      this.kick(conn, CLOSE.tooMany, 'too many messages');
    } else if (isBinary) {
      if (peer.role === 'player') this.tics(conn, peer, data);
      else this.kick(conn, CLOSE.badMessage, 'bad message');
    } else {
      const msg = parseControl(data.toString('utf8'));
      if (msg === null) this.kick(conn, CLOSE.badMessage, 'bad message');
      else if (peer.role === 'lobby') this.lobbyControl(peer, msg);
      else if (peer.role === 'watcher') this.watcherControl(conn, peer, msg);
      else this.playerControl(conn, peer, msg);
    }
    this.kickSlow();
  }

  /** A connection has closed. Safe to call more than once. A player's seat waits for them: they have dropped. */
  leave(conn) {
    this.depart(conn, false);
    this.kickSlow();
  }

  kick(conn, code, reason) {
    conn.close(code, reason);
    // A connection too slow for the game may come back to its seat; one that broke the rules has left.
    this.depart(conn, code !== CLOSE.tooSlow);
  }

  kickSlow() {
    for (const conn of this.slow) {
      this.slow.delete(conn);
      if (this.peers.has(conn)) this.kick(conn, CLOSE.tooSlow, 'too slow');
    }
  }

  depart(conn, forGood) {
    const peer = this.peers.get(conn);
    if (!peer) return;
    this.peers.delete(conn);
    if (peer.role === 'lobby') {
      this.broadcastLobby();
      return;
    }
    if (peer.role !== 'player') return;
    this.game.seats[peer.player].conn = null;
    if (forGood || !this.game.rejoin) this.leftForGood(peer.player);
    else this.dropped(peer.player);
    this.settle();
  }

  lobbyControl(peer, msg) {
    // A leader may have changed while this was in flight: that is ignored, not refused.
    if (peer !== this.leader()) return;
    if (msg.t === 'settings') {
      this.settings = { skill: msg.skill, map: msg.map };
      this.broadcastLobby();
    } else if (msg.t === 'start') {
      this.start();
    }
  }

  watcherControl(conn, peer, msg) {
    if (msg.t === 'rejoin') this.claim(conn, peer, msg);
    else this.kick(conn, CLOSE.badMessage, 'bad message');
  }

  playerControl(conn, peer, msg) {
    // A start or a settings change sent from the lobby as the game started is ignored, not refused.
    if (msg.t === 'ready') this.ready(conn, peer);
    else if (msg.t === 'quit') this.kick(conn, 1000, 'quit');
    else if (msg.t === 'rejoin') this.kick(conn, CLOSE.badMessage, 'bad message');
  }

  tics(conn, peer, data) {
    const frame = parseClientTics(data);
    const seat = this.game.seats[peer.player];
    if (frame === null || seat.state !== 'live' || frame.starttic !== seat.count) {
      this.kick(conn, CLOSE.badMessage, 'bad message');
      return;
    }
    // A player's machine sends a tic's command only a few tics before it runs it, and it runs a tic only once every
    // other player's command for it has come: a run further ahead than this is not from the game.
    const others = this.game.seats.filter((s) => s !== seat && s.state !== 'left');
    if (others.length > 0 && seat.count + frame.numtics > Math.min(...others.map((s) => s.count)) + BACKUPTICS) {
      this.kick(conn, CLOSE.badMessage, 'too far ahead');
      return;
    }
    seat.history?.push(data.subarray(CLIENT_TICS_HEADER));
    seat.count += frame.numtics;
    this.broadcast(relayTics(peer.player, data), conn);
    this.fill();
    this.capHistory();
  }

  /** Still commands for every seat waiting on its player, up to the furthest any player has sent. */
  fill() {
    const live = this.game.seats.filter((s) => s.state === 'live');
    if (live.length === 0) return;
    const target = Math.max(...live.map((s) => s.count));
    this.game.seats.forEach((seat, player) => {
      if ((seat.state !== 'absent' && seat.state !== 'catching') || seat.count >= target) return;
      while (seat.count < target) {
        const tics = Math.min(NEUTRAL_FRAME_TICS, target - seat.count);
        this.broadcast(neutralFrame(player, seat.count, tics));
        seat.history?.pushNeutral(tics);
        seat.count += tics;
      }
    });
  }

  dropped(player) {
    const seat = this.game.seats[player];
    seat.state = 'absent';
    this.log(`player ${player + 1} dropped after tic ${seat.count}: their seat waits for them`);
    this.fill();
    this.broadcastBusy();
  }

  leftForGood(player) {
    const seat = this.game.seats[player];
    seat.state = 'left';
    seat.token = null;
    this.log(`player ${player + 1} left after tic ${seat.count}`);
    this.broadcast(leftFrame(player, seat.count));
    this.broadcastBusy();
  }

  /** After a player goes: the room is a lobby again once every player has left, and waits while any may come back. */
  settle() {
    const seats = this.game.seats;
    if (seats.every((s) => s.state === 'left')) {
      this.reset('every player has left');
    } else if (seats.some((s) => s.conn !== null)) {
      this.game.emptySince = null;
    } else if (this.game.emptySince === null) {
      this.game.emptySince = this.now();
      this.log(`nobody is connected: the game waits ${GRACE_MS / 1000} s for a player to come back`);
    }
  }

  /** Called now and then: ends a game nobody has come back to in time. */
  sweep() {
    const since = this.game?.emptySince ?? null;
    if (since !== null && this.now() - since >= GRACE_MS) this.reset('nobody came back');
  }

  reset(why) {
    this.log(`${why}: back to the lobby`);
    for (const conn of this.peers.keys()) conn.close(CLOSE.inProgress, 'game over');
    this.peers.clear();
    this.game = null;
    this.state = 'lobby';
  }

  /** A browser that held a seat takes it back, with the seat's token, and gets the game so far to catch up on. */
  claim(conn, peer, msg) {
    const game = this.game;
    const seat = game.seats[msg.player];
    if (seat === undefined || seat.state !== 'absent' || !sameToken(seat.token, msg.token)) {
      this.log(`a claim to player ${msg.player + 1}'s seat was refused`);
      conn.close(CLOSE.notYourSeat, 'not your seat');
      this.peers.delete(conn);
      return;
    }
    peer.role = 'player';
    peer.player = msg.player;
    seat.state = 'catching';
    seat.conn = conn;
    seat.token = newToken();
    game.emptySince = null;
    const frames = game.seats.flatMap((s, p) => [...s.history.frames(p), ...(s.state === 'left' ? [leftFrame(p, s.count)] : [])]);
    peer.bufferLimit = MAX_BUFFERED_BYTES + frames.reduce((n, f) => n + f.length, 0);
    conn.send(JSON.stringify({
      t: 'rejoined', v: PROTOCOL_VERSION, game: game.id, player: msg.player, players: game.players, skill: game.skill,
      episode: game.episode, map: game.map, token: seat.token, history: game.seats.map((s) => s.count),
    }));
    for (const frame of frames) conn.send(frame);
    this.log(`player ${msg.player + 1} is rejoining, with ${Math.max(...game.seats.map((s) => s.count))} tics to catch up on`);
    this.broadcastBusy();
  }

  /** A rejoining machine has caught up: the seat is its own again from the next tic nobody has a command for. */
  ready(conn, peer) {
    const seat = this.game.seats[peer.player];
    if (seat.state !== 'catching') return;
    seat.state = 'live';
    peer.bufferLimit = MAX_BUFFERED_BYTES;
    conn.send(JSON.stringify({ t: 'go', tic: seat.count }));
    this.log(`player ${peer.player + 1} is back from tic ${seat.count}`);
  }

  /** Past the history's cap nobody can catch up: a seat waiting on its player is given up, and so is any dropped later. */
  capHistory() {
    const game = this.game;
    if (!game.rejoin || game.seats.every((s) => s.count <= this.historyMaxTics)) return;
    game.rejoin = false;
    for (const seat of game.seats) seat.history = null;
    this.log(`the game passed ${this.historyMaxTics} tics: from here on, a player who drops has left`);
    game.seats.forEach((seat, player) => {
      if (seat.state === 'absent') this.leftForGood(player);
    });
    for (const [conn, peer] of this.peers) {
      if (peer.role !== 'watcher') continue;
      conn.close(CLOSE.inProgress, 'game in progress');
      this.peers.delete(conn);
    }
  }

  /** To every connected player but `except`. A connection that cannot keep up is closed once the frame is out. */
  broadcast(frame, except = null) {
    for (const seat of this.game.seats) {
      if (seat.conn === null || seat.conn === except) continue;
      seat.conn.send(frame);
      if (seat.conn.bufferedAmount > this.peers.get(seat.conn).bufferLimit) this.slow.add(seat.conn);
    }
  }

  busyMessage() {
    const game = this.game;
    return JSON.stringify({
      t: 'busy', v: PROTOCOL_VERSION, game: game.id, seats: this.seats, players: game.players,
      absent: game.seats.flatMap((s, p) => (s.state === 'absent' ? [p] : [])),
    });
  }

  broadcastBusy() {
    const message = this.busyMessage();
    for (const [conn, peer] of this.peers) if (peer.role === 'watcher') conn.send(message);
  }

  leader() {
    let first = null;
    for (const peer of this.peers.values()) if (first === null || peer.order < first.order) first = peer;
    return first;
  }

  /** The lobby's players in the order they will be numbered: by arrival. */
  ordered() {
    return [...this.peers.entries()].sort(([, a], [, b]) => a.order - b.order);
  }

  start() {
    const players = this.ordered();
    const n = players.length;
    const { skill } = this.settings;
    const { episode, map } = parseMap(this.settings.map);
    this.state = 'playing';
    this.game = { id: randomBytes(9).toString('base64url'), players: n, skill, episode, map, rejoin: n > 1, emptySince: null, seats: [] };
    players.forEach(([conn, peer], player) => {
      peer.role = 'player';
      peer.player = player;
      const token = n > 1 ? newToken() : null;
      this.game.seats.push({ conn, state: 'live', count: 0, token, history: n > 1 ? new History() : null });
      conn.send(JSON.stringify({ t: 'start', v: PROTOCOL_VERSION, game: this.game.id, player, players: n, skill, episode, map, token }));
    });
    this.log(`game started: ${n} player(s), ${this.settings.map}, skill ${skill}`);
  }

  broadcastLobby() {
    this.ordered().forEach(([conn], you) => {
      conn.send(JSON.stringify({
        t: 'lobby', v: PROTOCOL_VERSION, seats: this.seats, players: this.peers.size, you, settings: this.settings,
      }));
    });
  }
}
