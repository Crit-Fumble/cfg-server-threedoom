// The page's lobby: joins the room on this server's relay, lets the first player pick the map and skill and start,
// then boots three-doom with the relay's settings and says who a co-op game is waiting for.
//
// Written by Crit Fumble Gaming, LLC on 2026-12-14 for three-doom, under its license, the GNU GPL v2: see /COPYING.

import { I_NetAttach } from '../src/i_net.js';
import { set_myargv } from '../src/m_argv.js';
import { I_ShowStartupError } from '../src/i_startup_error.js';

const PROTOCOL_VERSION = 1;
const IWAD = 'freedoom1.wad';
/** Each player's color in the game, by player number. */
const COLORS = ['green', 'indigo', 'brown', 'red'];
const SKILLS = new Map([[1, '1: easiest'], [2, '2: easy'], [3, '3: normal'], [4, '4: hard'], [5, '5: nightmare, monsters return']]);
const MAPS = [1, 2, 3, 4].flatMap((e) => [1, 2, 3, 4, 5, 6, 7, 8, 9].map((m) => `E${e}M${m}`));
const RETRY_MS = 5000;
/** How long the game may wait on another player before the page says so. */
const STALL_NOTICE_MS = 750;
const CLOSED = new Map([
  [4000, ['The server refused a message from this page. Reload the page to rejoin.', false]],
  [4001, ['A game is running on this server. A new one can start once its players have all left: '
    + 'this page keeps checking.', true]],
  [4002, ['Every seat on this server is taken. This page keeps checking for a free one.', true]],
  [4003, ['This page sent the server too many messages. Reload the page to rejoin.', false]],
  [4004, ['This page\'s connection could not keep up with the game. Reload the page to rejoin.', false]],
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
const players = h('ol', { id: 'cfg-lobby-players', 'aria-label': 'Players' });
const mapSelect = h('select', { id: 'cfg-lobby-map' }, ...MAPS.map((m) => h('option', { value: m, text: m })));
const skillSelect = h('select', { id: 'cfg-lobby-skill' },
  ...[...SKILLS].map(([value, name]) => h('option', { value, text: name })));
const startButton = h('button', { type: 'submit', text: 'Start' });
const form = h('form', { id: 'cfg-lobby-form', hidden: true },
  h('label', { for: 'cfg-lobby-map', text: 'Map' }), mapSelect,
  h('label', { for: 'cfg-lobby-skill', text: 'Skill' }), skillSelect,
  startButton);
const settings = h('p', { id: 'cfg-lobby-settings', hidden: true });

lobby.append(
  h('h1', { id: 'cfg-lobby-title', text: 'three-doom' }),
  summary,
  status,
  players,
  form,
  settings,
  h('p', {
    class: 'cfg-lobby-note',
    text: 'Co-op runs in lockstep: every player\'s game moves at the pace of the slowest player\'s computer and '
      + 'connection, so it suits a few friends, not a crowd of strangers. Nobody joins a game once it has started, '
      + 'and a player who drops out cannot rejoin it. When everyone has left, the server is ready for a new game.',
  }),
  h('p', { class: 'cfg-lobby-note' },
    h('a', { href: './credits.html', target: '_blank', rel: 'noopener', text: 'Credits and licenses' })),
);

let socket = null;
let started = false;

function send(msg) {
  if (socket !== null && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}

function renderLobby(msg) {
  if (msg.v !== PROTOCOL_VERSION) {
    status.textContent = 'This page is older than the server. Reload it.';
    return;
  }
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
  startButton.disabled = false;
  startButton.textContent = msg.players > 1 ? `Start with ${msg.players} players` : msg.seats === 1 ? 'Play' : 'Start alone';
  settings.hidden = leader;
  settings.textContent = `${msg.settings.map}, skill ${SKILLS.get(msg.settings.skill)}. Player 1 picks the map and `
    + 'skill and starts the game.';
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

function names(list) {
  const each = list.map((p) => `player ${p + 1} (${COLORS[p]})`);
  return each.length < 2 ? each.join('') : `${each.slice(0, -1).join(', ')} and ${each.at(-1)}`;
}

function showNetStatus(D_NetStatus) {
  const s = D_NetStatus();
  let text = '';
  if (s.broken !== null) text = `This game cannot go on: ${s.broken}. Reload the page.`;
  else if (s.lost) text = 'The connection to the server is lost, and this game cannot go on. Reload the page.';
  else if (s.outOfStep !== null) {
    text = `This game fell out of step with player ${s.outOfStep.player + 1}'s at tic ${s.outOfStep.tic}: `
      + 'from there on, each of you may see a different game.';
  } else if (s.stalledMs > STALL_NOTICE_MS && s.waitingFor.length > 0) {
    text = `Waiting for ${names(s.waitingFor)}: the game runs at the pace of the slowest player.`;
  }
  if (netStatus.textContent !== text) netStatus.textContent = text;
  netStatus.hidden = text === '';
}

async function begin(start) {
  started = true;
  lobby.hidden = true;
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
    else if (msg.t === 'start' && msg.v === PROTOCOL_VERSION) void begin(msg);
  };
  socket.onclose = (event) => {
    if (started) return;
    form.hidden = true;
    settings.hidden = true;
    players.replaceChildren();
    const [text, retry] = CLOSED.get(event.code) ?? ['The server cannot be reached. This page keeps trying.', true];
    status.textContent = text;
    if (retry) setTimeout(connect, RETRY_MS);
  };
}

connect();
