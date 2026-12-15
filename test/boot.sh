#!/usr/bin/env bash
#
# Boots the image as an arbitrary uid, on a read-only root filesystem with no writable mount at all, and proves:
#   - malformed settings end the container at once with exit 1;
#   - the server becomes healthy and serves the page, three.js and the WAD with the bytes its pins give, and
#     nothing it should not (test/probe.mjs);
#   - two players meet in the lobby, start, and pass a tic through the relay; one drops and takes their seat back;
#   - the page's d_net.js and i_net.js keep lockstep's rules and replay a game they rejoin (test/d_net*.image.mjs);
#   - `docker stop` closes it cleanly: exit 0.
#
# Docker is the only prerequisite: the probe runs in the image's own node, in the server's network namespace.
# Builds the image unless IMAGE names one.
#
#   test/boot.sh
#   IMAGE=ghcr.io/crit-fumble/cfg-server-threedoom:next test/boot.sh

set -euo pipefail

cd "$(dirname "$0")/.."
IMAGE="${IMAGE:-cfg-server-threedoom:test}"
RUN="threedoom-boot-$$"

cleanup() { docker rm -f "$RUN" >/dev/null 2>&1 || true; }
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

if [ -z "${IMAGE_PREBUILT:-}" ] && [ "$IMAGE" = "cfg-server-threedoom:test" ]; then
  docker build -t "$IMAGE" .
fi

echo "== malformed settings are refused"
for setting in THREEDOOM_SEATS=5 THREEDOOM_SEATS=0 THREEDOOM_SKILL=6 THREEDOOM_MAP=MAP01 THREEDOOM_REJOIN_HOURS=9 "THREEDOOM_FRAME_ANCESTORS=*" \
  "THREEDOOM_FRAME_ANCESTORS=https://a.example; script-src *"; do
  rc=0
  log="$(docker run --rm -e "$setting" "$IMAGE" 2>&1)" || rc=$?
  [ "$rc" -eq 1 ] || { echo "$log"; fail "expected exit 1 for $setting, got $rc"; }
  grep -q 'FATAL' <<<"$log" || { echo "$log"; fail "no FATAL line for $setting"; }
  echo "   $setting: exit 1"
done

echo "== boot as uid 9000, read-only, no capabilities"
docker run -d --name "$RUN" --user 9000:9000 --read-only --cap-drop ALL --security-opt no-new-privileges \
  "$IMAGE" >/dev/null
for _ in $(seq 1 30); do
  case "$(docker inspect "$RUN" --format '{{.State.Health.Status}}')" in
    healthy) break ;;
    unhealthy) docker logs "$RUN" 2>&1 | tail -20; fail "unhealthy" ;;
  esac
  docker inspect "$RUN" --format '{{.State.Running}}' | grep -q true || { docker logs "$RUN" 2>&1 | tail -20; fail "exited"; }
  sleep 1
done
[ "$(docker inspect "$RUN" --format '{{.State.Health.Status}}')" = healthy ] || fail "not healthy after 30 s"
echo "   $(docker logs "$RUN" 2>&1 | head -1)"

echo "== what it serves, and the relay"
docker run --rm --network "container:$RUN" -v "$PWD/test:/t:ro" --entrypoint node "$IMAGE" /t/probe.mjs http://127.0.0.1:8080

echo "== the page's lockstep modules, as served (test/d_net.image.mjs, test/d_net.rejoin.image.mjs)"
docker run --rm --read-only --user 9000:9000 -v "$PWD/test:/t:ro" --entrypoint node "$IMAGE" \
  --test --test-reporter=dot /t/d_net.image.mjs /t/d_net.rejoin.image.mjs
echo "   ok"

echo "== docker stop closes it cleanly"
docker stop -t 10 "$RUN" >/dev/null
code="$(docker inspect "$RUN" --format '{{.State.ExitCode}}')"
[ "$code" = 0 ] || { docker logs "$RUN" 2>&1 | tail -20; fail "exit code $code"; }
docker logs "$RUN" 2>&1 | grep -q 'SIGTERM: stopping' || fail "no clean stop in the log"
echo "   exit 0"

echo "PASS"
