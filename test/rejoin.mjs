// Plays a two-player co-op game in headless Chromium against a running server, and has player 2 drop out and rejoin:
//   - both players wander, fire and use at random; at each mark (seconds into the game), player 2's page goes, by
//     closing (the first mark, then every other) or by reloading (the rest);
//   - player 1 plays on alone, and player 2 stays in the game, standing still;
//   - player 2's page (a new one in the same browser after a close) offers the seat back, takes it, replays the game so
//     far and goes live; the time it took is printed;
//   - player 2 moves again, player 1 pauses, and every field of both games is compared;
//   - a browser that never held a seat is told the game is in progress and full.
// It saves screenshots to the output directory. Needs Playwright with its Chromium; nothing else.
//
//   node test/rejoin.mjs --url http://127.0.0.1:8080/ [--marks 20,40] [--out shots] [--viewport 960x600]
//   PLAYWRIGHT_FROM=/path/with/node_modules node test/rejoin.mjs ...   (where to resolve playwright from)

import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://127.0.0.1:8080/' },
    marks: { type: 'string', default: '20,40' },
    out: { type: 'string', default: 'shots' },
    viewport: { type: 'string', default: '960x600' },
  },
});
const MARKS = args.marks.split(',').map(Number);
const OUT = resolve(args.out);
const [WIDTH, HEIGHT] = args.viewport.split('x').map(Number);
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
      gamemap: ds.gamemap,
      paused: ds.paused,
      prndindex: rnd._get_prndindex(),
      ingame: ds.playeringame.slice(0, 2),
      players: ds.players.slice(0, 2).map((p) => (p?.mo
        ? { x: p.mo.x, y: p.mo.y, z: p.mo.z, angle: p.mo.angle, health: p.health, armor: p.armorpoints, kills: p.killcount }
        : null)),
      net: s,
    };
  });
}

async function until(page, predicate, what, ms = 120_000) {
  const started = Date.now();
  for (;;) {
    const s = await state(page).catch(() => null);
    if (s !== null && predicate(s)) return s;
    if (Date.now() - started > ms) throw new Error(`FAIL: timed out waiting for ${what}: ${JSON.stringify(s)}`);
    await sleep(100);
  }
}

/** A small seeded generator, so a run's wandering can be told apart from another's only by timing. */
function random(seed) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

const KEYS = ['KeyW', 'KeyW', 'KeyW', 'KeyS', 'KeyA', 'KeyD', 'ArrowLeft', 'ArrowRight', 'ControlLeft', 'Space'];

/** Holds random keys on `page` until `wander.stop` is set, or the page goes. */
function wander(page, seed) {
  const next = random(seed);
  const job = { stop: false };
  job.done = (async () => {
    while (!job.stop) {
      const key = KEYS[Math.floor(next() * KEYS.length)];
      try {
        await page.keyboard.down(key);
        await sleep(150 + Math.floor(next() * 700));
        await page.keyboard.up(key);
      } catch {
        return;
      }
    }
  })();
  return job;
}

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
});
const errors = [];
const watch = (page) => page.on('pageerror', (e) => errors.push(e.message));

async function open(context) {
  const page = await context.newPage();
  watch(page);
  await page.goto(args.url);
  return page;
}

/** Pauses from player 1, compares both machines' games field by field, screenshots both, and unpauses. */
async function compare(pages, name) {
  await pages[0].keyboard.press('Pause');
  await Promise.all(pages.map((page) => until(page, (s) => s.paused, 'the pause')));
  await sleep(1000);
  const [a, b] = await Promise.all(pages.map(state));
  const fields = (s) => JSON.stringify({ players: s.players, prndindex: s.prndindex, leveltime: s.leveltime, gamemap: s.gamemap });
  check(fields(a) === fields(b), `${name}: paused at tic ${a.gametic} and ${b.gametic}, both machines hold the same game: ${fields(a)}`);
  check(a.net.outOfStep === null && b.net.outOfStep === null && a.net.broken === null && b.net.broken === null,
    `${name}: neither machine fell out of step`);
  for (const [i, page] of pages.entries()) await page.screenshot({ path: join(OUT, `${name}-player${i + 1}.png`) });
  await pages[0].keyboard.press('Pause');
  await Promise.all(pages.map((page) => until(page, (s) => !s.paused, 'the unpause')));
}

