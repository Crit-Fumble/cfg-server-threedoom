// Plays a co-op game in headless Chromium against a running server, and a solo game against a one-seat one:
//   - N browsers meet in the lobby, player 1 starts, and every one of them reaches the level as its own player;
//   - each moves and turns, then player 1 pauses: every machine stops at the same tic, and their games are compared
//     field by field (every player's position, angle and health, the random number index, the level time);
//   - the last player quits, and the others are told and play on;
//   - alone on a one-seat server, Play starts a single-player game.
// It saves screenshots to the output directory. Needs Playwright with its Chromium; nothing else.
//
//   node test/coop.mjs --url http://127.0.0.1:8080/ [--players 2] [--solo-url http://127.0.0.1:8081/] [--out shots]
//   PLAYWRIGHT_FROM=/path/with/node_modules node test/coop.mjs ...   (where to resolve playwright from)

import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://127.0.0.1:8080/' },
    players: { type: 'string', default: '2' },
    'solo-url': { type: 'string' },
    out: { type: 'string', default: 'shots' },
  },
});
const PLAYERS = Number(args.players);
const OUT = resolve(args.out);
mkdirSync(OUT, { recursive: true });

const require = createRequire(join(resolve(process.env.PLAYWRIGHT_FROM ?? '.'), 'package.json'));
const { chromium } = require('playwright');

const GS_LEVEL = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function check(ok, what) {
  if (!ok) throw new Error(`FAIL: ${what}`);
  console.log(`ok - ${what}`);
}

/** The live game's state, read from its own modules. */
function state(page) {
  return page.evaluate(async () => {
    const ds = await import('/src/doomstat.js');
    const net = await import('/src/d_net.js');
    const rnd = await import('/src/m_random.js');
    const s = net.D_NetStatus();
    return {
      gamestate: ds.gamestate,
      gametic: ds.gametic,
      leveltime: ds.leveltime,
      paused: ds.paused,
      netgame: ds.netgame,
      consoleplayer: ds.consoleplayer,
      prndindex: rnd._get_prndindex(),
      ingame: ds.playeringame.slice(0, 4),
      players: ds.players.slice(0, 4).map((p, i) => (ds.playeringame[i] && p?.mo
        ? { x: p.mo.x, y: p.mo.y, z: p.mo.z, angle: p.mo.angle, health: p.health }
        : null)),
      net: { outOfStep: s.outOfStep, broken: s.broken, lost: s.lost, numplayers: s.numplayers },
    };
  });
}

async function until(page, predicate, what, ms = 60_000) {
  const started = Date.now();
  for (;;) {
    const s = await state(page);
    if (predicate(s)) return s;
    if (Date.now() - started > ms) throw new Error(`FAIL: timed out waiting for ${what}: ${JSON.stringify(s)}`);
    await sleep(250);
  }
}

async function hold(page, key, ms) {
  await page.keyboard.down(key);
  await sleep(ms);
  await page.keyboard.up(key);
}

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
});
const errors = [];

