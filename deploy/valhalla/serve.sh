#!/usr/bin/env bash
# Starts the valhalla service (server#124) on the tiles in use.
set -euo pipefail

if [[ ! -r /data/current/tiles.tar ]]; then
  echo "no tiles yet: docker compose --profile routing-build run --rm valhalla-build" >&2
  exit 1
fi

HERE="$(dirname "$(readlink -f "$0")")"
"$HERE/config.sh" /nonexistent /data/current/tiles.tar > /tmp/valhalla.json
serve=(valhalla_service /tmp/valhalla.json "${ROUTING_THREADS:-2}")

# Without a network (coolify/compose.yaml), requests come through a socket
# file. If one of the two ends, end both: Docker then starts the container again.
if [[ -n "${ROUTING_SOCKET:-}" ]]; then
  "$HERE/relay.py" "$ROUTING_SOCKET" 127.0.0.1:8002 &
  relay=$!
  "${serve[@]}" > /dev/null &
  valhalla=$!
  trap 'trap - TERM; kill "$relay" "$valhalla" 2>/dev/null; wait; exit 0' TERM INT
  wait -n || true
  echo "valhalla or its relay ended" >&2
  kill "$relay" "$valhalla" 2>/dev/null || true
  exit 1
fi

# Its access log cannot be switched off, and for GET it holds the whole request
# with its coordinates. Errors that stop the service go to stderr.
exec "${serve[@]}" > /dev/null
