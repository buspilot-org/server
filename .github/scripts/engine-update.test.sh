#!/usr/bin/env bash
# Runs deploy/engine-update.sh against a real Docker: made-up images in a
# registry on this machine, a Compose project with one service, and between
# the updates a clean-up of unused images, as some hosts do every night.
#
# It removes images and containers named buspilot-engine, so only on a machine
# made for it: a CI runner, or a throwaway Docker with ALLOW_TEST=1.
# Signatures are not tested here (ENGINE_VERIFY=off).
#
#   engine-update.test.sh            the engine runs with Docker Compose
#   engine-update.test.sh coolify    the same, with a stand-in for Coolify

set -euo pipefail

[ "${CI:-}" = "true" ] || [ "${ALLOW_TEST:-}" = "1" ] || { echo "only on a throwaway Docker: see the first lines of $0" >&2; exit 2; }

MODE="${1:-compose}"
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/deploy/engine-update.sh"
BASE="alpine:3.24"
REGISTRY="registry:3"
REPO="localhost:5055/buspilot-engine"
dir=$(mktemp -d)
cd "$dir"
cp "$SCRIPT" engine-update.sh
cat > compose.yaml <<'YAML'
name: buspilot-engine
services:
  engine:
    image: ${ENGINE_IMAGE}
    init: true
    healthcheck: { test: ["CMD", "test", "-e", "/ok"], interval: 1s, retries: 3 }
YAML
echo "ENGINE_IMAGE=buspilot-engine:deployed" > .env
if [ "$MODE" = "coolify" ]; then
  echo "    container_name: engine-abc123" >> compose.yaml
  mkdir coolify
  printf 'COOLIFY_URL=http://127.0.0.1:5056\nCOOLIFY_TOKEN=made-up\nCOOLIFY_SERVICE=abc123\nCOOLIFY_ENGINE=eng1\n' > coolify/update.env
fi
coolify_on() { echo ok > stand-in; node "$HERE/coolify-stand-in.mjs" 5056 made-up & standin=$!; sleep 1; }
coolify_off() { kill "$standin" && wait "$standin" 2>/dev/null || true; }
standin=""
export ENGINE_REMOTE="$REPO" ENGINE_VERIFY=off HEALTH_TIMEOUT=12 COOLIFY_TIMEOUT=22

finish() {
  [ -z "$standin" ] || kill "$standin" 2>/dev/null || true
  docker compose down --timeout 1 >/dev/null 2>&1 || true
  docker ps -aq --filter label=buspilot-engine-keep | xargs -r docker rm >/dev/null || true
  docker rm -f engine-update-registry second >/dev/null 2>&1 || true
  rm -rf "$dir"
}
trap finish EXIT

publish() { # $1: version, $2: a command that makes it healthy, or not, $3: another program to run
  docker build --quiet --label "org.opencontainers.image.revision=$1" --tag "$REPO:main" - >/dev/null <<DOCKER
FROM $BASE
RUN $2 && echo $1 > /version
CMD ["${3:-sleep}", "1000000"]
DOCKER
  docker push --quiet "$REPO:main" >/dev/null
  docker image rm "$REPO:main" >/dev/null # the host has only what the script pulls
}

# Everything no running container needs goes, and names of images in use too.
clean_up() {
  docker image prune --force >/dev/null
  docker images --digests --format '{{if eq .Tag "<none>"}}{{.Repository}}@{{.Digest}}{{else}}{{.Repository}}:{{.Tag}}{{end}}' \
    | awk '/buspilot-engine/' | xargs -r -n 1 docker image rm >/dev/null 2>&1 || true
}

runs() { docker compose exec -T engine cat /version; }
is() { # what, expected, actual
  if [ "$2" != "$3" ]; then echo "FAILED: $1: expected '$2', got '$3'" >&2; ./engine-update.sh status >&2; docker images >&2; exit 1; fi
  echo "ok: $1"
}
named() { # the version behind buspilot-engine:$1
  local version
  version=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "buspilot-engine:$1" 2>/dev/null) || version=none
  echo "$version"
}
held() { docker ps -aq --filter label=buspilot-engine-keep | wc -l | tr -d ' '; }

docker run --detach --name engine-update-registry --publish 127.0.0.1:5055:5000 "$REGISTRY" >/dev/null
for _ in $(seq 30); do wget -qO- http://127.0.0.1:5055/v2/ >/dev/null 2>&1 && break; sleep 1; done

[ "$MODE" != "coolify" ] || coolify_on
[ "$MODE" != "coolify" ] || docker pull --quiet "$BASE" >/dev/null
publish v1 "touch /ok"; ./engine-update.sh
is "the first image runs" v1 "$(runs)"
publish v2 "touch /ok"; ./engine-update.sh
is "an update runs the new image" v2 "$(runs)"
is "and names the one before" v1 "$(named previous)"

clean_up
./engine-update.sh
is "a clean-up leaves the running image its name" v2 "$(named deployed)"
is "and the previous one" v1 "$(named previous)"

clean_up
./engine-update.sh rollback
is "a rollback works after a clean-up" v1 "$(runs)"
clean_up
./engine-update.sh
is "and stays there" v1 "$(runs)"
is "with the newer image kept" v2 "$(named previous)"
./engine-update.sh unpin
is "unpin follows main again" v2 "$(runs)"

