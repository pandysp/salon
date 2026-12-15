#!/bin/bash
# 2026-12-14T17:29Z Codex 01a27488. scripts/up.sh [local|prod]. Preserve both ingress identities and any existing Serve paths.
source "$(dirname "$0")/stack.sh"
fail() { echo "[$APP] $1" >&2; exit 1; }
volumes=$(docker volume ls --format '{{.Name}}')
has_volume() { grep -Fxq -- "$1" <<<"$volumes"; }
containers=$(docker container ls -a --format '{{.Names}}')
has_container() { grep -Fxq -- "$1" <<<"$containers"; }

# Never let Docker auto-create an empty replacement store for an established deployment.
policy=fresh
if has_volume "$APP-celld"; then
  policy=migrated
elif has_volume "$DATA_VOLUME"; then
  policy=resume
elif [ "$MODE" = prod ] && { has_volume "$APP-ts" || has_volume "$CONTENT-ts" || has_container "$APP" || has_container "$CONTENT"; }; then
  policy=resume
fi
if [ "$policy" != fresh ]; then
  has_volume "$DATA_VOLUME" || fail "missing $DATA_VOLUME. Migrate or restore the existing data before starting workerd."
  if [ "$MODE" = prod ]; then
    if ! has_volume "$APP-ts" || ! has_volume "$CONTENT-ts"; then fail "missing Tailscale identity volume. Restore it first."; fi
  fi
fi
# Codex · 2026-12-14T18:09Z. A replacement key would strand existing encrypted connections.
if [ "$MODE" = local ] && [ "$policy" = fresh ]; then ensure_token_key; fi
[ -s "$TOKEN_KEY_FILE" ] && [ -s "$MCP_CONFIG" ] || fail "missing token key or MCP config"
sh scripts/worker-env.sh "$ENV_FILE" "$MCP_CONFIG" "$TOKEN_KEY_FILE" /dev/null
mkdir -p .run
template=".run/$APP-runtime.capnp"
gateway=$(node scripts/workerd-config.mjs "$MODE" "$ENV_FILE" "$MCP_CONFIG" "$template")
npm run -s build >/dev/null
docker build -q -f infra/Dockerfile -t "$IMAGE" . >/dev/null
# Codex · 2026-12-14T17:58Z. A transfer is stale if the old writer returned before this start.
if [ "$policy" != fresh ]; then
  mounts=(--mount "type=volume,src=$DATA_VOLUME,dst=/app/.workerd,readonly")
  legacy=
  if [ "$policy" = migrated ]; then
    legacy=/legacy
    mounts+=(--mount "type=volume,src=$APP-celld,dst=$legacy,readonly")
  fi
  docker run --rm --network none "${mounts[@]}" --entrypoint sh "$IMAGE" \
    /check-store.sh /app/.workerd "$policy" "$legacy"
  if [ "$policy" = migrated ]; then
    users=$(docker ps -q --filter "volume=$APP-celld")
    [ -z "$users" ] || fail "legacy volume in use. Stop the old writer before switching."
  fi
fi

opts=(--restart unless-stopped --memory "$MEM" --memory-swap "$MEM")
app_opts=()
if [ "$MODE" = prod ]; then
  docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
  opts+=(--network "$NET")
  app_opts+=(-v "$APP-ts:/var/lib/tailscale")
else
  read -r -a app_opts <<< "$PUBLISH $ADD_HOSTS"
fi

if has_container "$APP"; then
  docker stop -t 30 "$APP" >/dev/null
  docker rm "$APP" >/dev/null
fi
docker create --name "$APP" --hostname "$APP" "${opts[@]}" "${app_opts[@]}" \
  -e ROLE=app -e TAILSCALE="$TAILSCALE" -e STORE_POLICY="$policy" -e GATEWAY_LOOKUP="$gateway" \
  --tmpfs /run/salon:mode=0700,noexec,size=1m -v "$PWD/$ENV_FILE:/run/config/worker.env:ro" \
  -v "$PWD/$MCP_CONFIG:/run/config/mcp.json:ro" -v "$TOKEN_KEY_FILE:/run/secrets/token-key:ro" \
  -v "$DATA_VOLUME:/app/.workerd" "$IMAGE" >/dev/null
if [ -n "$gateway" ]; then docker cp "$template" "$APP:/app/runtime.template"; fi
docker start "$APP" >/dev/null
# A syntactically valid but unknown cookie makes /api/me open Platform.main before declaring readiness.
ready() { docker exec "$APP" curl -sfm 3 -o /dev/null -H "Host: $APP_HOST" -H "Cookie: __Host-session=readiness" localhost:8080/api/me; }
for _ in $(seq 1 90); do ready && break; sleep 1; done
ready || fail "workerd did not answer. Check docker logs $APP."
if [ "$policy" = fresh ]; then docker exec "$APP" sh /check-store.sh /app/.workerd initialize; fi
echo "[$APP] platform up ($MODE)"
[ "$MODE" = prod ] || exit 0

# Track first-time interactive setup across repeated up.sh runs. A migrated deployment never sets this.
if [ "$policy" = fresh ]; then docker exec "$APP" touch /app/.workerd/.salon-bootstrap; fi
bootstrap=0
if [ "$policy" != migrated ] && docker exec "$APP" test -f /app/.workerd/.salon-bootstrap; then bootstrap=1; fi
pending=0
# Only a new node needs a Funnel mapping. An established node can have additional media routes.
if ! has_container "$CONTENT"; then
  docker create --name "$CONTENT" --hostname "$CONTENT" "${opts[@]}" -e ROLE=content \
    -v "$CONTENT-ts:/var/lib/tailscale" "$IMAGE" >/dev/null
fi
if [ "$(docker inspect -f '{{.State.Running}}' "$CONTENT")" != true ]; then docker start "$CONTENT" >/dev/null; fi
for pair in "$APP:8080" "$CONTENT:http://$APP:8080"; do
  n=${pair%%:*} target=${pair#*:}
  for _ in $(seq 1 30); do
    if ! state=$(docker exec "$n" tailscale status --json 2>/dev/null | sed -n 's/.*"BackendState": "\([^"]*\)".*/\1/p'); then
      [ -n "$state" ] || state=Starting
    fi
    case "$state" in Running|NeedsLogin) break ;; esac
    sleep 1
  done
  if [ "$state" != Running ]; then
    if [ "$state" = NeedsLogin ] && [ "$bootstrap" = 1 ]; then
      login=$(docker exec "$n" tailscale up --hostname="$n" --timeout=1s 2>&1) || [ -n "$login" ]
      grep -i 'https://' <<<"$login" || fail "[$n] no login URL from Tailscale"
      echo "[$n] approve the URL above, then re-run up.sh prod"
      pending=1
      continue
    fi
    fail "[$n] Tailscale state $state. Check the existing identity."
  fi
  if [ "$bootstrap" = 1 ]; then docker exec "$n" tailscale funnel --bg "$target" >/dev/null; fi
  docker exec "$n" tailscale funnel status --json | node scripts/check-funnel.mjs "$ENV_FILE" "$target"
  echo "[$n] joined, root route verified"
done
if [ "$bootstrap" = 1 ] && [ "$pending" = 0 ]; then docker exec "$APP" rm /app/.workerd/.salon-bootstrap; fi
