#!/bin/sh
# Fetches one commit of a git repository into a new folder (Dockerfile).
#
#   fetch-commit.sh <repository> <commit> <folder>
#
# git names every object by the hash of its content and checks it on arrival,
# so the folder holds exactly the files of that commit, or this fails and the
# image build stops. Only a full commit hash is taken: a branch or a tag can be
# moved to other content.
set -eu

[ $# -eq 3 ] || { echo "usage: fetch-commit.sh <repository> <commit> <folder>" >&2; exit 2; }
repository=$1 commit=$2 folder=$3

case $commit in
  *[!0-9a-f]*) echo "not a full commit hash: $commit" >&2; exit 1 ;;
esac
[ ${#commit} -eq 40 ] || { echo "not a full commit hash: $commit" >&2; exit 1; }

git init --quiet "$folder"
git -C "$folder" -c fetch.fsckObjects=true fetch --quiet --depth 1 "$repository" "$commit"
git -C "$folder" -c advice.detachedHead=false checkout --quiet "$commit"

# What was checked out is the commit, with no file changed.
got=$(git -C "$folder" rev-parse --verify HEAD)
[ "$got" = "$commit" ] || { echo "got commit $got instead of $commit" >&2; exit 1; }
git -C "$folder" fsck --full --strict >/dev/null
changes=$(git -C "$folder" status --porcelain)
[ -z "$changes" ] || { echo "the files differ from commit $commit" >&2; exit 1; }
