#!/bin/sh
# Codex · 2026-12-14T17:41:00Z. Called read-only before replacing an app and again at startup.
set -eu
store=${1:?missing workerd data directory}
policy=${2:?missing store policy}
fail() { echo "Refusing to start workerd at $store: $1" >&2; exit 1; }
case "$policy" in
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
