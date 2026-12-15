#!/bin/sh
# 2026-12-14T17:28Z Codex 01a27488. Tailscale terminates TLS and preserves Host for both origins.
set -eu
umask 077
TS="tailscaled --tun=userspace-networking --state=/var/lib/tailscale/tailscaled.state --socket=/var/run/tailscale/tailscaled.sock"
mkdir -p /var/run/tailscale
if [ "$ROLE" = content ]; then exec $TS; fi
[ "$ROLE" = app ] || { echo "ROLE must be app or content" >&2; exit 1; }
policy=${STORE_POLICY:?missing store policy}
if [ "$policy" = fresh ] && [ -s /var/lib/tailscale/tailscaled.state ]; then policy=resume; fi
sh /check-store.sh /app/.workerd "$policy"

# Keep credentials off the image, command line, Docker environment and persistent volumes.
# Only the declared Worker bindings enter --env-file. Mount /run/salon as tmpfs.
vars=/run/salon/workerd.env
sh /worker-env.sh /run/config/worker.env /run/config/mcp.json /run/secrets/token-key "$vars"

# 2026-12-14T17:32Z Codex 01a27488. Cap'n Proto uses --directory-path for the same store as --data-dir.
case "${GATEWAY_LOOKUP:-}" in
  "") ;;
  fixtures) gateway=$(awk '$2 ~ /[.]localtest[.]me$/ && $1 ~ /^[0-9.]+$/ {print $1; exit}' /etc/hosts) ;;
  host.docker.internal|gateway.docker.internal)
    gateway=$(getent ahostsv4 "$GATEWAY_LOOKUP" | awk 'NR == 1 {print $1}') ;;
  *) echo "unexpected workerd gateway" >&2; exit 1 ;;
esac
if [ -n "${GATEWAY_LOOKUP:-}" ]; then
  [ -n "$gateway" ] || { echo "missing Docker host-gateway mapping" >&2; exit 1; }
  sed "s|HOST_GATEWAY_CIDR|$gateway/32|g" /app/runtime.template > /app/runtime.capnp
  set -- /app/runtime.capnp --directory-path do-storage=/app/.workerd
else
  set -- /app/wrangler.jsonc --data-dir /app/.workerd
fi
if [ "$TAILSCALE" = 1 ]; then $TS & fi
exec workerd serve "$@" --socket-addr 'http=0.0.0.0:8080' --env-file "$vars"
