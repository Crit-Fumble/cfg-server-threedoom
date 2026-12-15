# Contributing to cfg-server-threedoom

This repo is a container around three-doom: a `Dockerfile`, the relay and static server in `server/`, the lobby and
co-op files the page gains in `client/`, and the changes to upstream files in `patches/`. **Docker is the only
prerequisite** to build and run it; the unit tests need Node 22 or newer.

## Build and run locally

```bash
docker build -t cfg-server-threedoom:local .
docker run --rm -p 8080:8080 cfg-server-threedoom:local
```

## Tests

- `npm ci && npm test`: the relay's rules with fake connections (`test/relay.test.js`), and the HTTP server and
  WebSocket over real sockets (`test/app.test.js`).
- `test/boot.sh`: builds the image and boots it as an unknown uid on a read-only root; checks that malformed settings
  are refused, that three.js and the WAD are served with the bytes their pins give and nothing else is, that two
  players can meet, start and pass a tic and that one who drops can take their seat back, that the page's `d_net.js`
  and `i_net.js` keep lockstep's rules and replay a game they rejoin (`test/d_net.image.mjs` and
  `test/d_net.rejoin.image.mjs`, run in the image's node against the modules it serves), and that `docker stop` exits
  0. CI runs both before every publish.
- `test/coop.mjs` and `test/rejoin.mjs`: play co-op in headless Chromium against a running server. In `coop.mjs`,
  browsers meet in the lobby and start, each reaches the level as its own player, they move, one tab is hidden and the
  game goes on, player 1 pauses and every machine's game is compared field by field, and the last player quits. In
  `rejoin.mjs`, two players wander, and player 2's page closes at the first mark (seconds into the game) and reloads at
  the second; each time player 1 plays on, player 2 rejoins and catches up (the time it takes is printed), and both
  games are compared at a pause. They need Playwright and its Chromium:

  ```bash
  docker run -d --name threedoom-a -p 8080:8080 cfg-server-threedoom:local
  docker run -d --name threedoom-b -p 8081:8080 -e THREEDOOM_SEATS=1 cfg-server-threedoom:local
  PLAYWRIGHT_FROM=/a/dir/with/playwright node test/coop.mjs --url http://127.0.0.1:8080/ --players 2 \
    --solo-url http://127.0.0.1:8081/ --out shots
  docker restart threedoom-a
  PLAYWRIGHT_FROM=/a/dir/with/playwright node test/rejoin.mjs --url http://127.0.0.1:8080/ --marks 20,40 --out shots
  docker rm -f threedoom-a threedoom-b
  ```

  Run them after any change to `client/` or `patches/`; give `coop.mjs` `--players 4` too. On a machine without a GPU
  each headless Chromium draws in software, and four of them can hold the game below full speed: lockstep runs at the
  pace of the slowest. Restart the server between runs: a game whose pages all closed waits two minutes for a player
  to come back before the lobby opens again.

## Changing three-doom

Upstream is fetched at build time, never vendored. A change to one of its files is a patch in `patches/`, made against
the pinned commit and applied in one `git apply`; a new file is in `client/src/`. Every file changed or added carries a
notice at its top saying Crit Fumble Gaming, LLC changed it and when (GPL v2, section 2a), and `client/credits.html`
lists it. To change a patch:

```bash
git clone https://github.com/mrdoob/three-doom /tmp/three-doom && cd /tmp/three-doom
git checkout <THREE_DOOM_COMMIT> && git apply /path/to/this/repo/patches/*.patch
# edit, then for each changed file:
git diff -- src/d_main.js > /path/to/this/repo/patches/d_main.js.patch
```

## Moving a pin

Each moves with what depends on it, in the same change:

- **three-doom:** `THREE_DOOM_COMMIT` in the `Dockerfile`. The build fails if a patch no longer applies. Check
  upstream's `index.html` still names the three.js version `THREE_VERSION` does, and run `test/coop.mjs`.
- **three.js:** `THREE_VERSION` and the tarball's sha256 in the `Dockerfile`, the sha256 of `build/three.module.js` in
  `test/probe.mjs`, and the version in `client/credits.html` (the build checks it).
- **Freedoom:** `FREEDOOM_VERSION`, the zip's sha256 and `freedoom1.wad`'s sha256 in the `Dockerfile`, the WAD's
  sha256 in `test/probe.mjs`, and the version in `client/credits.html` (the build checks it).
- **The node base image:** its digest in the `Dockerfile`.

## Commit messages and PRs

Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat`, `fix`, `chore`, `docs`, `ci`, `build`).
Fork, branch from `next` (the release-candidate branch; `main` is released truth and only ever fast-forwarded to),
describe how you tested, and explain the *why* in the PR description.

## License

Contributions are accepted under [GPL-2.0-only](LICENSE). Never commit upstream's sources, a WAD, or any of id
Software's game data.
