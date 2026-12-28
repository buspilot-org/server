#!/usr/bin/env bash
# Keeps the Buspilot engine on the host at the newest published image.
#
#   ./engine-update.sh               follow ghcr.io/buspilot-org/buspilot-engine:main
#                                    (what the systemd timer runs every 5 minutes)
#   ./engine-update.sh rollback      go back to the image that ran before (local, no pull), and stay there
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
# Before it pulls, it checks the image's signature (server#97): signed keyless
# by this repository's image workflow on main (cosign, the Sigstore public
# log). It then pulls exactly the digest it checked; an image without that
# signature is never pulled. A rollback runs a local image, checked when it
# was pulled.
# It keeps both images safe from a clean-up of unused images on the host: a
# container that never starts holds each one (see keep_only), and lost names
# are put back.
#
# Where Coolify runs the containers (coolify/README.md), the same script asks
# Coolify to start the engine again, with the settings in coolify/update.env.
#
# Needs: Docker Engine with Compose v2, flock (util-linux), cosign (v3,
# ./install-cosign.sh), and
# ENGINE_IMAGE=buspilot-engine:deployed in .env (see README.md, "Automatic
# updates"). Exit status: 0 nothing to do or updated, 1 failed (see the log).

set -euo pipefail

REMOTE="${ENGINE_REMOTE:-ghcr.io/buspilot-org/buspilot-engine}"
DEPLOYED="buspilot-engine:deployed"
PREVIOUS="buspilot-engine:previous"
KEEP="buspilot-engine-keep" # name prefix and label of the containers that hold images
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-180}"
# How long Coolify may take to accept an order and to get to it.
COOLIFY_TIMEOUT="${COOLIFY_TIMEOUT:-240}"
# Who must have signed the image: the workflow that builds it, on main.
SIGNER="${ENGINE_SIGNER:-https://github.com/buspilot-org/server/.github/workflows/engine-image.yml@refs/heads/main}"
SIGNER_ISSUER="${ENGINE_SIGNER_ISSUER:-https://token.actions.githubusercontent.com}"
# The repository and ref that ran it, checked too: if the workflow were ever
# made reusable, a caller elsewhere would carry the same signer name.
SIGNER_REPOSITORY="${ENGINE_SIGNER_REPOSITORY:-buspilot-org/server}"
SIGNER_REF="${ENGINE_SIGNER_REF:-refs/heads/main}"
# off: pull without checking (a build from before signing; README.md).
VERIFY="${ENGINE_VERIFY:-on}"

cd "$(dirname "$(readlink -f "$0")")"
STATE="data/engine-update"
mkdir -p "$STATE"

log() { printf '%s engine-update: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
die() { log "error: $*"; exit 1; }

compose() { docker compose "$@"; }

# Coolify instead of Compose, if this file is there (coolify/README.md):
#   COOLIFY_URL      e.g. https://app.coolify.io
#   COOLIFY_TOKEN    with the permission "deploy", for this service only
#   COOLIFY_SERVICE  the service's ID, also the end of its containers' names
#   COOLIFY_ENGINE   the ID of the engine in it, COOLIFY_DEMO that of demo-drive (optional)
COOLIFY=""
if [ -e coolify/update.env ]; then
  # shellcheck source=/dev/null
  . coolify/update.env
  for name in COOLIFY_URL COOLIFY_TOKEN COOLIFY_SERVICE COOLIFY_ENGINE; do
    [ -n "${!name:-}" ] || die "$name is missing in coolify/update.env"
  done
  COOLIFY=on
fi

# Ask Coolify to start one container from the image its name in the setup
# points to now. It only queues that and answers at once. It replaces the
# container if that image is another one, and starts it if it is stopped.
# Fails with 2 if asking again cannot help (a wrong token or ID).
coolify_start() { # $1: the ID of the engine or of demo-drive
  local status
  # The token goes in through stdin: arguments are visible to others on the host.
  status=$(printf 'header = "Authorization: Bearer %s"\n' "$COOLIFY_TOKEN" \
    | curl --silent --max-time 30 --config - --request POST --output /dev/null --write-out '%{http_code}' \
      "$COOLIFY_URL/api/v1/services/$COOLIFY_SERVICE/applications/$1/start") || true
  case "$status" in
    2??) return 0 ;;
    000|"") log "error: Coolify cannot be reached"; return 1 ;;
    408|429|5??) log "error: Coolify did not take the order (HTTP $status)"; return 1 ;;
    *) log "error: Coolify refused the order (HTTP $status): check coolify/update.env"; return 2 ;;
  esac
}

