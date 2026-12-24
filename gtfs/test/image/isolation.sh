#!/bin/sh
# Checks the validators' container as deploy/compose.yaml sets it up
# (server#396), with made-up credentials and nothing of the internet needed:
#
#   gtfs/test/image/isolation.sh <image of the gtfs service>
#
# 1. a probe in place of a validator: what can it reach (isolation.test.ts);
# 2. the real validators, asked over the socket (export-validators.test.ts).
set -eu
image=${1:?usage: isolation.sh <image>}
test=$(cd "$(dirname "$0")/.." && pwd)
dir=$(mktemp -d)
compose() { docker compose --project-name gtfs-isolation-test --file "$dir/compose.yaml" --file "$dir/image.yaml" --profile gtfs "$@"; }
trap 'compose down --volumes --timeout 1 > /dev/null 2>&1 || true; rm -rf "$dir"' EXIT

cp "$test/../../deploy/compose.yaml" "$dir/compose.yaml"
# The env files Compose wants to see; only gtfs.env is used here.
echo DATABASE_URL=unused > "$dir/.env"
cat > "$dir/gtfs.env" <<ENV
DATABASE_URL=postgres://made-up:made-up@db.invalid/postgres
GTFS_S3_ENDPOINT=https://storage.invalid
GTFS_S3_BUCKET=made-up
GTFS_S3_ACCESS_KEY_ID=made-up-id
GTFS_S3_SECRET_ACCESS_KEY=made-up-secret-7f3a
ENV
# label=disable: Podman on a host with SELinux (a Mac's virtual machine) gives
# the socket's volume no label. No effect with Docker as it is installed.
cat > "$dir/image.yaml" <<YAML
services:
  gtfs:
    image: $image
    volumes: ["$test:/app/test:ro"]
    security_opt: ["label=disable"]
  gtfs-validator:
    image: $image
    security_opt: ["label=disable"]
YAML
cat > "$dir/probe.yaml" <<YAML
services:
  gtfs-validator:
    environment: { GTFS_JP_KIT: /probe/probe.py }
    volumes: ["$test/image/probe:/probe:ro"]
YAML

# Compose waits for it itself (depends_on); podman-compose's `run` doesn't.
ready() {
  for _ in $(seq 60); do
    if compose "$@" exec -T gtfs-validator test -S /run/validator/validator.sock 2> /dev/null; then return; fi
    sleep 1
  done
  compose "$@" logs gtfs-validator
  exit 1
}

compose --file "$dir/probe.yaml" up --detach gtfs-validator
ready --file "$dir/probe.yaml"
compose --file "$dir/probe.yaml" run --rm -T gtfs \
  node --test --test-reporter=spec test/image/isolation.test.ts
compose up --detach gtfs-validator
ready
compose run --rm -T --env TEST_THROUGH_SOCKET=1 gtfs \
  node --test --test-reporter=spec test/image/export-validators.test.ts
