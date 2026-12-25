#!/usr/bin/env bash
# Starts the valhalla service (server#124) on the tiles in use.
set -euo pipefail

if [[ ! -r /data/current/tiles.tar ]]; then
  echo "no tiles yet: docker compose --profile routing-build run --rm valhalla-build" >&2
  exit 1
fi

"$(dirname "$(readlink -f "$0")")/config.sh" /nonexistent /data/current/tiles.tar > /tmp/valhalla.json
# Its access log cannot be switched off, and for GET it holds the whole request
# with its coordinates. Errors that stop the service go to stderr.
exec valhalla_service /tmp/valhalla.json "${ROUTING_THREADS:-2}" > /dev/null