# Have Coolify start the engine, and wait until it runs from image $1.
# Coolify works from a queue: until it is our turn, the old engine runs on.
coolify_engine() {
  local deadline cid code
  deadline=$(( $(date +%s) + COOLIFY_TIMEOUT ))
  until coolify_start "$COOLIFY_ENGINE"; do
    code=$?
    [ "$code" -ne 2 ] && [ "$(date +%s)" -lt "$deadline" ] || return 1
    sleep 10
  done
  while [ "$(date +%s)" -lt "$deadline" ]; do
    # Coolify needs the name, and a clean-up may have taken it just now.
    [ -n "$(image_id "$DEPLOYED")" ] || docker tag "$1" "$DEPLOYED" || true
    cid=$(engine_container)
    if [ -n "$cid" ] && [ "$(docker inspect --format '{{.Image}} {{.State.Running}}' "$cid" 2>/dev/null || true)" = "$1 true" ]; then return 0; fi
    sleep 2
  done
  return 1
}

# Two engines at the same time are worse than none: with Coolify, the one of
# Docker Compose must be stopped.
single_engine() {
  [ -n "$COOLIFY" ] || return 0
  local others
  others=$(docker ps --filter label=com.docker.compose.project=buspilot-engine --filter label=com.docker.compose.service=engine --format '{{.Names}}' \
    | awk -v ours="engine-$COOLIFY_SERVICE" '$0 != ours')
  [ -z "$others" ] || die "Docker Compose still runs an engine ($others). Stop it first (coolify/README.md, \"Move from Docker Compose\"), or take coolify/update.env away."
}

image_id() { docker image inspect --format '{{.Id}}' "$1" 2>/dev/null || true; }

# Note an image's ID in a file. A note that cannot be written (full disk) is
# only a warning: it must never stop an update or the way back.
note() { # $1: file, $2: image ID
  # Replaced, not overwritten: also works when a run with sudo left the file.
  { rm -f "$1.new" && printf '%s\n' "$2" > "$1.new" && mv -fT "$1.new" "$1"; } 2>/dev/null \
    || log "warning: could not write the note $1"
}

# Give an image one of the two names, and note its ID, so that restore_names
# can put the name back.
set_name() { # $1: image ID, $2: $DEPLOYED or $PREVIOUS
  local file="$STATE/image-${2##*:}"
  docker tag "$1" "$2"
  [ "$(cat "$file" 2>/dev/null || true)" = "$1" ] || note "$file" "$1"
}

# A clean-up of unused images takes the names away even from an image that a
# container uses (it only cannot delete the image itself).
restore_names() {
  local name id
  for name in "$DEPLOYED" "$PREVIOUS"; do
    [ -z "$(image_id "$name")" ] || continue
    id=$(cat "$STATE/image-${name##*:}" 2>/dev/null || true)
    if [ -n "$id" ] && [ -n "$(image_id "$id")" ]; then
      docker tag "$id" "$name" || { log "warning: could not put the name $name back"; continue; }
      log "put the name $name back on $(describe "$id"): something on this host had removed it"
    fi
  done
}

# Hold exactly these images (IDs; empty ones are ignored): Docker does not
# delete an image a container uses, also when that container never started.
# A failure is only a warning: the engine matters more than its way back.
keep_only() {
  local id name wanted=" " have
  for id in "$@"; do
    [ -n "$id" ] || continue
    name="$KEEP-$(cut -c8-19 <<<"$id")"
    wanted+="$name "
    docker container inspect "$name" >/dev/null 2>&1 && continue
    docker create --name "$name" --label "$KEEP=1" --network none --restart no "$id" >/dev/null \
      || log "warning: could not hold $(describe "$id"): a clean-up of unused images may delete it"
  done
  have=$(docker ps --all --filter "label=$KEEP" --format '{{.Names}}') || return 0
  for name in $have; do
    [[ "$wanted" == *" $name "* ]] || docker rm "$name" >/dev/null || true
  done
}

