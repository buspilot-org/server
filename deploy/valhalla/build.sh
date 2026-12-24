#!/usr/bin/env bash
# Builds the road network for the valhalla service (server#124) from an
# OpenStreetMap extract. Runs in the pinned Valhalla image, never on the host:
#
#   docker compose --profile routing-build run --rm valhalla-build
#
# Steps, settings and the monthly refresh: ../README.md, "valhalla service".
#
# The result is one folder per build in the volume (/data), with the tiles in
# one file. `current` points to the one in use and is switched only after the
# checks passed, so a failed build changes nothing for the running service.
set -euo pipefail
umask 022

EXTRACT_URL="${ROUTING_EXTRACT_URL:-https://download.geofabrik.de/asia/japan/kansai-latest.osm.pbf}"
EXTRACT_MD5="${ROUTING_EXTRACT_MD5:-}"
THREADS="${ROUTING_BUILD_THREADS:-2}"
# Two places (lon,lat) the finished tiles must have a route between.
CHECK_FROM="${ROUTING_CHECK_FROM:-135.1955,34.6946}" # Sannomiya, Kobe
CHECK_TO="${ROUTING_CHECK_TO:-134.6907,34.8270}"     # Himeji station

DATA=/data
HERE="$(dirname "$(readlink -f "$0")")"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
fail() { log "error: $*" >&2; exit 1; }
# Stop a download that hangs, or it would keep the lock.
fetch() { curl -fsSL --proto '=https' --retry 3 --connect-timeout 20 --speed-limit 1000 --speed-time 60 "$@"; }
size() { du -sh "$1" | cut -f1; }

exec 9> "$DATA/.build.lock"
flock -n 9 || fail "another build is running"

# --- 1. The extract, with its checksum -------------------------------------

# "-latest" forwards to a dated file. Use that name for the file and for its
# checksum, so that a new extract published meanwhile cannot mix the two.
url="$(fetch -I -o /dev/null -w '%{url_effective}' "$EXTRACT_URL")"
file="$(basename "$url")"
[[ "$file" =~ ^[A-Za-z0-9._-]+\.osm\.pbf$ ]] || fail "not an .osm.pbf file: $url"
version="$(valhalla_service --version | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1)"
# The time makes the name unique: a second build of the same extract must not
# replace the folder in use.
name="${file%.osm.pbf}-valhalla-$version-$(date -u +%Y%m%dT%H%M%SZ)"
work="$DATA/work"
trap 'rm -rf "$work"' EXIT

if [[ -z "$EXTRACT_MD5" ]]; then
  EXTRACT_MD5="$(fetch "$url.md5" | cut -d' ' -f1)"
fi
[[ "$EXTRACT_MD5" =~ ^[0-9a-f]{32}$ ]] || fail "no valid MD5 checksum for $file"

mkdir -p "$DATA/download"
pbf="$DATA/download/$file"
if ! echo "$EXTRACT_MD5  $pbf" | md5sum --check --status 2> /dev/null; then
  log "downloading $url"
  rm -f "$DATA"/download/*
  fetch -o "$pbf" "$url"
  echo "$EXTRACT_MD5  $pbf" | md5sum --check --status || fail "wrong checksum: $file"
fi
log "extract $file, $(size "$pbf"), MD5 $EXTRACT_MD5"

# --- 2. Admin data: drive side and country rules ---------------------------

rm -rf "$work"
mkdir -p "$work/tiles"
ROUTING_LOG=std_out "$HERE/config.sh" "$work/tiles" "$work/tiles.tar" "$work/admins.sqlite" > "$work/build.json"

log "admin data"
# Valhalla logs an error for every country that is not in the extract.
valhalla_build_admins -c "$work/build.json" "$pbf" 2>&1 |
  { grep -v 'Ignore if not using a planet extract' || true; }
[[ -s "$work/admins.sqlite" ]] || fail "no admin data"
python3 -I "$HERE/admins.py" "$work/admins.sqlite"

# --- 3. Tiles, packed into one file ----------------------------------------

log "tiles, $THREADS threads"
valhalla_build_tiles -c "$work/build.json" -j "$THREADS" "$pbf" 2>&1 | tee "$work/build.log"
# Valhalla only warns about a speeds.json it cannot use, and builds without it.
if grep -q 'Disabled default speeds' "$work/build.log"; then fail "speeds.json was not used"; fi
valhalla_build_extract -c "$work/build.json" --overwrite
rm -rf "$work/tiles"

# --- 4. Checks on the packed file, as the service will read it --------------

"$HERE/config.sh" /nonexistent "$work/tiles.tar" > "$work/check.json"
python3 -I "$HERE/check.py" "$work/check.json" "$CHECK_FROM" "$CHECK_TO"

# --- 5. Switch ---------------------------------------------------------------

rm -f "$work/build.json" "$work/build.log" "$work/check.json" "$work/admins.sqlite"
printf 'extract=%s\nmd5=%s\nvalhalla=%s\nbuilt=%s\n' \
  "$url" "$EXTRACT_MD5" "$version" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$work/BUILD"
previous="$(readlink "$DATA/current" || true)"
mv "$work" "$DATA/$name"
ln -sfn "$name" "$DATA/current.new"
mv -T "$DATA/current.new" "$DATA/current"

# Keep the one before, to go back to; remove older ones and the download. The
# new tiles are in use from here on, so a problem is no failure of the build.
for dir in "$DATA"/*-valhalla-*/; do
  dir="$(basename "$dir")"
  [[ "$dir" == "$name" || "$dir" == "$previous" ]] || rm -rf "${DATA:?}/$dir" ||
    log "warning: could not remove $dir (not owned by root?)"
done
rm -rf "$DATA/download"
log "done: $name, $(size "$DATA/$name"). Now start or restart the service, see README.md"