if [ "$MODE" = "coolify" ]; then
  coolify_off
  before=$(docker inspect --format '{{.Id}}' engine-abc123)
  publish v2b "touch /ok"
  if ./engine-update.sh; then is "an update without Coolify" "a failure" "success"; fi
  is "without Coolify, the engine is not touched" "$before" "$(docker inspect --format '{{.Id}}' engine-abc123)"
  is "and keeps its name" v2 "$(named deployed)"
  coolify_on
  echo moved > stand-in
  if ./engine-update.sh; then is "an order sent elsewhere" "a failure" "success"; fi
  is "an answer that is no yes is not taken as one" "$before" "$(docker inspect --format '{{.Id}}' engine-abc123)"
  echo stuck > stand-in
  if ./engine-update.sh; then is "an update with a stuck queue" "a failure" "success"; fi
  is "with a stuck queue, the engine is not touched" "$before" "$(docker inspect --format '{{.Id}}' engine-abc123)"
  is "and the new image is not blamed" "" "$(cat data/engine-update/failed 2>/dev/null || true)"
  echo "busy slow ok" > stand-in
  COOLIFY_TIMEOUT=60 ./engine-update.sh
  is "a busy and slow Coolify is waited for, longer than for the health check" v2b "$(runs)"

  publish v2c "true"; echo "ok busy" > stand-in
  if ./engine-update.sh; then is "an unhealthy image" "a failure" "success"; fi
  is "without Coolify for the way back, the unhealthy image still runs" v2c "$(runs)"
  is "and the names are back" v2b "$(named deployed)"
  echo ok > stand-in
  docker stop --time 1 engine-update-registry >/dev/null
  if ./engine-update.sh; then is "the way back" "a failure" "success"; fi
  docker start engine-update-registry >/dev/null; sleep 2
  is "the next run finishes the way back" v2b "$(runs)"
  ./engine-update.sh
  is "and leaves the unhealthy image alone" v2b "$(runs)"

  before=$(named previous)
  publish v2e "true"; echo "ok busy" > stand-in
  if ./engine-update.sh; then is "an unhealthy image" "a failure" "success"; fi
  echo ok > stand-in
  ./engine-update.sh rollback
  is "a rollback then goes back one image, not two" "v2b $before" "$(runs) $(named previous)"
  rm data/engine-update/pin

  publish v2f "touch /ok" /nope
  if ./engine-update.sh; then is "an image that cannot start" "a failure" "success"; fi
  is "an image that cannot start is taken back" v2b "$(runs)"
  is "and is noted" v2f "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$(cat data/engine-update/failed)")"
  ./engine-update.sh
  is "and is not tried again" v2b "$(runs)"

  docker run --detach --name second --label com.docker.compose.project=buspilot-engine --label com.docker.compose.service=engine "$BASE" sleep 1000 >/dev/null
  publish v2d "touch /ok"
  if ./engine-update.sh; then is "a second engine" "a failure" "success"; fi
  is "next to an engine of Docker Compose nothing is started" v2b "$(runs)"
  docker rm --force second >/dev/null
  publish v2 "touch /ok"; ./engine-update.sh
  publish v1 "touch /ok" # as in the other mode: v2 runs, v1 is the one before
  ./engine-update.sh; publish v2 "touch /ok"; ./engine-update.sh
  is "ready for the rest" "v2 v1" "$(runs) $(named previous)"
fi

publish v3 "true"
if ./engine-update.sh; then is "an unhealthy image" "a failure" "success"; fi
is "an unhealthy image is taken back" v2 "$(runs)"
is "and the previous one is still the one before" v1 "$(named previous)"
./engine-update.sh
is "and it is not tried again" v2 "$(runs)"

docker ps -aq --filter label=buspilot-engine-keep | xargs -r docker rm >/dev/null
./engine-update.sh
clean_up
./engine-update.sh
is "both images are held again, also while the newest is skipped" "v2 v1" "$(named deployed) $(named previous)"

# Notes that cannot be written: a folder in their place, as root fails there too.
rm -f data/engine-update/image-* data/engine-update/failed
mkdir -p data/engine-update/{image-deployed,image-previous,failed}/x
if ./engine-update.sh; then is "an unhealthy image" "a failure" "success"; fi
is "without notes, an unhealthy image is still taken back" v2 "$(runs)"
rm -rf data/engine-update/image-* data/engine-update/failed

publish v4 "touch /ok"; ./engine-update.sh
is "a newer image runs" v4 "$(runs)"
is "with the one before it" v2 "$(named previous)"
is "two images are held, not more" 2 "$(held)"
docker compose down --timeout 1 >/dev/null 2>&1
clean_up
is "with the engine stopped, a clean-up keeps the running image's build" v4 "$(./engine-update.sh status >/dev/null 2>&1; named deployed)"
./engine-update.sh
is "and it starts again" v4 "$(runs)"

# A host whose names were lost before this script knew how to put them back.
docker ps -aq --filter label=buspilot-engine-keep | xargs -r docker rm >/dev/null
rm -f data/engine-update/image-*
docker image rm buspilot-engine:previous >/dev/null
docker tag buspilot-engine:deployed engine-update-test:other # Docker refuses to take the last name of an image in use
docker image rm buspilot-engine:deployed >/dev/null
is "the name is gone" none "$(named deployed)"
./engine-update.sh
is "the running image gets its name back" v4 "$(named deployed)"
publish v5 "touch /ok"; ./engine-update.sh
is "and is the one to go back to after the next update" v4 "$(named previous)"

docker compose stop --timeout 1 >/dev/null 2>&1
docker image rm --force "$(docker image inspect --format '{{.Id}}' buspilot-engine:deployed)" >/dev/null
is "a forced removal takes even a held image" none "$(named deployed)"
./engine-update.sh
is "and the next run fetches it again" v5 "$(runs)"
echo "all passed"