# The git commit an image was built from (label set by the workflow).
revision() {
  local rev
  rev=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1" 2>/dev/null || true)
  if [ -n "$rev" ] && [ "$rev" != "<no value>" ]; then printf '%s' "${rev:0:7}"; else printf 'unknown'; fi
}

# The platform the Docker daemon runs containers for, e.g. linux/arm64.
host_platform() { docker version --format '{{.Server.Os}}/{{.Server.Arch}}'; }

image_platform() { docker image inspect --format '{{.Os}}/{{.Architecture}}' "$1" 2>/dev/null || true; }

# Docker pulls an image of another platform with only a warning, and the
# engine then fails with "exec format error" until the health check gives up:
# never switch to an image this host cannot run.
platform_ok() { [ "$(image_platform "$1")" = "$HOST_PLATFORM" ]; }

describe() { # image ref or ID → "sha-abc1234 (sha256:0123456789ab)"
  local id
  id=$(image_id "$1")
  if [ -z "$id" ]; then printf 'none'; return; fi
  printf 'sha-%s (%s)' "$(revision "$1")" "${id:0:19}"
}

engine_container() {
  if [ -n "$COOLIFY" ]; then
    docker ps --all --quiet --no-trunc --filter "name=^engine-$COOLIFY_SERVICE\$"
  else
    compose ps --all --quiet engine 2>/dev/null | head -n 1
  fi
}

running_image() {
  local cid
  cid=$(engine_container)
  [ -n "$cid" ] || return 0
  docker inspect --format '{{.Image}}' "$cid" 2>/dev/null || true
}

uses_deployed() { # Compose's engine image is $DEPLOYED (no pipe into grep -q: SIGPIPE under pipefail)
  local images cid
  if [ -n "$COOLIFY" ]; then
    cid=$(engine_container)
    # Coolify's file cannot be read here; without a container it shows at the start.
    [ -z "$cid" ] || [ "$(docker inspect --format '{{.Config.Image}}' "$cid")" = "$DEPLOYED" ]
    return
  fi
  images=$(compose config --images 2>/dev/null) || return 1
  grep -x "$DEPLOYED" <<<"$images" >/dev/null
}

check_auto_mode() {
  uses_deployed \
    || die "the engine service does not use $DEPLOYED. ${COOLIFY:+In Coolify: use coolify/compose.yaml. With Compose: }Set ENGINE_IMAGE=$DEPLOYED in .env first (README.md, \"Automatic updates\")."
}

# Restart only the engine (no dependencies, no build, no pull) on image $1,
# which $DEPLOYED names now, and wait until Docker reports it healthy.
# Fails with 1 if it ran and is not healthy, with 2 if Coolify never started it.
start_and_wait() {
  local deadline cid health
  if [ -n "$COOLIFY" ]; then
    coolify_engine "$1" || return 2
  else
    compose up --detach --no-deps --no-build --pull never --force-recreate engine || return 1
  fi
  deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    sleep 3
    cid=$(engine_container)
    [ -n "$cid" ] || continue
    health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid" 2>/dev/null || true)
    if [ "$health" = "healthy" ]; then follow_demo_drive; return 0; fi
  done
  return 1
}

# The demo-drive service (profile `demo`, server#225) runs the engine's image:
# if it runs, restart it on the same image. Its failure doesn't fail the update.
follow_demo_drive() {
  if [ -n "$COOLIFY" ]; then
    [ -n "${COOLIFY_DEMO:-}" ] && [ -n "$(docker ps --quiet --filter "name=^demo-drive-$COOLIFY_SERVICE\$")" ] || return 0
    coolify_start "$COOLIFY_DEMO" || log "warning: demo-drive not restarted on the new image (it follows at the next engine update)"
    return 0
  fi
  [ -n "$(compose --profile demo ps --quiet demo-drive 2>/dev/null)" ] || return 0
  local out
  out=$(compose --profile demo up --detach --no-deps --no-build --pull never --force-recreate demo-drive 2>&1) \
    || log "warning: demo-drive not restarted on the new image (it follows at the next engine update): ${out##*$'\n'}"
}

show_logs() {
  local cid
  if [ -n "$COOLIFY" ]; then
    cid=$(engine_container)
    [ -z "$cid" ] || docker logs --tail 20 "$cid" 2>&1 | sed 's/^/    /' || true
    return 0
  fi
  compose logs --no-color --tail 20 engine 2>&1 | sed 's/^/    /' || true
}

