#!/bin/sh
# Replayed drives through MobilityData's GTFS-Realtime validator (server#45).
# Needs Docker; run from engine/ after npm ci. Fails on any finding.
set -eu

# The validator has no releases; its image, by digest (built 2024-11-26, amd64).
IMAGE=ghcr.io/mobilitydata/gtfs-realtime-validator@sha256:ef437eb291259ba16a3a4a0e9a83b18f597a365e3a0fdc9a8a5b73d4a541333d

out=$(mktemp -d "${TMPDIR:-/tmp}/gtfs-rt-validator.XXXXXX")
trap 'rm -rf "$out"' EXIT
node test/validator/write-feeds.ts "$out"
# As the current user, or root would own the results. A drive's four feeds at
# the same time. The validator ends well also when it could not read a file:
# check-results.ts notices a feed without a result, and the logs say why.
docker run --rm --network none --platform linux/amd64 --user "$(id -u):$(id -g)" --volume "$out:/data" --entrypoint sh "$IMAGE" -c '
  for drive in /data/*/; do
    for feed in "$drive"*/; do
      java -cp gtfs-realtime-validator-webapp-1.0.0-SNAPSHOT.jar edu.usf.cutr.gtfsrtvalidator.lib.Main \
        -gtfs "${drive}gtfs.zip" -gtfsRealtimePath "$feed" -sort name > "${feed%/}.log" 2>&1 &
    done
    wait
  done'
node test/validator/check-results.ts "$out" || { grep -h -E "ERROR|Exception" "$out"/*/*.log | head -20; exit 1; }
