#!/usr/bin/env bash
# Installs or updates cosign on the host to the version in cosign.env
# (README.md, "Signed images"). engine-update.sh needs it.
#
#   ./install-cosign.sh           asks sudo for the last step, the copy to /usr/local/bin
# COSIGN_DIR (an existing folder, absolute path) installs it elsewhere, for a
# test; the update timer looks in /usr/local/bin, not in your own PATH.
#
# Checks the download against the checksum in cosign.env before installing.

set -euo pipefail

cd "$(dirname "$(readlink -f "$0")")"
# shellcheck source=cosign.env
. ./cosign.env
DIR="${COSIGN_DIR:-/usr/local/bin}"

case "$(uname -s)/$(uname -m)" in
  Linux/x86_64) arch=amd64 sum="$COSIGN_SHA256_AMD64" ;;
  Linux/aarch64 | Linux/arm64) arch=arm64 sum="$COSIGN_SHA256_ARM64" ;;
  *) echo "error: no cosign build listed for $(uname -s)/$(uname -m)" >&2; exit 1 ;;
esac

if [ -f "$DIR/cosign" ] && printf '%s  %s\n' "$sum" "$DIR/cosign" | sha256sum -c --quiet - >/dev/null 2>&1; then
  echo "cosign $COSIGN_VERSION is already installed in $DIR"
  exit 0
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --proto '=https' -o "$tmp/cosign" \
  "https://github.com/sigstore/cosign/releases/download/${COSIGN_VERSION}/cosign-linux-${arch}"
printf '%s  %s\n' "$sum" "$tmp/cosign" | sha256sum -c --quiet - \
  || { echo "error: the download does not match the checksum in cosign.env; nothing installed" >&2; exit 1; }

if [ -w "$DIR" ]; then install -m 0755 "$tmp/cosign" "$DIR/cosign"; else sudo install -m 0755 "$tmp/cosign" "$DIR/cosign"; fi
"$DIR/cosign" version | grep -i '^GitVersion' || true
echo "installed cosign $COSIGN_VERSION in $DIR"