try {
  const contexts = [0, 1].map(() => browser.newContext({ viewport: { width: WIDTH, height: HEIGHT } }));
  const [one, two] = await Promise.all(contexts);
  const pages = [await open(one)];
  await pages[0].getByText('1 of 4 players here.').waitFor();
  pages.push(await open(two));
  await pages[1].getByText('2 of 4 players here.').waitFor();
  await pages[0].selectOption('#cfg-lobby-skill', '2');
  await pages[1].getByText('skill 2: easy').waitFor();
  await pages[0].getByRole('button', { name: 'Start with 2 players' }).click();
  await Promise.all(pages.map((page) => until(page, (s) => s.gamestate === GS_LEVEL && s.gametic > 70, 'the level')));
  const startedAt = Date.now();
  check(true, 'two players are in the level');

  for (const [i, mark] of MARKS.entries()) {
    const how = i % 2 === 0 ? 'close' : 'reload';
    const jobs = pages.map((page, p) => wander(page, 7 + p + 31 * i));
    await sleep(Math.max(0, startedAt + mark * 1000 - Date.now()));
    jobs[1].stop = true;
    await jobs[1].done;

    const before = await state(pages[0]);
    if (how === 'close') {
      await pages[1].close();
      await until(pages[0], (s) => s.net.absent.includes(1), 'player 2 dropping out');
      await pages[0].screenshot({ path: join(OUT, `${how}-player1-alone.png`) });
      const alone = await state(pages[0]);
      await sleep(5000);
      const later = await state(pages[0]);
      check(later.gametic - alone.gametic >= 100, `with player 2 gone, player 1's game ran ${later.gametic - alone.gametic} tics in 5 s`);
      check(later.ingame[1] === true && later.players[1] !== null, 'player 2 is still in player 1\'s game, standing still');
      pages[1] = await open(two);
    } else {
      await pages[1].reload();
      await until(pages[0], (s) => s.net.absent.includes(1), 'player 2 dropping out');
      await sleep(2000);
    }

    const rejoin = pages[1].getByRole('button', { name: 'Rejoin as Player 2' });
    await rejoin.waitFor({ timeout: 60_000 });
    await pages[1].screenshot({ path: join(OUT, `${how}-player2-offer.png`) });
    const clicked = Date.now();
    await rejoin.click();
    const back = await until(pages[1], (s) => s.net.active && s.net.catchingUp === null && s.net.caughtUp !== null, 'the catch-up', 600_000);
    const wall = Date.now() - clicked;
    const { tic: tics, ms: replay } = back.net.caughtUp;
    console.log(`# ${how} after ${Math.round((Date.now() - startedAt) / 1000)} s of play: ${tics} tics caught up in ${(wall / 1000).toFixed(1)} s `
      + `from the click (${(replay / 1000).toFixed(1)} s of it replaying, ${Math.round(tics / (replay / 1000))} tics/s)`);
    check(back.gametic > before.gametic, `player 2 is back in the game at tic ${back.gametic}`);

    jobs[0].stop = true;
    await jobs[0].done;
    const p1 = await state(pages[0]);
    const startX = p1.players[1].x;
    const startY = p1.players[1].y;
    await pages[1].keyboard.down('KeyW');
    await sleep(1200);
    await pages[1].keyboard.up('KeyW');
    await pages[1].keyboard.down('ArrowLeft');
    await sleep(400);
    await pages[1].keyboard.up('ArrowLeft');
    await sleep(500);
    const moved = (await state(pages[0])).players[1];
    check(moved.x !== startX || moved.y !== startY || moved.angle !== p1.players[1].angle, 'player 2 moves again, on player 1\'s machine');
    await compare(pages, `after-${how}`);
  }

  const stranger = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT } });
  const page = await open(stranger);
  await page.getByText('a new player cannot join it').waitFor();
  check(await page.getByRole('button', { name: /Rejoin/ }).count() === 0, 'a browser that never held a seat is told the game is full, and offered none');
  await page.screenshot({ path: join(OUT, 'stranger.png') });
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`);
  console.log('PASS');
} finally {
  await browser.close();
}
