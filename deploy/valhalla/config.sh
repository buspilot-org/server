#!/usr/bin/env bash
# Prints Valhalla's configuration: the defaults of the pinned version, with
# only the settings below changed. Used by the build and by the service.
#
#   config.sh <tile folder> <tile file> [admin database]
set -euo pipefail
HERE="$(dirname "$(readlink -f "$0")")"

# - No log: messages could hold coordinates (server#124). The build passes
#   ROUTING_LOG=std_out.
# - Only the actions Buspilot needs; the rest answers with an error.
# - clear_reserved_memory: give memory back after each request. Otherwise every
#   thread keeps what its largest request needed.
# - Speeds for Japan (speeds.json, used by the build): see ../README.md.
# - Matrices of at most 25 x 25 places: larger ones could pass the service's
#   memory limit. Raise both together when shift planning needs more.
# - drain_seconds: stop within seconds, not after 28.
# - allow_hard_exclusions: `exclude_tolls` is ignored without it.
exec valhalla_build_config \
  --logging-type "${ROUTING_LOG-}" \
  --mjolnir-tile-dir "$1" \
  --mjolnir-tile-extract "$2" \
  --mjolnir-admin "${3-}" \
  --mjolnir-timezone "" \
  --mjolnir-traffic-extract "" \
  --mjolnir-default-speeds-config "$HERE/speeds.json" \
  --mjolnir-max-cache-size 100000000 \
  --additional-data-elevation "" \
  --loki-actions locate,route,sources_to_targets,trace_route,trace_attributes,status \
  --thor-clear-reserved-memory True \
  --service-limits-auto-max-matrix-location-pairs 625 \
  --service-limits-bus-max-matrix-location-pairs 625 \
  --service-limits-pedestrian-max-matrix-location-pairs 625 \
  --httpd-service-drain-seconds 3 \
  --service-limits-allow-hard-exclusions True
