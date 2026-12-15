#!/bin/bash
# 2026-12-14T17:28Z Codex 01a27488. Native workerd dev loop with the same local-only egress as Docker.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=${CORE_UPSTREAM_PORT:-8341}
PIDF=.run/workerd-$PORT.pid
store=${CORE_NATIVE_DATA_DIR:-$PWD/app/.workerd}
. scripts/local-env.sh
stop_native() {
  [ -f "$PIDF" ] || return 0
  local pid
  pid=$(cat "$PIDF")
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || { echo "invalid pid file: $PIDF" >&2; exit 1; }
  if kill -0 "$pid" 2>/dev/null; then
    [[ "$(ps -p "$pid" -o args=)" == *"serve $PWD/app/local.capnp --socket-addr http=127.0.0.1:$PORT "* ]] || { echo "pid $pid is not this stack's workerd" >&2; exit 1; }
    kill "$pid"
    for _ in $(seq 1 60); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
    if kill -0 "$pid" 2>/dev/null; then echo "workerd $pid did not stop" >&2; exit 1; fi
  fi
  rm -f "$PIDF"
}
if [ "${1:-}" = stop ]; then stop_native; exit; fi
: "${WORKERD:?set WORKERD to a native workerd 1.20261211.1 binary}"
if [ -d app/.celld ] && [ -z "${CORE_NATIVE_DATA_DIR:-}" ]; then sh scripts/check-store.sh "$store" migrated; fi
# Codex · 2026-12-14T18:09Z. Generate the local key only when creating a store.
if [ -d "$store" ] && [ -n "$(ls -A "$store")" ]; then
  [ -s "$TOKEN_KEY_FILE" ] || { echo "missing token key for existing native store" >&2; exit 1; }
else
  ensure_token_key
fi
npm run -s build
umask 077
mkdir -p "$store"
stop_native
if lsof -nP -tiTCP:"$PORT" -sTCP:LISTEN >/dev/null; then echo "port $PORT already in use" >&2; exit 1; fi
vars=$PWD/.run/workerd-$PORT.env
sh scripts/worker-env.sh "$LOCAL_ENV" "$MCP_CONFIG" "$TOKEN_KEY_FILE" "$vars"
node scripts/workerd-config.mjs native "$LOCAL_ENV" "$MCP_CONFIG" app/local.capnp
WORKERD_ESBUILD=$PWD/node_modules/.bin/esbuild nohup "$WORKERD" serve "$PWD/app/local.capnp" --socket-addr "http=127.0.0.1:$PORT" --env-file "$vars" --directory-path "do-storage=$store" > .run/workerd.log 2>&1 &
kid=$!
echo "$kid" > "$PIDF"
HOST=$(sed -nE 's#^APP_ORIGIN=https?://##p' "$LOCAL_ENV")
for _ in $(seq 1 60); do
  kill -0 "$kid" 2>/dev/null || break
  if curl -sf -o /dev/null -H "Host: $HOST" -H "Cookie: __Host-session=readiness" "127.0.0.1:$PORT/api/me"; then
    echo "workerd up on 127.0.0.1:$PORT (log .run/workerd.log)"; exit 0
  fi
  sleep 0.5
done
stop_native
echo "workerd did not come up; see .run/workerd.log" >&2; exit 1
