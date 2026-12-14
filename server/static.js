// The page and everything it loads, from the directory the image build assembled. The file list is read once at
// start, and a request is answered only when its path is in it, so no request names a file outside the directory.
// A file the build also stored gzipped (`<name>.gz`) is sent that way to a browser that takes gzip.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, relative, sep } from 'node:path';

const TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.wad': 'application/octet-stream',
  '': 'text/plain; charset=utf-8',
});

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('base64url');
}

async function walk(dir, depth = 0) {
  if (depth > 8) return [];
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path, depth + 1)));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** The inline scripts' sha256 sources for the page's CSP: the import map is the only inline script. */
export function inlineScriptHashes(html) {
  const hashes = [];
  let at = 0;
  for (;;) {
    const open = html.indexOf('<script', at);
    if (open < 0) return hashes;
    const tagEnd = html.indexOf('>', open);
    const close = html.indexOf('</script>', tagEnd);
    if (tagEnd < 0 || close < 0) return hashes;
    if (!/\ssrc=/.test(html.slice(open, tagEnd))) {
      hashes.push(`'sha256-${createHash('sha256').update(html.slice(tagEnd + 1, close)).digest('base64')}'`);
    }
    at = close + 9;
  }
}

/** Reads `dir` into a map from URL path to file. `/` is index.html. */
export async function loadSite(dir) {
  const files = new Map();
  for (const path of await walk(dir)) {
    if (path.endsWith('.gz')) continue;
    const type = TYPES[extname(path)];
    if (type === undefined) continue;
    const urlPath = `/${relative(dir, path).split(sep).join('/')}`;
    const gz = `${path}.gz`;
    const gzStat = await stat(gz).catch(() => null);
    files.set(urlPath, {
      path,
      type,
      size: (await stat(path)).size,
      etag: `"${await sha256(path)}"`,
      gz: gzStat?.isFile() ? { path: gz, size: gzStat.size } : null,
    });
  }
  const index = files.get('/index.html');
  if (!index) throw new Error(`${dir} has no index.html`);
  files.set('/', index);
  const scriptHashes = inlineScriptHashes(await readFile(index.path, 'utf8'));
  return { files, scriptHashes };
}

const HOST = /^(?:[A-Za-z0-9-]{1,63}\.)*[A-Za-z0-9-]{1,63}(?::\d{1,5})?$|^\[[0-9A-Fa-f:.]{2,45}\](?::\d{1,5})?$/;

/**
 * The page's Content-Security-Policy. The page's only connection is its WebSocket to this host; it is named
 * outright, as `'self'` alone does not cover ws: in every browser.
 */
export function contentSecurityPolicy(site, host, frameAncestors) {
  const sockets = typeof host === 'string' && host.length <= 255 && HOST.test(host) ? ` ws://${host} wss://${host}` : '';
  return [
    "default-src 'self'",
    `script-src 'self' ${site.scriptHashes.join(' ')}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    `connect-src 'self'${sockets}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${frameAncestors}`,
  ].join('; ');
}

export const COMMON_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
});

/** Whether Accept-Encoding takes gzip: named, or `*`, with a q that is not 0. */
export function acceptsGzip(accept) {
  if (typeof accept !== 'string' || accept.length > 256) return false;
  return accept.split(',').some((part) => {
    const [coding, ...params] = part.split(';').map((s) => s.trim().toLowerCase());
    if (coding !== 'gzip' && coding !== '*') return false;
    const q = params.find((p) => p.startsWith('q='));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

export function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...COMMON_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

/** Answers a GET or HEAD for a file of the site, or 404. */
export function serveFile(site, req, res, pathname, frameAncestors) {
  const file = site.files.get(pathname);
  if (!file) {
    send(res, 404, 'Not found\n');
    return;
  }
  const headers = {
    ...COMMON_HEADERS,
    'Content-Type': file.type,
    'Cache-Control': 'no-cache',
    ETag: file.etag,
  };
  if (file.type.startsWith('text/html')) headers['Content-Security-Policy'] = contentSecurityPolicy(site, req.headers.host, frameAncestors);
  if (file.gz) headers.Vary = 'Accept-Encoding';
  if (req.headers['if-none-match'] === file.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const gzip = file.gz !== null && acceptsGzip(req.headers['accept-encoding']);
  if (gzip) headers['Content-Encoding'] = 'gzip';
  headers['Content-Length'] = gzip ? file.gz.size : file.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(gzip ? file.gz.path : file.path);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}
