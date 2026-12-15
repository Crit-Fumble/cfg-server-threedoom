# cfg-server-threedoom

A container image of [three-doom](https://github.com/mrdoob/three-doom), a three.js port of the linuxdoom-1.10 source
that runs in the browser, playing [Freedoom](https://freedoom.github.io/), with the relay its co-op games run through.
One container is one server is one room: up to four players, on one port, nothing to install in the browser.

It runs on its own, with no account anywhere:

```sh
docker build -t cfg-server-threedoom:local .
docker run --rm -p 8080:8080 cfg-server-threedoom:local
```

Open <http://localhost:8080/>. To play co-op, open the same address in up to four browsers, on this machine or on others
on your network (`http://<this machine's address>:8080/`). Alone, press **Start alone**, or run a one-seat server with
`-e THREEDOOM_SEATS=1`.

## Playing

The page opens on the lobby. Each browser that opens it takes a seat and a player number, in the order they arrive.
Player 1 picks the map and the skill and starts the game; every player then starts that map together. A game with one
player is a single-player game, with the game's own menu, saves and pause.

- **Co-op runs in lockstep.** Every machine runs the whole game from every player's input, and runs each moment only
  once every player's input for it has arrived. The game therefore moves at the pace of the slowest player's computer
  and connection: fine for a few friends, poor for strangers on slow links. The page says so, and says who it is
  waiting for when it waits.
- **A player who drops can rejoin; nobody new joins.** A player whose page closes, reloads or loses its connection has
  dropped: their marine stays in the game, standing still, and nobody waits on it. Opening the page again in the same
  browser offers **Rejoin as Player N**: the page replays the game from its first tic, silently and without drawing it,
  until it has caught up, then hands the player back their seat. A game keeps what it needs for that for two hours of
  play, or `THREEDOOM_REJOIN_HOURS`; past that, a player who drops has left. A browser that never held a seat is told the game is in progress and
  full.
- **A player who quits from the game's menu leaves for good**: every other machine drops that player at the same moment
  and plays on. When every player has quit, or nobody has been connected for two minutes, the server is a lobby again.
- A hidden tab keeps its player in the game: the packets it receives run its share of the game.
- Controls are three-doom's: WASD or the arrow keys to move, Ctrl or the mouse to fire, Space to use, the number keys for
  weapons, Esc for the menu. Click the game to capture the mouse.

## Settings

| env | default | |
|---|---|---|
| `THREEDOOM_SEATS` | `4` | players per game, 1 to 4 |
| `THREEDOOM_MAP` | `E1M1` | the lobby's first map, `E1M1` to `E4M9`; player 1 may change it |
| `THREEDOOM_SKILL` | `3` | the lobby's first skill, 1 to 5; player 1 may change it |
| `THREEDOOM_REJOIN_HOURS` | `2` | hours of play a game keeps for players who rejoin, 1 to 8 |
| `THREEDOOM_FRAME_ANCESTORS` | `'self'` | who may show the page in a frame: CSP `frame-ancestors` sources |

`THREEDOOM_FRAME_ANCESTORS` takes up to 8 sources, space-separated, each `'self'` or a lowercase `https://` origin whose
host may start with `*.`. Anything else in any setting stops the container at once with exit 1.

## Endpoints

Port 8080 serves the page at `/`, the relay's WebSocket at `/ws` and the room's state at `/health`
(`{"status":"ok","state":"lobby","players":0,"seats":4}`), which the health check reads.

The server writes nothing: the root filesystem can be mounted read-only, with no writable mount at all. It logs what the
room does (a game started, a player dropped or rejoined) and never an address or a seat token. On SIGTERM it closes
every connection and exits 0.

## Before putting it on the internet

**It has no sign-in.** Anyone who can reach the port can take a seat. Run it on your own machine or network, or put a
proxy in front that decides who gets in. It serves plain HTTP; a proxy in front provides TLS, and the page then opens
its socket over `wss://`. The proxy must pass the `Host` header through: the relay takes a socket only from a page
whose origin names that host.

What the relay allows, whoever reaches it:

- up to `THREEDOOM_SEATS` connections in the lobby, never more than four; one more is refused. While a game runs, up to
  eight more may wait on it to claim a seat back; a page with no seat to claim closes its own;
- WebSocket messages of at most 1 KB, from the page's own origin, at most 70 game frames and 5 control frames a second
  per connection, with a short burst allowance;
- game frames only in the shape the game sends (a player's input for a run of 1 to 12 tics, following the last run that
  player sent, and never further ahead of the slowest player than a game can be), passed only to the other players of
  the same game, with the sender's player number set by the relay;
- in the lobby, two control messages from player 1: pick the map and skill, and start. During a game: a claim to a
  seat, from a connection not playing; a rejoining player's word that it has caught up; and a quit.

Each co-op player gets a seat token at the start: 16 random bytes, kept in the browser's storage. It claims back only
that seat in that game, only while the seat is empty, and only once: each rejoin gives a new one. A wrong token is
refused, and closes the connection that offered it. So that a player can rejoin, the relay keeps every player's input
from the game's start, 8 bytes a player a tic: about 1 MB a player an hour, and never more than `THREEDOOM_REJOIN_HOURS` of play (two by default).

A malformed message is dropped and closes the connection that sent it, and its player has left. The relay writes every
text message it sends; from one player to another it passes only game frames. A connection that stops answering pings,
or cannot keep up with the game, is closed, and its seat waits for its player.

## What it carries

| served | from | license |
|---|---|---|
| `index.html`, `src/` | three-doom at the commit `THREE_DOOM_COMMIT` names, with `patches/` applied and `client/src/` added | GNU GPL v2 |
| `cfg/`, `credits.html` | this repository's `client/` | GNU GPL v2 |
| `vendor/three/` | three.js from npm, checked by sha256 | MIT |
| `freedoom1.wad`, `freedoom/` | Freedoom: Phase 1 from its release zip, checked by sha256 | BSD |
| `COPYING` | this repository's `LICENSE` | |

Upstream's own WAD is left out, and so are its tests. The browser asks no other site for anything: three.js comes from
the server, and the page's Content-Security-Policy allows only its own origin. `credits.html` names everything served,
each change made to three-doom, and where its source is.

The changes to three-doom, each marked with the date at the top of the file it changes:

- `src/i_net.js`, a single-player stub upstream, carries the game over the relay's WebSocket;
- `src/d_net.js`, new, runs a co-op game in lockstep: the part linuxdoom-1.10's `d_net.c` plays, which upstream does
  not port. Each player's input carries a consistency check, as vanilla's does, and the page says so if the machines
  ever fall out of step. A browser that rejoins replays every player's input from the start, as a demo plays: the
  game it reaches is exactly everyone else's, which a savegame would not give;
- `src/d_main.js` sets a co-op game up and runs its loop through `d_net.js`, drawing nothing while a rejoining browser
  catches up; `src/s_sound.js` plays no sound effects then; `src/i_system.js` tells the relay when a player quits;
  `src/m_cheat.js` ignores the level-change cheat in co-op, where it would change one machine's level only;
- `index.html` loads three.js from the server and opens with the lobby.

## Test

```sh
npm ci && npm test   # the relay and the HTTP server, with Node 22 or newer
test/boot.sh         # builds the image and checks it as it runs; Docker is the only prerequisite
```

`test/coop.mjs` and `test/rejoin.mjs` play co-op in headless Chromium against a running server; `CONTRIBUTING.md` says
how.

## License

This repository is GPL-2.0-only ([LICENSE](LICENSE)). The image it builds contains three-doom (GPL v2, © mrdoob and its
contributors, porting id Software's linuxdoom-1.10), Freedoom (BSD, © the Freedoom project), three.js (MIT, © the
three.js authors), `ws` (MIT), Node.js and Alpine Linux's base image with its `tini` package. None is vendored here.

Doom is a trademark of id Software. Neither this project nor Crit Fumble Gaming, LLC is affiliated with or endorsed by
id Software.
