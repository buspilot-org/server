#!/usr/bin/env bash
# Keeps the Buspilot engine on srv01 at the newest published image.
#
#   ./engine-update.sh               follow ghcr.io/buspilot-org/buspilot-engine:main
#                                    (what the systemd timer runs every 5 minutes)
#   ./engine-update.sh rollback      go back to the image that ran before, and stay there
#   ./engine-update.sh pin sha-abc1234   run that build, and stay there
#   ./engine-update.sh unpin         follow main again
#   ./engine-update.sh status        what runs, what ran before, what is pinned or skipped
#
# It touches only this Compose project's `engine` service (never cloudflared,
# never other containers on the host) and only images named buspilot-engine.
# Order: pull first; if the image differs from the running one, restart the
# engine on it and wait for Docker's health check (/healthz); if the engine
# is not healthy within HEALTH_TIMEOUT seconds, start the previous image
# again and skip the failed one until a newer image is published.
#
# Needs: Docker Engine with Compose v2, flock (util-linux), and
# ENGINE_IMAGE=buspilot-engine:deployed in .env (see README.md, "Automatic
# updates"). Exit status: 0 nothing to do or updated, 1 failed (see the log).

set -euo pipefail

REMOTE="${ENGINE_REMOTE:-ghcr.io/buspilot-org/buspilot-engine}"
DEPLOYED="buspilot-engine:deployed"
PREVIOUS="buspilot-engine:previous"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-180}"

cd "$(dirname "$(readlink -f "$0")")"
STATE="data/engine-update"
mkdir -p "$STATE"

