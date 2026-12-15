// The server's settings, read from the environment once at start. Anything malformed stops the server.

import { MAPS, MAX_PLAYERS, SKILLS } from './protocol.js';

const REJOIN_HOURS = [1, 2, 3, 4, 5, 6, 7, 8];

export class ConfigError extends Error {}

const SOURCE = /^(?:'self'|https:\/\/(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::\d{1,5})?)$/;

function choice(env, name, fallback, allowed, describe) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = allowed.find((a) => String(a) === raw);
  if (value === undefined) throw new ConfigError(`${name} must be ${describe}`);
  return value;
}

/** `'self'` or `https://` origins, each host allowed one leading `*.`, space-separated. */
export function parseFrameAncestors(raw) {
  if (raw === undefined || raw === '') return "'self'";
  const sources = raw.length <= 512 ? raw.trim().split(/ +/) : [];
  if (sources.length === 0 || sources.length > 8 || !sources.every((s) => SOURCE.test(s))) {
    throw new ConfigError("THREEDOOM_FRAME_ANCESTORS must be up to 8 sources, each 'self' or an https:// origin");
  }
  return sources.join(' ');
}

export function readConfig(env) {
  return {
    seats: choice(env, 'THREEDOOM_SEATS', MAX_PLAYERS, [1, 2, 3, 4], 'a number from 1 to 4'),
    settings: {
      skill: choice(env, 'THREEDOOM_SKILL', 3, SKILLS, 'a number from 1 to 5'),
      map: choice(env, 'THREEDOOM_MAP', 'E1M1', MAPS, 'a map from E1M1 to E4M9'),
    },
    rejoinHours: choice(env, 'THREEDOOM_REJOIN_HOURS', 2, REJOIN_HOURS, 'a whole number of hours from 1 to 8'),
    frameAncestors: parseFrameAncestors(env.THREEDOOM_FRAME_ANCESTORS),
  };
}
