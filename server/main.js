// cfg-server-threedoom: serves three-doom and relays its co-op games. See README.md.
//
// It writes nothing to disk and logs no address: a log line says what the room did, never who did it.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { ConfigError, readConfig } from './config.js';
import { loadSite } from './static.js';

const PORT = 8080;
const PUBLIC_DIR = process.env.THREEDOOM_PUBLIC_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

const log = (line) => console.log(`[cfg-server-threedoom] ${line}`);

let config;
try {
  config = readConfig(process.env);
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(`[cfg-server-threedoom] FATAL: ${err.message}`);
  process.exit(1);
}

const site = await loadSite(PUBLIC_DIR);
const app = createApp({ config, site, log });

app.server.listen(PORT, () => {
  const { seats, settings, rejoinHours } = config;
  log(`listening on ${PORT}: ${seats} seat(s), ${settings.map}, skill ${settings.skill}, rejoin for ${rejoinHours} h, ${site.files.size - 1} files`);
});

let stopping = false;
function stop(signal) {
  if (stopping) return;
  stopping = true;
  log(`${signal}: stopping`);
  setTimeout(() => process.exit(0), 5_000).unref();
  app.close().then(() => process.exit(0));
}
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