log() { printf '%s engine-update: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { log "error: $*"; exit 1; }

compose() { docker compose "$@"; }

image_id() { docker image inspect --format '{{.Id}}' "$1" 2>/dev/null || true; }

# The git commit an image was built from (label set by the workflow).
revision() {
  local rev
  rev=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1" 2>/dev/null || true)
  if [ -n "$rev" ] && [ "$rev" != "<no value>" ]; then printf '%s' "${rev:0:7}"; else printf 'unknown'; fi
}

describe() { # image ref or ID → "sha-abc1234 (sha256:0123456789ab)"
  local id
  id=$(image_id "$1")
  if [ -z "$id" ]; then printf 'none'; return; fi
  printf 'sha-%s (%s)' "$(revision "$1")" "${id:0:19}"
}

engine_container() { compose ps --all --quiet engine 2>/dev/null | head -n 1; }

running_image() {
  local cid
  cid=$(engine_container)
  [ -n "$cid" ] || return 0
  docker inspect --format '{{.Image}}' "$cid" 2>/dev/null || true
}

check_auto_mode() {
  compose config --images 2>/dev/null | grep -qx "$DEPLOYED" \
    || die "the engine service does not use $DEPLOYED. Set ENGINE_IMAGE=$DEPLOYED in .env first (README.md, \"Automatic updates\")."
}

# Restart only the engine (no dependencies, no build, no pull) on whatever
# $DEPLOYED points to now, and wait until Docker reports it healthy.
start_and_wait() {
  compose up --detach --no-deps --no-build --pull never --force-recreate engine || return 1
  local deadline=$(( $(date +%s) + HEALTH_TIMEOUT )) cid health
  while [ "$(date +%s)" -lt "$deadline" ]; do
    sleep 3
    cid=$(engine_container)
    [ -n "$cid" ] || continue
    health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid" 2>/dev/null || true)
    [ "$health" = "healthy" ] && return 0
  done
  return 1
}

deploy() { # $1: tag on $REMOTE to run
  local tag="$1" new_id cur_id old_prev_id log_pull
  check_auto_mode

  log_pull=$(docker pull --quiet "$REMOTE:$tag" 2>&1) || die "pull of $REMOTE:$tag failed: $log_pull"
  new_id=$(image_id "$REMOTE:$tag")
  [ -n "$new_id" ] || die "no image for $REMOTE:$tag after the pull"

  cur_id=$(image_id "$DEPLOYED")
  # First run after switching from the source build: the running image is
  # the one to go back to.
  [ -n "$cur_id" ] || cur_id=$(running_image)
  if [ "$new_id" = "$cur_id" ] && [ "$(running_image)" = "$new_id" ]; then
    return 0 # already running it: stay quiet, this runs every 5 minutes
  fi
  if [ "$new_id" = "$(cat "$STATE/failed" 2>/dev/null || true)" ]; then
    return 0 # failed its health check before; wait for a newer image (status shows it)
  fi

  log "updating the engine: $(describe "$DEPLOYED") → $(describe "$new_id") ($REMOTE:$tag)"
  old_prev_id=$(image_id "$PREVIOUS")
  if [ -n "$cur_id" ]; then docker tag "$cur_id" "$PREVIOUS"; fi
  docker tag "$new_id" "$DEPLOYED"

  if start_and_wait; then
    rm -f "$STATE/failed"
    log "engine healthy on $(describe "$DEPLOYED"); previous: $(describe "$PREVIOUS")"
    # Remove the image from two updates ago if nothing else uses it. Only
    # this one image ID, never a prune: other projects' images stay.
    if [ -n "$old_prev_id" ] && [ "$old_prev_id" != "$cur_id" ] && [ "$old_prev_id" != "$new_id" ]; then
      docker image rm "$old_prev_id" >/dev/null 2>&1 || true
    fi
    return 0
  fi

  log "error: the engine did not become healthy within ${HEALTH_TIMEOUT}s on $(describe "$new_id"). Last log lines:"
  compose logs --no-color --tail 20 engine 2>&1 | sed 's/^/    /' || true
  if [ -z "$cur_id" ]; then
    die "no previous image to go back to; the engine stays on $(describe "$new_id")"
  fi

  log "rolling back to $(describe "$cur_id")"
  docker tag "$cur_id" "$DEPLOYED"
  if [ -n "$old_prev_id" ]; then
    docker tag "$old_prev_id" "$PREVIOUS"
  else
    docker image rm "$PREVIOUS" >/dev/null 2>&1 || true # drops only the tag
  fi
  if start_and_wait; then
    printf '%s\n' "$new_id" > "$STATE/failed"
    die "rolled back; the engine is healthy on $(describe "$cur_id"). $(describe "$new_id") is skipped until a newer image is published (or: pin it)."
  fi
  # The old image fails too, so the new one is probably not at fault (database
  # or settings): don't mark it, and let the next run try again.
  die "the previous image is not healthy either: check the database and .env. The next run tries the update again."
}

usage() { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

# One run at a time (timer and manual commands).
exec 9>"$STATE/lock"
flock --nonblock 9 || { log "another run is in progress; nothing done"; exit 0; }

case "${1:-follow}" in
  follow)
    if [ -s "$STATE/pin" ]; then deploy "$(cat "$STATE/pin")"; else deploy main; fi
    ;;
  pin)
    tag="${2:-}"
    [[ "$tag" =~ ^sha-[0-9a-f]{7}$ ]] || die "pin needs a tag like sha-abc1234 (see the image's tags on GitHub, or git log --oneline)"
    printf '%s\n' "$tag" > "$STATE/pin"
    rm -f "$STATE/failed" # a pin is a deliberate choice: try it even if it failed before
    log "pinned to $tag; the timer keeps the engine there until: $0 unpin"
    deploy "$tag"
    ;;
  rollback)
    rev=$(revision "$PREVIOUS")
    [ "$rev" != "unknown" ] || die "no previous image known; use: $0 pin sha-<commit>"
    printf 'sha-%s\n' "$rev" > "$STATE/pin"
    rm -f "$STATE/failed"
    log "rolling back to sha-$rev and pinning it; follow main again with: $0 unpin"
    deploy "sha-$rev"
    ;;
  unpin)
    rm -f "$STATE/pin"
    log "unpinned; following main"
    deploy main
    ;;
  status)
    echo "running:  $(describe "$(running_image)")"
    echo "deployed: $(describe "$DEPLOYED")"
    echo "previous: $(describe "$PREVIOUS")"
    if [ -s "$STATE/pin" ]; then echo "pinned:   $(cat "$STATE/pin") (follow main again: $0 unpin)"; else echo "follows:  $REMOTE:main"; fi
    if [ -s "$STATE/failed" ]; then echo "skipped:  $(cut -c1-19 "$STATE/failed") failed its health check"; fi
    if compose config --images 2>/dev/null | grep -qx "$DEPLOYED"; then
      echo "mode:     automatic (ENGINE_IMAGE=$DEPLOYED)"
    else
      echo "mode:     manual (git pull && docker compose up -d --build); engine-update.sh does nothing"
    fi
    ;;
  *) usage ;;
esac
