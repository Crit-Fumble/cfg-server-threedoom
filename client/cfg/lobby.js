// The page's lobby: joins the room on this server's relay, lets the first player pick the map and skill and start,
// then boots three-doom with the relay's settings and says who a co-op game is waiting for. During a game, it offers
// a browser that held a seat the chance to take it back, and shows the replay of the game so far while it catches up.
//
// Written by Crit Fumble Gaming, LLC on 2026-12-14 for three-doom, under its license, the GNU GPL v2: see /COPYING.

import { I_NetAttach } from '../src/i_net.js';
import { set_myargv } from '../src/m_argv.js';
import { I_ShowStartupError } from '../src/i_startup_error.js';

const PROTOCOL_VERSION = 2;
const IWAD = 'freedoom1.wad';
/** Each player's color in the game, by player number. */
const COLORS = ['green', 'indigo', 'brown', 'red'];
const SKILLS = new Map([[1, '1: easiest'], [2, '2: easy'], [3, '3: normal'], [4, '4: hard'], [5, '5: nightmare, monsters return']]);
const MAPS = [1, 2, 3, 4].flatMap((e) => [1, 2, 3, 4, 5, 6, 7, 8, 9].map((m) => `E${e}M${m}`));
const RETRY_MS = 5000;
/** How long the game may wait on another player before the page says so. */
const STALL_NOTICE_MS = 750;
/** Where this browser keeps its seat in a running game: the tab's own storage first, then the browser's. */
const SEAT_KEY = 'cfg-threedoom-seat';
const CLOSED = new Map([
  [4000, ['The server refused a message from this page. Reload the page.', false]],
  [4001, ['A game is running on this server, and a new player cannot join it. A new one can start once its players have '
    + 'all left: this page keeps checking.', true]],
  [4002, ['Every seat on this server is taken. This page keeps checking for a free one.', true]],
  [4003, ['This page sent the server too many messages. Reload the page.', false]],
  [4004, ['This page\'s connection could not keep up with the game. Reload the page.', false]],
  [4005, ['The server would not hand that seat to this page: it is taken, or this page\'s key to it is out of date. '
    + 'This page keeps checking.', true]],
]);

const lobby = document.getElementById('cfg-lobby');
const netStatus = document.getElementById('cfg-net-status');

/** An element with attributes and children; text goes in as text, never as markup. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (name === 'text') el.textContent = value;
    else if (value === true) el.setAttribute(name, '');
    else if (value !== false) el.setAttribute(name, String(value));
  }
  el.append(...children);
  return el;
}

const summary = h('p', { id: 'cfg-lobby-summary' });
const status = h('p', { id: 'cfg-lobby-status', role: 'status', 'aria-live': 'polite', text: 'Connecting to the server…' });
const progress = h('progress', { id: 'cfg-lobby-progress', max: 100, value: 0, 'aria-label': 'Catching up', hidden: true });
const players = h('ol', { id: 'cfg-lobby-players', 'aria-label': 'Players' });
const mapSelect = h('select', { id: 'cfg-lobby-map' }, ...MAPS.map((m) => h('option', { value: m, text: m })));
const skillSelect = h('select', { id: 'cfg-lobby-skill' },
  ...[...SKILLS].map(([value, name]) => h('option', { value, text: name })));
const startButton = h('button', { type: 'submit', text: 'Start' });
const form = h('form', { id: 'cfg-lobby-form', hidden: true },
  h('label', { for: 'cfg-lobby-map', text: 'Map' }), mapSelect,
  h('label', { for: 'cfg-lobby-skill', text: 'Skill' }), skillSelect,
  startButton);
const rejoinButton = h('button', { id: 'cfg-lobby-rejoin', type: 'button', hidden: true });
const settings = h('p', { id: 'cfg-lobby-settings', hidden: true });
const reloadButton = h('button', { type: 'button', text: 'Reload' });
reloadButton.addEventListener('click', () => location.reload());

lobby.append(
  h('h1', { id: 'cfg-lobby-title', text: 'three-doom' }),
  summary,
  status,
  progress,
  players,
  form,
  rejoinButton,
  settings,
  h('p', {
    class: 'cfg-lobby-note',
    text: 'Co-op runs in lockstep: every player\'s game moves at the pace of the slowest player\'s computer and '
      + 'connection, so it suits a few friends, not a crowd of strangers. Nobody new joins a game once it has started, '
      + 'but a player whose page closes or loses its connection can rejoin their seat from the same browser while the '
      + 'game runs. When everyone has left, the server is ready for a new game.',
  }),
  h('p', { class: 'cfg-lobby-note' },
    h('a', { href: './credits.html', target: '_blank', rel: 'noopener', text: 'Credits and licenses' })),
);

let socket = null;
let started = false;
/** The seat this page may claim back in the running game. */
let claim = null;

