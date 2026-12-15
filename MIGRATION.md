# Move an existing Salon to workerd

Use this guide once for a **single-node Docker installation running celld 0.6.3 on Linux arm64**.
For a new installation, [start here](README.md#run-it).

Keep the original hostnames, both Tailscale volumes, configuration and token encryption key.
Leave the content node and separate media servers running.

**Plan a brief interruption.** While the app is down, publishing pauses. Playback
pauses if it needs fresh authorization. Open pages may need a reload. Registered passkeys and sessions
survive the move. Restart any passkey prompt that was in progress.

## Prepare while the old app is running

Allow disk space for a copy of the old store and the new volume. Use a fresh Bash shell
in the repo root for each installation. Choose unused image tags and keep the old image
for recovery. Stop on any error.

The commands use production names. For a local stack, replace the `mode` and `app` lines
with `mode=local` and `app=${CORE_STACK_NAME:-artifacts-local-app}`. Keep your local ports
and the original key at `.run/<stack>-token-key` or the same `CORE_TOKEN_KEY_FILE`.

```bash
set -euo pipefail
mode=prod
app=artifacts-app
old="$app-celld"
new="$app-workerd"
legacy="artifacts-platform:$app-before-workerd"
candidate="artifacts-platform:$app-workerd"
export SALON_MIGRATOR="artifacts-platform:$app-transfer"
```

Keep this shell open for the rest of the migration. If it exits on error, restore
your environment and rerun only the variable block above before recovery.

```bash
docker volume inspect "$old" >/dev/null
docker image tag "$(docker inspect --format '{{.Image}}' "$app")" "$legacy"
npm ci
npm run build
docker build -t "$candidate" -f infra/Dockerfile .
scripts/migrate.sh prepare "$legacy" "$candidate"
node tests/migration.mjs
```

The test uses disposable volumes to check a forward transfer, a workerd write and a reverse
transfer. Save a viewer link, a page version and a room message to check after the switch.
In production, record any extra routes with `docker exec artifacts-usercontent tailscale funnel status`.
Keep those addresses private.

## Switch the app

Pause publishers and stop pi sessions that follow pages before replacing the app.

```bash
docker update --restart=no "$app"
docker stop --timeout 90 "$app"
scripts/migrate.sh forward "$old" "$new"
scripts/up.sh "$mode"
scripts/status.sh "$mode"
```

The transfer refuses an active source or an existing destination. It mounts the source
read-only and works on a copy in a disposable container with no external network.

**Wait for `Verified`.** The transfer prints row counts and a SHA-256 digest, then reopens
the destination in a fresh runtime. It compares the table and column lists, application
rows, file bytes and both auto-increment counters. It checks both rooms per artifact and
rejects unaccounted objects or changes to the source. Only then does it write
`.salon-migrated`. A failure can leave a partial volume. Never create the marker yourself.

Before retiring the old volume or image, check the deployment.

- Open the saved link signed out. Check the version, a file or film and the room history.
- Verify that a private page still denies access and that the owner session still works.
- Reconnect a publisher with the matching pi extension. Compare the content node's routes
  with the list you saved.

## Recover

### Transfer failed before workerd started

Confirm no replacement app is running. The old container is stopped and the old volume is intact.
Run `docker update --restart=unless-stopped "$app"` and `docker start "$app"`.
Keep the failed destination out of service. Inspect it before retiring it.

### Transfer succeeded but startup failed

Check `docker ps -a` and the error from `scripts/up.sh`. The old container may be gone.
If a replacement exists, check `docker logs "$app"` and its mounts. Fix startup and rerun
`scripts/up.sh "$mode"` with the verified volume. Never repeat the transfer or restart
the old writer. A failed readiness check alone cannot tell you whether workerd served requests.

### Return to celld after workerd accepted traffic

**Treat the workerd store as authoritative.** Reopening the old volume can lose comments
or restore revoked access. Stop writes and transfer back to a new volume. Keep the original
image, configuration and hostnames.

```bash
back="$app-celld-recovered-$(date -u +%Y%m%d%H%M%S)"
docker update --restart=no "$app"
docker stop --timeout 90 "$app"
scripts/migrate.sh reverse "$new" "$back"
docker rename "$app" "$app-workerd-stopped"
```

**Production only.** Start the preserved image with the recovered volume, original app identity
and existing content host.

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

**Local only.** Use the local configuration instead:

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
Only the offline image includes celld and the transfer endpoint. It needs no login or token key.
