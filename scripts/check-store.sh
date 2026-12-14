#!/bin/sh
# Codex · 2026-12-14T17:58Z. Used by the offline transfer, deployment preflight and startup.
set -eu
store=${1:?missing workerd data directory}
policy=${2:?missing store policy}
fail() { echo "Refusing to start workerd at $store: $1" >&2; exit 1; }
legacy=${3:-}
# Hash the same relative file names and bytes on both sides of the transfer. GNU tools run
# only inside the Linux images. The source is never mounted into a running Salon Worker.
fingerprint() {
  (cd "$1" && LC_ALL=C bash -eo pipefail -c '
    test -z "$(find . ! -type f ! -type d -print -quit)"
    find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d" " -f1
  ')
}
case "$policy" in
  fingerprint) fingerprint "$store"; exit ;;
  initialize) [ ! -e "$store/.salon-migrated" ] && [ ! -e "$store/.salon-initialized" ] || fail "store already marked" ;;
  migrated) [ -f "$store/.salon-migrated" ] || fail "legacy celld data exists. Complete and verify offline migration first." ;;
  fresh|resume)
    if [ ! -f "$store/.salon-migrated" ] && [ ! -f "$store/.salon-initialized" ]; then
      # Only a genuinely new, empty volume may start without proof of a completed import or first boot.
      [ "$policy" = fresh ] && [ -d "$store" ] && [ -z "$(ls -A "$store")" ] && exit 0
      fail "unverified workerd volume. Complete migration or restore a known-good store."
    fi ;;
  *) fail "invalid store policy" ;;
esac
# A namespace's metadata.sqlite alone does not mean Platform.main was imported.
set -- "$store"/artifacts-platform-Platform/[0-9a-f]*.sqlite
[ "$#" -eq 1 ] && [ -f "$1" ] && [ -s "$1" ] || fail "missing or ambiguous Platform database. Restore the verified store."
id=${1##*/}; id=${id%.sqlite}
[ "${#id}" = 64 ] || fail "invalid Platform object ID"
case "$id" in *[!0-9a-f]*) fail "invalid Platform object ID" ;; esac
[ "$(wc -c < "$1")" -ge 512 ] || fail "truncated Platform database"
[ "$(head -c 15 "$1")" = "SQLite format 3" ] || fail "invalid Platform database header"
if [ "$policy" = initialize ]; then
  printf '{"platform":"%s"}\n' "$id" > "$store/.salon-initialized"
  exit 0
fi
proof="$store/.salon-migrated"
if [ ! -f "$proof" ]; then proof="$store/.salon-initialized"; fi
grep -Fq "\"platform\":\"$id\"" "$proof" || fail "unexpected Platform.main object ID"
if [ -n "$legacy" ]; then
  digest=$(fingerprint "$legacy") || fail "cannot read legacy store"
  grep -Fq "\"snapshot\":\"$digest\"" "$proof" || fail "legacy data has changed since transfer"
fi