# The digest of $REMOTE:$1 whose signature names $SIGNER; fails otherwise.
# cosign resolves the tag once and checks that digest, and the pull uses the
# digest, so a tag moved in between is never pulled unchecked.
verified_digest() {
  local out err digests
  err=$(mktemp)
  local github=()
  if [ "$SIGNER_ISSUER" = "https://token.actions.githubusercontent.com" ]; then
    github=(--certificate-github-workflow-repository "$SIGNER_REPOSITORY" --certificate-github-workflow-ref "$SIGNER_REF")
  fi
  if ! out=$(cosign verify --certificate-identity "$SIGNER" --certificate-oidc-issuer "$SIGNER_ISSUER" ${github[@]+"${github[@]}"} --output json "$REMOTE:$1" 2>"$err"); then
    log "error: no valid signature for $REMOTE:$1 by $SIGNER: $(grep -m1 -i 'error' "$err" | cut -c1-300 || true)"
    rm -f "$err"
    return 1
  fi
  rm -f "$err"
  digests=$(grep -o '"docker-manifest-digest": *"sha256:[0-9a-f]\{64\}"' <<<"$out" | grep -o 'sha256:[0-9a-f]\{64\}' | sort -u)
  [ "$(wc -l <<<"$digests")" -eq 1 ] && [ -n "$digests" ] || { log "error: cosign named no single digest for $REMOTE:$1"; return 1; }
  printf '%s' "$digests"
}

# The image ID to run for a pin or for main. A pin is either a published tag
# (sha-abc1234, pulled) or a local image ID (image:sha256:..., written by
# rollback, never pulled, so a rollback works without GHCR).
target_id() { # $1: sha-<7 hex>, image:<id> or main
  local ref="$1" out
  case "$ref" in
    image:*)
      out=$(image_id "${ref#image:}")
      [ -n "$out" ] || die "the pinned image ${ref#image:} is gone; pin a published build: $0 pin sha-<commit>"
      printf '%s' "$out" ;;
    *)
      local src digest
      if [ "$VERIFY" = "off" ]; then
        log "warning: ENGINE_VERIFY=off: pulling $REMOTE:$ref without checking its signature"
        src="$REMOTE:$ref"
      else
        command -v cosign >/dev/null 2>&1 \
          || die "cosign is not installed, so the image's signature cannot be checked: run ./install-cosign.sh (README.md, \"Signed images\"). The engine was not touched."
        digest=$(verified_digest "$ref") \
          || die "could not verify $REMOTE:$ref: no valid signature by this repository's image workflow, or Sigstore or GHCR unreachable (cosign's error above). Nothing was pulled; the engine was not touched (README.md, \"Signed images\")."
        src="$REMOTE@$digest"
      fi
      # Ask for this host's platform: from a multi-platform tag Docker takes
      # that one; a tag without it fails here or in platform_ok (deploy).
      out=$(docker pull --quiet --platform "$HOST_PLATFORM" "$src" 2>&1) || die "pull of $src for $HOST_PLATFORM failed: $out"
      out=$(image_id "$src")
      [ -n "$out" ] || die "no image for $src after the pull"
      printf '%s' "$out" ;;
  esac
}

