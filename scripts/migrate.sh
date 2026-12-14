#!/bin/bash
# Codex · 2026-12-14T17:48Z. Rehearse on a copy. Stop the app before the final transfer.
set -euo pipefail
cd "$(dirname "$0")/.."
fail() { echo "salon migration: $*" >&2; exit 1; }
image=${SALON_MIGRATOR:-artifacts-platform:migrator}
case ${1:-} in
  prepare)
    [ "$#" = 3 ] || fail "prepare CELLD_IMAGE WORKERD_IMAGE"
    docker image inspect "$2" "$3" >/dev/null
    docker build -t "$image" --build-arg "LEGACY=$2" --build-arg "SALON=$3" scripts/migration
    exit 0 ;;
  forward) dest=/app/.workerd ;;
  reverse) dest=/app/.celld ;;
  *) fail "usage: scripts/migrate.sh prepare CELLD_IMAGE WORKERD_IMAGE | {forward|reverse} SOURCE_VOLUME NEW_VOLUME" ;;
esac
[ "$#" = 3 ] || fail "expected SOURCE_VOLUME NEW_VOLUME"
for name in "$2" "$3"; do [[ $name =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]+$ ]] || fail "expected named Docker volumes"; done
docker image inspect "$image" >/dev/null
docker volume inspect "$2" >/dev/null
active=$(docker ps -q --filter "volume=$2")
[ -z "$active" ] || fail "source volume is in use. Stop the application first."
# Docker returns success even if a named volume already exists. Only use one created by this invocation.
id=$(node -p 'crypto.randomUUID()')
docker volume create --label "salon.transfer=$id" "$3" >/dev/null
owner=$(docker volume inspect --format '{{index .Labels "salon.transfer"}}' "$3")
[ "$owner" = "$id" ] || fail "destination already exists"
docker run --network none --rm --init --memory 2g --memory-swap 2g \
  --mount "type=volume,source=$2,target=/source,readonly" \
  --mount "type=volume,source=$3,target=$dest" "$image" "$1" || \
  fail "do not use $3. Inspect the error, then retry with a new volume."