async function open(url) {
  const context = await browser.newContext({ viewport: { width: 960, height: 600 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  return page;
}

try {
  const pages = [];
  for (let i = 0; i < PLAYERS; i++) {
    pages.push(await open(args.url));
    await pages[0].getByText(`${i + 1} of 4 players here.`).waitFor();
  }
  await pages.at(-1).getByText(`${PLAYERS} of 4 players here.`).waitFor();
  await pages[0].selectOption('#cfg-lobby-skill', '2');
  await pages.at(-1).getByText('skill 2: easy').waitFor();
  await pages[0].screenshot({ path: join(OUT, 'lobby-player1.png') });
  await pages.at(-1).screenshot({ path: join(OUT, `lobby-player${PLAYERS}.png`) });
  check(await pages.at(-1).locator('#cfg-lobby-form').isHidden(), 'only player 1 gets the start form');

  await pages[0].getByRole('button', { name: `Start with ${PLAYERS} players` }).click();
  const inLevel = await Promise.all(pages.map((page) => until(page, (s) => s.gamestate === GS_LEVEL && s.gametic > 70, 'the level')));
  inLevel.forEach((s, i) => {
    check(s.netgame && s.consoleplayer === i && s.net.numplayers === PLAYERS, `browser ${i + 1} plays as player ${i + 1} of ${PLAYERS}`);
    check(s.players.slice(0, PLAYERS).every((p) => p !== null), `browser ${i + 1} sees all ${PLAYERS} players in the level`);
  });

  const moves = [['KeyW', 1500], ['ArrowLeft', 600], ['KeyD', 800], ['ArrowRight', 400], ['KeyS', 700]];
  await Promise.all(pages.map(async (page, i) => {
    for (const [key, ms] of moves.slice(i % 2, i % 2 + 4)) await hold(page, key, ms);
  }));
  await sleep(1000);

  const visibleFrom = await state(pages[0]);
  await hold(pages[0], 'KeyW', 2000);
  const visible = (await state(pages[0])).gametic - visibleFrom.gametic;
  console.log(`# with every tab visible, the game ran ${visible} tics in 2 s (35 a second is full speed)`);

  // A hidden tab gets no animation frames. Its share of the game runs from the packets it receives, so it holds
  // nobody up. A headless page cannot be hidden, so the last page is told it is, and its frames are held back.
  await pages.at(-1).evaluate(() => {
    window.heldFrames = [];
    window.realRequestAnimationFrame = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => window.heldFrames.push(callback);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const hiddenFrom = await state(pages[0]);
  await hold(pages[0], 'KeyW', 2000);
  const hiddenTo = await state(pages[0]);
  const hidden = hiddenTo.gametic - hiddenFrom.gametic;
  check(hidden >= visible * 0.75, `with player ${PLAYERS}'s tab hidden, the game ran ${hidden} tics in 2 s`);
  await pages.at(-1).evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
    window.requestAnimationFrame = window.realRequestAnimationFrame;
    for (const callback of window.heldFrames) window.requestAnimationFrame(callback);
  });

  await pages[0].keyboard.press('Pause');
  const paused = await Promise.all(pages.map((page) => until(page, (s) => s.paused, 'the pause')));
  await sleep(1000);
  const snapshots = await Promise.all(pages.map(state));
  const compared = (s) => JSON.stringify({ players: s.players, prndindex: s.prndindex, leveltime: s.leveltime });
  check(paused.length === PLAYERS && snapshots.every((s) => compared(s) === compared(snapshots[0])),
    `paused, every machine holds the same game: ${compared(snapshots[0])}`);
  const start = inLevel[0].players[0];
  check(snapshots[0].players[0].x !== start.x || snapshots[0].players[0].y !== start.y, 'player 1 moved');
  check(snapshots.every((s) => s.net.outOfStep === null && s.net.broken === null), 'no machine fell out of step');
  for (const [i, page] of pages.entries()) await page.screenshot({ path: join(OUT, `coop-player${i + 1}.png`) });

  await pages[0].keyboard.press('Pause');
  await Promise.all(pages.map((page) => until(page, (s) => !s.paused, 'the unpause')));
  // Quit from the game's menu ends in D_QuitNetGame: the relay tells the others this player has left for good.
  const leaving = pages.pop();
  await leaving.evaluate(async () => (await import('/src/d_net.js')).D_QuitNetGame());
  await leaving.context().close();
  const after = await until(pages[0], (s) => s.ingame[PLAYERS - 1] === false, `player ${PLAYERS} leaving`);
  // The HUD shows "Player N left the game" for four seconds and then clears the message, so the picture is the proof.
  await pages[0].screenshot({ path: join(OUT, `coop-player${PLAYERS}-left.png`) });
  check(true, `player ${PLAYERS} is out of every other machine's game`);
  const later = await until(pages[0], (s) => s.gametic > after.gametic + 70, 'the game going on');
  check(later.net.outOfStep === null && later.net.broken === null, 'the others play on, in step');
  for (const page of pages) await page.context().close();

  if (args['solo-url']) {
    const solo = await open(args['solo-url']);
    await solo.getByText('This server has one seat: a solo game.').waitFor();
    await solo.screenshot({ path: join(OUT, 'solo-lobby.png') });
    await solo.getByRole('button', { name: 'Play' }).click();
    const s = await until(solo, (x) => x.gamestate === GS_LEVEL && x.gametic > 70, 'the solo level');
    check(!s.netgame && s.consoleplayer === 0, 'a one-seat server plays a single-player game');
    await hold(solo, 'KeyW', 1200);
    await solo.screenshot({ path: join(OUT, 'solo.png') });
  }
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`);
  console.log('PASS');
} finally {
  await browser.close();
}