deploy() { # $1: what to run (see target_id)
  local ref="$1" new_id cur_id old_prev_id code before now failed_id
  check_auto_mode
  single_engine

  cur_id=$(image_id "$DEPLOYED")
  # First run after switching from the source build: the running image is
  # the one to go back to.
  [ -n "$cur_id" ] || cur_id=$(running_image)
  [ -z "$cur_id" ] || cur_id=$(image_id "$cur_id") # a stopped engine's image may be gone
  old_prev_id=$(image_id "$PREVIOUS")
  # Before anything that can end this run: hold what is here, also when only
  # the running container still knew its image.
  [ -z "$cur_id" ] || set_name "$cur_id" "$DEPLOYED"
  [ -z "$old_prev_id" ] || set_name "$old_prev_id" "$PREVIOUS"
  keep_only "$cur_id" "$old_prev_id"

  # A way back that Coolify did not finish comes first: it needs no download.
  failed_id=$(cat "$STATE/failed" 2>/dev/null || true)
  if [ -n "$COOLIFY" ] && [ -n "$failed_id" ] && [ -n "$cur_id" ] && [ "$failed_id" != "$cur_id" ] && [ "$(running_image)" != "$cur_id" ]; then
    log "the way back to $(describe "$cur_id") is not finished: starting it"
    go_back "$cur_id" "$failed_id"
  fi

  new_id=$(target_id "$ref")
  if [ "$new_id" = "$cur_id" ]; then
    [ "$(running_image)" = "$new_id" ] && return 0 # already running it: stay quiet, this runs every 5 minutes
    # Right image, but no engine running it (e.g. after `docker compose down`):
    # start it, and keep the tags as they are.
    log "starting the engine on $(describe "$new_id")"
    code=0; start_and_wait "$new_id" || code=$?
    if [ "$code" -eq 0 ]; then log "engine healthy on $(describe "$new_id")"; return 0; fi
    [ "$code" -ne 2 ] || die "Coolify did not start the engine. The next run tries again."
    log "error: the engine did not become healthy within ${HEALTH_TIMEOUT}s. Last log lines:"
    show_logs
    die "engine not healthy on $(describe "$new_id"): check the database and .env"
  fi
  if [ "$new_id" = "$failed_id" ]; then
    return 0 # failed its health check or the platform check before; wait for a newer image (status shows it)
  fi
  # Nothing is touched yet. A refused image is recorded like a failed one,
  # so the timer reports it once and then waits for a newer image.
  if ! platform_ok "$new_id"; then
    note "$STATE/failed" "$new_id"
    die "$ref is built for $(image_platform "$new_id" || true), this host runs $HOST_PLATFORM; the engine was not touched. It is skipped until a newer image is published (README.md, \"The image\")."
  fi

  log "updating the engine: $(describe "$cur_id") → $(describe "$new_id") ($ref)"
  keep_only "$new_id" "$cur_id" "$old_prev_id"
  before=$(running_image)
  if [ -n "$cur_id" ]; then set_name "$cur_id" "$PREVIOUS"; fi
  set_name "$new_id" "$DEPLOYED"

  code=0; start_and_wait "$new_id" || code=$?
  if [ "$code" -eq 0 ]; then
    rm -f "$STATE/failed" || true
    log "engine healthy on $(describe "$DEPLOYED"); previous: $(describe "$PREVIOUS")"
    keep_only "$new_id" "$cur_id"
    # Remove the image from two updates ago if nothing else uses it. Only
    # this one image ID, never a prune: other projects' images stay.
    if [ -n "$old_prev_id" ] && [ "$old_prev_id" != "$cur_id" ] && [ "$old_prev_id" != "$new_id" ]; then
      docker image rm "$old_prev_id" >/dev/null 2>&1 || true
    fi
    return 0
  fi

  if [ "$code" -eq 1 ]; then
    log "error: the engine did not become healthy within ${HEALTH_TIMEOUT}s on $(describe "$new_id"). Last log lines:"
    show_logs
  fi
  if [ -z "$cur_id" ]; then
    [ "$code" -ne 2 ] || die "Coolify did not start the engine. The next run tries again."
    die "no previous image to go back to; the engine stays on $(describe "$new_id")"
  fi

  [ "$code" -eq 2 ] || log "rolling back to $(describe "$cur_id")"
  set_name "$cur_id" "$DEPLOYED"
  if [ -n "$old_prev_id" ]; then
    set_name "$old_prev_id" "$PREVIOUS"
  else
    rm -f "$STATE/image-previous" || true
    docker image rm "$PREVIOUS" >/dev/null 2>&1 || true # drops only the tag
  fi
  keep_only "$cur_id" "$old_prev_id"
  # If Coolify never got to it (not reachable, or its queue is stuck), the image
  # is not at fault, and if it still gets to it later, the names are back by
  # then. But a container that was replaced and does not run needs the way back.
  if [ "$code" -eq 2 ]; then
    now=$(running_image)
    [ "$now" != "$before" ] || die "Coolify did not start the new image; the engine stays on $(describe "$now"). The next run tries again."
    log "error: the engine does not start on $(describe "$new_id"); going back to $(describe "$cur_id")"
  fi
  go_back "$cur_id" "$new_id"
}

