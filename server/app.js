// One HTTP server on one port: the page and its files, the relay's WebSocket at /ws, and /health.

import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { MAX_FRAME_BYTES } from './protocol.js';
import { Room, TICS_PER_HOUR } from './relay.js';
import { send, serveFile } from './static.js';

/** How often a connection must answer a ping. Browsers answer pings themselves, a hidden tab's included. */
export const PING_INTERVAL_MS = 10_000;

/** A request's path, or null for one that is not a plain absolute path. */
function pathOf(url) {
  if (typeof url !== 'string' || !url.startsWith('/') || url.length > 2048) return null;
  const end = url.search(/[?#]/);
  return end < 0 ? url : url.slice(0, end);
}

/** The page and its socket share an origin, so a WebSocket from a page on any other host is refused. */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function refuseUpgrade(socket, status, text) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/**
 * @param {object} o
 * @param {{seats: number, settings: object, rejoinHours: number, frameAncestors: string}} o.config
 * @param {{files: Map, scriptHashes: string[]}} o.site
 * @param {(line: string) => void} [o.log]
 */
export function createApp({ config, site, log = () => {} }) {
  const historyMaxTics = config.rejoinHours * TICS_PER_HOUR;
  const room = new Room({ seats: config.seats, settings: config.settings, log, historyMaxTics });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false, clientTracking: true });

  const server = createServer((req, res) => {
    const pathname = pathOf(req.url);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, 'Method not allowed\n', { Allow: 'GET, HEAD' });
    } else if (pathname === null) {
      send(res, 400, 'Bad request\n');
    } else if (pathname === '/health') {
      send(res, 200, `${JSON.stringify({ status: 'ok', ...room.snapshot() })}\n`, { 'Content-Type': 'application/json' });
    } else {
      serveFile(site, req, res, pathname, config.frameAncestors);
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 128;

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (pathOf(req.url) !== '/ws') return refuseUpgrade(socket, 404, 'Not Found');
    if (!sameOrigin(req)) return refuseUpgrade(socket, 403, 'Forbidden');
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.alive = true;
      ws.on('pong', () => { ws.alive = true; });
      ws.on('error', () => ws.terminate());
      ws.on('close', () => room.leave(ws));
      ws.on('message', (data, isBinary) => room.message(ws, data, isBinary));
      room.join(ws);
    });
  });

  // Each round of pings also ends a game nobody has come back to in time.
  const pinger = setInterval(() => {
    room.sweep();
    for (const ws of wss.clients) {
      if (!ws.alive) {
        ws.terminate();
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
  }, PING_INTERVAL_MS);
  pinger.unref();

  /** Closes every connection and stops listening. */
  function close() {
    clearInterval(pinger);
    for (const ws of wss.clients) ws.close(1001, 'server stopping');
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  return { server, room, close };
}
