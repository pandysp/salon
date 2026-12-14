<!-- Codex · 2026-12-14T18:20Z -->
# Move an existing Salon to workerd

Use this once for a **single-node Docker installation** of Salon on celld 0.6.3, Linux arm64.
A new installation can start with [the README](README.md#run-it). The application and content
hostnames stay the same. Keep both Tailscale volumes, your configuration and the original token
encryption key. Leave the content node and any separate media servers running.

**Plan a brief interruption.** Publishing and playback requests that need fresh authorization
pause while the app is down. Open viewers may need a reload. Anyone in the middle of a passkey
prompt should start it again. Registered keys and issued sessions move with the pages.

## Prepare while the old app is running

Use Bash from the repository root. Start a new shell for each installation. The commands below
use production names. For a local stack use `mode=local` and `app=${CORE_STACK_NAME:-artifacts-local-app}`
with your usual local port settings. Keep the original local key in `.run/<stack>-token-key`
or supply the same `CORE_TOKEN_KEY_FILE`. Use fresh image tags and keep the old image for recovery.

```bash
set -euo pipefail
mode=prod
app=artifacts-app
old="$app-celld"
new="$app-workerd"
legacy="artifacts-platform:$app-before-workerd"
candidate="artifacts-platform:$app-workerd"
export SALON_MIGRATOR="artifacts-platform:$app-transfer"

docker volume inspect "$old" >/dev/null
docker image tag "$(docker inspect --format '{{.Image}}' "$app")" "$legacy"
npm ci
npm run build
docker build -t "$candidate" -f infra/Dockerfile .
scripts/migrate.sh prepare "$legacy" "$candidate"
node tests/migration.mjs
```

The test creates its own volumes. It checks a forward transfer, a write on workerd, and a
reverse transfer. Save an existing viewer link, a page version and a room message for your
own checks. Record additional paths with `docker exec artifacts-usercontent tailscale funnel status`
if you have them. Keep those addresses private.

## Switch the app

Pause publishers. If a command fails, stop and inspect the error before going further.

```bash
docker update --restart=no "$app"
docker stop --timeout 90 "$app"
scripts/migrate.sh forward "$old" "$new"
scripts/up.sh "$mode"
scripts/status.sh "$mode"
```

The transfer refuses a running source or an existing destination. It mounts the source
read-only and works on a copy inside a disposable container with no external network. Allow
space for that copy and the new store. The old volume stays intact. A failed transfer can
leave a partial destination. Never create its verification marker yourself.

The command prints the number of records and a SHA-256 digest. It reopens the destination
in a fresh runtime and checks the schema, all application rows, file bytes and both
auto-increment counters. It checks both rooms per artifact and refuses unaccounted objects
or a source that changed during transfer. Only then does it write `.salon-migrated`.
The production image contains neither the transfer entry point nor celld.

Open the saved link in a signed-out window. Check the original version, a file or film and
the room history. Confirm a private page still denies access. Check the owner session and
reconnect a publisher. Compare the content node's routes with the list from before the switch.
Keep the old volume and image until you accept this result.

## Recover

**If the forward transfer failed before starting workerd**, the old container is still stopped.
After confirming that no replacement app is running, restore its restart policy with
`docker update --restart=unless-stopped "$app"` and run `docker start "$app"`.
Leave the failed destination out of service. Inspect it before explicitly retiring it.

**If the transfer succeeded but startup failed**, inspect `docker ps -a` and the error from
`scripts/up.sh`. The old container may already have been removed. If a replacement exists,
check `docker logs "$app"` and its mounts. Fix the startup problem and repeat
`scripts/up.sh "$mode"` with the verified new volume. Do not repeat the forward transfer or
restart the old writer. A failed readiness check alone cannot tell you whether the new app
served a request.

**If workerd has accepted traffic**, its database is authoritative. Simply reopening the old
volume can lose comments or restore access someone revoked. Stop writes and transfer back
into a new volume. Use the same image, configuration and hostnames as before the upgrade.

```bash
back="$app-celld-recovered-$(date -u +%Y%m%d%H%M%S)"
docker update --restart=no "$app"
docker stop --timeout 90 "$app"
scripts/migrate.sh reverse "$new" "$back"
docker rename "$app" "$app-workerd-stopped"
```

For production, start the preserved celld image with the freshly restored volume. This
uses the original app identity and keeps the existing content host.

```bash
key=$(sed -n 's/^TOKEN_KEY_FILE=//p' infra/prod.env)
key=${key/#\~/$HOME}
test -s "$key" && test -s infra/prod.mcp.json || exit 1
docker volume inspect artifacts-app-ts "$back" >/dev/null
docker run -d --name "$app" --hostname "$app" --network artifacts-net \
  --restart unless-stopped --memory 2g --memory-swap 2g \
  --env-file infra/prod.env -e ROLE=app -e TAILSCALE=1 \
  -v "$PWD/infra/prod.mcp.json:/run/config/mcp.json:ro" \
  -v "$key:/run/secrets/token-key:ro" -v artifacts-app-ts:/var/lib/tailscale \
  -v "$back:/app/.celld" "$legacy"
```

For a local stack use the local configuration instead.

```bash
source scripts/local-env.sh
test -s "$TOKEN_KEY_FILE"
docker run -d --name "$app" --hostname "$app" \
  -p "127.0.0.1:${CORE_UPSTREAM_PORT:-8341}:8080" $ADD_HOSTS \
  --env-file "$LOCAL_ENV" -e ROLE=app -e TAILSCALE=0 \
  -v "$PWD/$MCP_CONFIG:/run/config/mcp.json:ro" \
  -v "$TOKEN_KEY_FILE:/run/secrets/token-key:ro" -v "$back:/app/.celld" "$legacy"
```

Repeat the viewer and publisher checks. Record the recovered volume name. Do not run
either version of `up.sh` against the old defaults after a rollback. A future cutover
must start from the recovered data and use a fresh destination.

## Storage details

[Architecture](docs/ARCHITECTURE.md#storage-and-migration) explains the two SQLite namespaces
and the state stored outside Salon. The engine is pinned in [infra/Dockerfile](infra/Dockerfile).
The [maintenance build](scripts/migration/Dockerfile) verifies the original celld and esbuild
binaries. Its [Worker](scripts/migration/transfer.js) shares the application’s constructors.
Only the offline image can read and write transfer pages. It never needs a login or token key.
