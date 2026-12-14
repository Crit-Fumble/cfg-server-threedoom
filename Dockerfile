# syntax=docker/dockerfile:1.7
#
# cfg-server-threedoom: three-doom, a three.js port of linuxdoom-1.10 that runs in the browser, and the relay its
# co-op games run through, served from one Node process on one port.
#
# Nothing upstream is vendored: the build fetches three-doom at a pinned commit, three.js from npm and Freedoom's
# release, checks each against its pin, applies this repo's patches/ and adds client/. The server writes nothing.
#
# One port, 8080: the page at `/`, the relay's WebSocket at `/ws`, the room's state at `/health`.
#
# Build:
#   docker build -t cfg-server-threedoom:local .
#
# Run (local test):
#   docker run --rm -p 8080:8080 cfg-server-threedoom:local
#   then open http://localhost:8080/ in one to four browsers.

# A commit cannot move; a tag can.
ARG THREE_DOOM_COMMIT=445dbf41f2fcf032c6dfce2a630851e00b9c6634
# The three.js upstream's import map names.
ARG THREE_VERSION=0.184.0
ARG FREEDOOM_VERSION=0.13.0
ARG NODE=node:22-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202

# ── The page and everything it loads ─────────────────────────────────────────
FROM ${NODE} AS client
ARG THREE_DOOM_COMMIT
ARG THREE_VERSION
ARG FREEDOOM_VERSION
RUN apk add --no-cache git unzip

ADD --keep-git-dir=false "https://github.com/mrdoob/three-doom.git#${THREE_DOOM_COMMIT}" /upstream
# The npm tarball upstream's import map named; its registry integrity is the sha512 of the same bytes.
ADD --checksum=sha256:5c8c75278504ff31cedcd736e043b06c18f2cbf220ad7f85fbfaa1a08d3b3626 \
  https://registry.npmjs.org/three/-/three-${THREE_VERSION}.tgz /fetched/three.tgz
# The sha256 Freedoom's release publishes for its zip.
ADD --checksum=sha256:3f9b264f3e3ce503b4fb7f6bdcb1f419d93c7b546f4df3e874dd878db9688f59 \
  https://github.com/freedoom/freedoom/releases/download/v${FREEDOOM_VERSION}/freedoom-${FREEDOOM_VERSION}.zip /fetched/freedoom.zip

COPY patches/ /patches/
COPY client/ /client/
COPY LICENSE /client-license/COPYING

# Upstream's own doom1.wad, M_CONT.png and tests stay behind: only index.html, src/ and README.md are served.
RUN set -eu; \
    cd /upstream; \
    git apply --verbose /patches/*.patch; \
    mkdir -p /public/vendor/three /public/freedoom; \
    cp index.html README.md /public/; \
    cp -R src /public/src; \
    cp /client/src/*.js /public/src/; \
    cp -R /client/cfg /public/cfg; \
    cp /client/credits.html /public/credits.html; \
    cp /client-license/COPYING /public/COPYING; \
    mkdir /tmp/three /tmp/freedoom; \
    tar -xzf /fetched/three.tgz -C /tmp/three package/build/three.module.js package/build/three.core.js package/LICENSE; \
    cp /tmp/three/package/build/three.module.js /tmp/three/package/build/three.core.js /tmp/three/package/LICENSE /public/vendor/three/; \
    root="freedoom-${FREEDOOM_VERSION}"; \
    unzip -q /fetched/freedoom.zip "$root/freedoom1.wad" "$root/COPYING.txt" "$root/CREDITS.txt" "$root/CREDITS-MUSIC.txt" -d /tmp/freedoom; \
    echo "7323bcc168c5a45ff10749b339960e98314740a734c30d4b9f3337001f9e703d  /tmp/freedoom/$root/freedoom1.wad" | sha256sum -c -; \
    cp "/tmp/freedoom/$root/freedoom1.wad" /public/; \
    cp "/tmp/freedoom/$root/COPYING.txt" "/tmp/freedoom/$root/CREDITS.txt" "/tmp/freedoom/$root/CREDITS-MUSIC.txt" /public/freedoom/; \
    rm -rf /tmp/three /tmp/freedoom

# What the page must never do, checked on what was built: load anything from another site, or ship id's data.
# The credits must name the versions served.
RUN set -eu; \
    remote="$(grep -rlE 'https?://[^ ]*(jsdelivr|unpkg|googleapis|gstatic|cdnjs)' /public | grep -E '[.](js|html|css)$' || true)"; \
    if [ -n "$remote" ]; then echo "these load from another site: $remote" >&2; exit 1; fi; \
    if find /public -iname 'doom*.wad' | grep -q .; then echo "id's game data is not served" >&2; exit 1; fi; \
    grep -q '"three": "./vendor/three/three.module.js"' /public/index.html; \
    grep -q "Freedoom</a> ${FREEDOOM_VERSION}" /public/credits.html; \
    grep -q "three.js</a> ${THREE_VERSION}" /public/credits.html; \
    find /public -type f \( -name '*.js' -o -name '*.html' -o -name '*.css' -o -name '*.wad' -o -name '*.txt' \) \
      -exec gzip -9 -k -n {} +; \
    chmod -R a+rX /public

# ── The relay's one dependency ───────────────────────────────────────────────
FROM ${NODE} AS deps
WORKDIR /opt/threedoom
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ── The server ───────────────────────────────────────────────────────────────
FROM ${NODE}
ARG THREE_DOOM_COMMIT
ARG THREE_VERSION
ARG FREEDOOM_VERSION
LABEL org.opencontainers.image.title="cfg-server-threedoom"
LABEL org.opencontainers.image.description="three-doom and its co-op relay, Crit-Fumble's threedoom server container"
LABEL org.opencontainers.image.source="https://github.com/Crit-Fumble/cfg-server-threedoom"
LABEL org.opencontainers.image.licenses="GPL-2.0-only AND BSD-3-Clause AND MIT"
# The release workflow's metadata action overwrites org.opencontainers.image.version with our git tag; the cfg.*
# labels survive publishing.
LABEL cfg.upstream.commit="${THREE_DOOM_COMMIT}"
LABEL cfg.three.version="${THREE_VERSION}"
LABEL cfg.freedoom.version="${FREEDOOM_VERSION}"

# tini as PID 1 hands SIGTERM to node, which closes every socket and exits 0. npm and yarn are not needed to run.
RUN apk add --no-cache tini \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

WORKDIR /opt/threedoom
COPY --from=deps /opt/threedoom/node_modules ./node_modules
COPY package.json ./
COPY server/ ./server/
COPY --from=client /public ./public

# Nothing here runs as root, and the uid may be one the image has never heard of (the platform runs each member's
# server as that member's uid). The server writes nothing, so the root filesystem may be read-only.
USER 1000:1000
ENV NODE_ENV=production \
    HOME=/tmp
EXPOSE 8080/tcp

HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/health || exit 1

ENTRYPOINT ["/sbin/tini", "--", "node", "/opt/threedoom/server/main.js"]