# Start the image from before the update again, and always end in an error.
go_back() { # $1: the image to go back to, $2: the one that was not healthy
  local code=0
  # Noted first: if this run ends here, the next one does not try $2 again.
  note "$STATE/failed" "$2"
  start_and_wait "$1" || code=$?
  case "$code" in
    0) die "rolled back; the engine is healthy on $(describe "$1"). $(describe "$2") is skipped until a newer image is published (or: pin it)." ;;
    2) die "Coolify did not start the previous image: the engine is on $(describe "$(running_image)") and not healthy. The next run tries again to go back. By hand: start the engine in Coolify." ;;
  esac
  # The old image fails too, so the new one is probably not at fault (database
  # or settings): don't mark it, and let the next run try again.
  rm -f "$STATE/failed" || true
  die "the previous image is not healthy either: check the database and .env. The next run tries the update again."
}

# "cosign v3.1.7", and whether cosign.env names a newer one.
cosign_status() {
  local have want
  command -v cosign >/dev/null 2>&1 || { echo "not installed: updates fail (run ./install-cosign.sh)"; return; }
  have=$(cosign version 2>/dev/null | sed -n 's/^GitVersion: *//p') || true
  want=$(sed -n 's/^COSIGN_VERSION=//p' cosign.env 2>/dev/null) || true
  if [ -z "$have" ] || [ -z "$want" ] || [ "$have" = "$want" ]; then echo "${have:-unknown version}"; return; fi
  if [ "$(printf '%s\n%s\n' "$have" "$want" | sort -V | head -n 1)" = "$have" ]; then
    echo "$have, older than $want in cosign.env (run ./install-cosign.sh)"
  else
    echo "$have (cosign.env: $want)"
  fi
}

usage() { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

HOST_PLATFORM=$(host_platform) || die "cannot ask Docker for the host's platform"
[ -n "$HOST_PLATFORM" ] || die "Docker reported no platform for this host"

# One run at a time (timer and manual commands).
exec 9>"$STATE/lock"
flock --nonblock 9 || { log "another run is in progress; nothing done"; exit 0; }

restore_names

case "${1:-follow}" in
  follow)
    if [ -s "$STATE/pin" ]; then deploy "$(cat "$STATE/pin")"; else deploy main; fi
    ;;
  pin)
    arg="${2:-}"
    [[ "$arg" =~ ^sha-[0-9a-f]{7,40}$ ]] || die "pin needs a tag like sha-abc1234 (git log --format=%h --abbrev=7 -- :/engine, or the package page)"
    tag="${arg:0:11}" # images are tagged with 7 hex digits
    printf '%s\n' "$tag" > "$STATE/pin"
    rm -f "$STATE/failed" # a pin is a deliberate choice: try it even if it failed before
    log "pinned to $tag; the timer keeps the engine there until: $0 unpin"
    deploy "$tag"
    ;;
  rollback)
    # Local only: works while GHCR is unreachable, and back to the source
    # build too.
    prev_id=$(image_id "$PREVIOUS")
    [ -n "$prev_id" ] || die "no previous image on this host; use: $0 pin sha-<commit>"
    # While a way back is not finished, the image to go back to has its name already.
    now_id=$(running_image)
    if [ -n "$COOLIFY" ] && [ -n "$now_id" ] && [ -n "$(image_id "$DEPLOYED")" ] && [ "$now_id" != "$(image_id "$DEPLOYED")" ]; then
      prev_id=$(image_id "$DEPLOYED")
    fi
    printf 'image:%s\n' "$prev_id" > "$STATE/pin"
    rm -f "$STATE/failed"
    log "rolling back to $(describe "$prev_id") and pinning it; follow main again with: $0 unpin"
    deploy "image:$prev_id"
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
    if [ -s "$STATE/pin" ]; then echo "pinned:   $(cut -c1-25 "$STATE/pin") (follow main again: $0 unpin)"; else echo "follows:  $REMOTE:main"; fi
    if [ -s "$STATE/failed" ]; then echo "skipped:  $(cut -c1-19 "$STATE/failed") was refused (health check or platform; try it again: rm $STATE/failed)"; fi
    if uses_deployed; then
      echo "mode:     automatic (${COOLIFY:+Coolify, }ENGINE_IMAGE=$DEPLOYED)"
    else
      echo "mode:     manual (git pull && docker compose up -d --build); engine-update.sh does nothing"
    fi
    echo "cosign:   $(cosign_status)"
    ;;
  *) usage ;;
esac