function send(msg) {
  if (socket !== null && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}

/** This browser's seat in the game `game`, preferring one the server says is waiting for its player. */
function readSeat(game, absent) {
  const seats = [];
  for (const store of ['sessionStorage', 'localStorage']) {
    try {
      const seat = JSON.parse(window[store].getItem(SEAT_KEY));
      if (seat?.game === game && Number.isInteger(seat.player) && typeof seat.token === 'string') seats.push(seat);
    } catch {
      // Storage may be switched off: then no seat can be taken back.
    }
  }
  return seats.find((s) => absent.includes(s.player)) ?? seats[0] ?? null;
}

/** Keeps this browser's seat, or forgets it with null. */
function writeSeat(seat) {
  for (const store of ['sessionStorage', 'localStorage']) {
    try {
      if (seat === null) window[store].removeItem(SEAT_KEY);
      else window[store].setItem(SEAT_KEY, JSON.stringify(seat));
    } catch {
      // As above.
    }
  }
}

function versionMismatch(msg) {
  if (msg.v === PROTOCOL_VERSION) return false;
  status.textContent = 'This page is older than the server. Reload it.';
  return true;
}

function renderLobby(msg) {
  if (versionMismatch(msg)) return;
  writeSeat(null);
  const leader = msg.you === 0;
  summary.textContent = msg.seats === 1
    ? 'This server has one seat: a solo game.'
    : `Co-op for up to ${msg.seats} players on this server.`;
  status.textContent = msg.seats === 1 ? 'Ready.' : `${msg.players} of ${msg.seats} players here.`;
  players.replaceChildren(...Array.from({ length: msg.players }, (_, i) => h('li', {
    text: `Player ${i + 1} (${COLORS[i]})${i === msg.you ? ': you' : ''}`,
  })));
  players.hidden = msg.seats === 1;
  mapSelect.value = msg.settings.map;
  skillSelect.value = String(msg.settings.skill);
  form.hidden = !leader;
  rejoinButton.hidden = true;
  startButton.disabled = false;
  startButton.textContent = msg.players > 1 ? `Start with ${msg.players} players` : msg.seats === 1 ? 'Play' : 'Start alone';
  settings.hidden = leader;
  settings.textContent = `${msg.settings.map}, skill ${SKILLS.get(msg.settings.skill)}. Player 1 picks the map and `
    + 'skill and starts the game.';
}

/** A game is running. A page whose browser held a seat in it waits here to claim it; any other checks back later. */
function renderBusy(msg) {
  if (versionMismatch(msg)) return;
  summary.textContent = `A co-op game for ${msg.players} players is running on this server.`;
  players.replaceChildren();
  form.hidden = true;
  settings.hidden = true;
  const seat = readSeat(msg.game, msg.absent);
  claim = seat !== null && msg.absent.includes(seat.player) ? seat : null;
  rejoinButton.hidden = claim === null;
  if (claim !== null) {
    rejoinButton.disabled = false;
    rejoinButton.textContent = `Rejoin as Player ${claim.player + 1}`;
    status.textContent = `Your seat in this game, player ${claim.player + 1} (${COLORS[claim.player]}), is waiting for you.`;
  } else if (seat !== null) {
    status.textContent = `Your seat in this game, player ${seat.player + 1}, is still connected: from another page, or `
      + 'over a connection the server has not yet seen drop. This page offers it back once the server lets it go.';
  } else {
    status.textContent = 'It is in progress and full: a new player cannot join it. A new game can start once its players '
      + 'have all left: this page keeps checking.';
    socket.close(1000, 'nothing to claim');
  }
}

function changeSettings() {
  send({ t: 'settings', skill: Number(skillSelect.value), map: mapSelect.value });
}

mapSelect.addEventListener('change', changeSettings);
skillSelect.addEventListener('change', changeSettings);
form.addEventListener('submit', (event) => {
  event.preventDefault();
  startButton.disabled = true;
  send({ t: 'start' });
});
rejoinButton.addEventListener('click', () => {
  if (claim === null) return;
  rejoinButton.disabled = true;
  status.textContent = 'Taking your seat back…';
  send({ t: 'rejoin', player: claim.player, token: claim.token });
});

function names(list) {
  const each = list.map((p) => `player ${p + 1} (${COLORS[p]})`);
  return each.length < 2 ? each.join('') : `${each.slice(0, -1).join(', ')} and ${each.at(-1)}`;
}

let shownStatus = '';
let shownStep = -1;

function showNetStatus(D_NetStatus) {
  const s = D_NetStatus();
  if (s.catchingUp !== null && s.broken === null && !s.lost) {
    const percent = s.catchingUp.of === 0 ? 0 : Math.floor((100 * s.catchingUp.tic) / s.catchingUp.of);
    progress.value = percent;
    if (Math.floor(percent / 10) !== shownStep) {
      shownStep = Math.floor(percent / 10);
      status.textContent = `Catching up with the game: ${shownStep * 10}%. This page replays it without drawing, then `
        + 'hands you your seat.';
    }
    return;
  }
  lobby.hidden = true;
  let text = '';
  let reload = false;
  if (s.broken !== null) {
    text = `This game cannot go on here: ${s.broken}. Reload the page to rejoin your seat.`;
    reload = true;
  } else if (s.lost) {
    text = 'The connection to the server is lost. Reload the page to rejoin your seat.';
    reload = true;
  } else if (s.outOfStep !== null) {
    text = `This game fell out of step with player ${s.outOfStep.player + 1}'s at tic ${s.outOfStep.tic}: `
      + 'from there on, each of you may see a different game.';
  } else if (s.stalledMs > STALL_NOTICE_MS && s.waitingFor.length > 0) {
    text = `Waiting for ${names(s.waitingFor)}: the game runs at the pace of the slowest player.`;
  } else if (s.absent.length > 0) {
    const who = names(s.absent);
    text = `${who[0].toUpperCase()}${who.slice(1)} dropped out and can rejoin: until then, the marine stands still.`;
  }
  if (text === shownStatus) return;
  shownStatus = text;
  netStatus.replaceChildren(text, ...(reload ? [' ', reloadButton] : []));
  netStatus.hidden = text === '';
}

async function begin(start) {
  started = true;
  const rejoining = start.t === 'rejoined';
  if (rejoining) {
    summary.textContent = `Rejoining as player ${start.player + 1} (${COLORS[start.player]}).`;
    status.textContent = 'Loading the game…';
    rejoinButton.hidden = true;
    progress.hidden = false;
  } else {
    lobby.hidden = true;
  }
  if (start.token !== null) writeSeat({ game: start.game, player: start.player, token: start.token });
  else writeSeat(null);
  I_NetAttach(socket, start);
  set_myargv(['', '-iwad', IWAD, '-skill', String(start.skill), '-warp', String(start.episode), String(start.map)]);
  try {
    const [{ D_DoomMain }, { D_NetStatus }] = await Promise.all([import('../src/d_main.js'), import('../src/d_net.js')]);
    if (start.players > 1) setInterval(() => showNetStatus(D_NetStatus), 250);
    await D_DoomMain();
  } catch (error) {
    console.error('three-doom startup failed:', error);
    I_ShowStartupError(error);
  }
}

function connect() {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(`${scheme}://${location.host}/ws`);
  socket.binaryType = 'arraybuffer';
  socket.onmessage = (event) => {
    if (typeof event.data !== 'string') return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.t === 'lobby') renderLobby(msg);
    else if (msg.t === 'busy') renderBusy(msg);
    else if ((msg.t === 'start' || msg.t === 'rejoined') && msg.v === PROTOCOL_VERSION) void begin(msg);
  };
  socket.onclose = (event) => {
    if (started) return;
    form.hidden = true;
    settings.hidden = true;
    players.replaceChildren();
    if (event.code === 4005) writeSeat(null);
    if (event.code === 1000) {
      setTimeout(connect, RETRY_MS);
      return;
    }
    rejoinButton.hidden = true;
    const [text, retry] = CLOSED.get(event.code) ?? ['The server cannot be reached. This page keeps trying.', true];
    status.textContent = text;
    if (retry) setTimeout(connect, RETRY_MS);
  };
}

connect();
