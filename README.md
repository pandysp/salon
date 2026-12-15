# Salon

Publish interactive pages from pi, a coding agent. Keep pages private, invite guests
with passkeys or share a link. Edit a list together, pin comments to text and ask pi
to publish changes.

Salon runs one [workerd process](https://github.com/cloudflare/workerd/releases/tag/v1.20261211.1)
in Docker. Tailscale Funnel serves the viewer interface (the shell) and page content
on separate hosts. See [architecture](docs/ARCHITECTURE.md) and [decisions](docs/DECISIONS.md).

**Upgrading from celld?** [Migrate the store](MIGRATION.md) before starting the new image.
Existing links depend on the stored keys and page permissions.

## Run it

Use Docker with Linux arm64 containers, Node.js 24+ and npm. Run tests locally or
[deploy with Tailscale](#production) to [try the shared list](#publish-from-pi-authoring-loop).

**Use trusted authors and devices.** Pages can transmit tool results over WebRTC.
Processes on an owner device can sign in as owner. See [risks 1, 14 and 17](docs/ARCHITECTURE.md#residual-risks-known-accepted-or-open).

### Local tests

Tests need Chrome and Playwright WebKit. If WebKit is missing, run
`npx playwright install webkit` after `npm ci`. No Tailscale account is required.

```sh
npm ci
scripts/up.sh local       # HTTP on 127.0.0.1:8341, with a test TLS proxy on 8340 during tests
scripts/status.sh local
npm test                  # includes container replacement and restart checks
NO_STACK=1 npx playwright test --project anchors   # these tests run without the stack
scripts/down.sh local     # retains the workerd store
```

During tests the proxy serves `app.localtest.me` and `content.localtest.me` on 8340.
It treats pi traffic on proxy port + 2 as coming from the private Tailscale network
(tailnet). The suite starts `tests/fixtures/mcp-studio` and `tests/fixtures/mcp-oauth`.

Set `CORE_STACK_NAME` for a fresh store. For parallel stacks, reserve ten ports starting
at `CORE_PROXY_PORT` and set `CORE_UPSTREAM_PORT` to `CORE_PROXY_PORT + 1`. Keep these settings
for scripts and tests. `scripts/local-env.sh` adjusts copies of `infra/local.env` and
`infra/local.mcp.json`.

Keep the OAuth key created at `.run/<stack>-token-key` with the store (default volume
`artifacts-local-app-workerd`). Use `CORE_TOKEN_KEY_FILE` to supply your own key.

### Production

1. Run `npm ci`. Copy `infra/prod.env.example` to `infra/prod.env`. Set both origins,
   the owner login, the agent token and [`TRANSCRIBER`](#dictation-transcription-services). `OWNER_NAME`
   sets the display name and defaults to “Owner”.
2. Put the encryption key in the file named by `TOKEN_KEY_FILE`. For a new installation,
   generate 32 random bytes encoded as base64 (`openssl rand -base64 32`). Restrict both
   files to the account running Salon. Configure tool servers in `infra/prod.mcp.json`.
3. For an upgrade, [stop pi followers](#publish-from-pi-authoring-loop) before deployment.
   Run `scripts/up.sh prod`. On first use, join both nodes through the printed login
   URLs and run the command again. Startup verifies both root proxies. Production exposes
   no host ports and keeps existing Tailscale identities and routes across deployments.

Changes to `infra/prod.env` take effect on deployment.

### Native development

Use [workerd 1.20261211.1](https://github.com/cloudflare/workerd/releases/tag/v1.20261211.1)
for your machine. Stop the Docker test stack before reusing its ports. Native development uses
`app/.workerd`. Keep old `app/.celld` data until migrated. Set `CORE_NATIVE_DATA_DIR` to
a new directory for a separate, empty test store.

```sh
export WORKERD=/absolute/path/to/workerd
scripts/dev.sh
scripts/dev.sh stop
tests/negative-controls.sh    # use a clean checkout, then stop the restored dev server
scripts/dev.sh stop
```

For a real pi session with the owner in Chrome, see the setup in
[loop-smoke.mjs](tests/smoke/loop-smoke.mjs) and
[anchors-smoke.mjs](tests/smoke/anchors-smoke.mjs) for publishing and pinned comments.

## Publish from pi (authoring loop)

On a tailnet device with this repo checked out and `npm ci` complete, configure pi's
Model Context Protocol (MCP) client and the Salon extension.

1. Set `ARTIFACTS_ORIGIN=https://<app host>`. Set `ARTIFACTS_AGENT_TOKEN` to
   `AGENT_TOKEN` from `infra/prod.env`.
2. Add this server to `~/.pi/agent/mcp.json` or the project's `.pi/mcp.json`.

   ```json
   { "mcpServers": { "artifacts": { "url": "https://<app host>/api/mcp",
     "headers": { "Authorization": "Bearer ${ARTIFACTS_AGENT_TOKEN}" },
     "exposure": "direct", "toolExposure": { "publish_artifact": "hidden" } } } }
   ```
   Run `pi mcp list`. Expect five tools with `publish_artifact` hidden.
   The extension builds pages locally.
3. Add `"extensions": ["<repo>/integrations/pi/artifact-bridge.ts"]` to pi's `settings.json`.
4. **Before each Salon deployment, stop all pi sessions that follow pages.** Restart
   or reload them afterwards. A running session keeps its old extension and can misread
   comments. If the bridge detects a mismatch, it reports an error and pauses delivery
   without advancing the replay position (X5).

**Try the shared list.** From the repo root, ask pi to publish `artifacts/shared-list`
as `shared-list` using `publish_artifact`. Sign in as owner at `https://<app host>/signin`
on the tailnet and open `https://<app host>/v/shared-list`. New pages start private.
Reuse the name to update the same URL.

`publish_artifact {name, dir}` takes a page (artifact) name and folder.
Include `manifest.json` and either a Solid 2 `main.jsx` with optional `style.css` or a
static `index.html` with its files. Static pages load the SDK themselves. Without pi, POST the output of
[`bundleArtifact(dir)`](lib/bundle-artifact.mjs) to `/api/artifacts/<name>/versions`
with the tailnet bearer token or a signed-in owner session.

Publishing or calling `follow_artifact {name}` subscribes the session to new requests.
Following alone creates no version. Sessions in one installation share one replay position
per page: whichever sees a change first takes it, so another session there can miss it, or
both get it if they read before either saves. Delivery is at least once per installation,
including offline replay.
There is no unfollow command. See [Comments and pi](docs/ARCHITECTURE.md#comments-and-pi).

The owner and invited guests can reply to and resolve threads. pi receives owner messages
marked **Send to agent**. Only the owner can **Forward to pi** guest or held messages.
Replies sent to pi are new requests. pi has `list_artifacts`, `get_comments`,
`reply_comment` and `resolve_comment`. It should answer in the thread and resolve
only on request (C1, C2, C7).

## Build a page

Load `/_sdk/artifact-sdk.js` to access the viewer, shared room and tools. See the
[SDK](src/sdk/artifact-sdk.js) and [shared list](artifacts/shared-list/). Show editing
controls only when `artifact.viewer.canWrite` is true. Link visitors can write only
when the owner enables **link visitors may write to the room**. Each browser normally
gets one `v:…` ID. One vote per phone is best effort.

## Tools (live data from MCP servers)

Set server origins in `infra/local.mcp.json` or `infra/prod.mcp.json`; Salon contacts
only those origins for tools. A page's
manifest names the server and tool. Each server must mark its tools `readOnlyHint`.

| Whose account | Manifest entry | Example |
|---|---|---|
| Owner, fixed arguments | `{"name": "uptime", "server": "studio", "binding": "owner", "args": {}}` | [Studio status](artifacts/studio-status/) |
| Each viewer, with consent | `{"name": "list_my_items", "server": "items", "binding": "viewer"}` | [My items](artifacts/my-items/), [Attio companies](artifacts/attio-companies/) |

Versions with viewer tools or changed owner queries need owner approval before guests
or link visitors can see them. Viewer tools make the app room read-only for everyone.
Link visitors cannot use tools. See [tool access](docs/ARCHITECTURE.md#tools).

## Dictation (transcription services)

**Set `TRANSCRIBER` even if dictation is off.** Setup requires a value. The Worker
refuses requests if the selected service lacks a required setting.

| `TRANSCRIBER` | Required settings | Behavior |
|---|---|---|
| `none` | None | Hides the microphone. The route returns 404. |
| `assemblyai-dictation` | `ASSEMBLYAI_API_KEY` | Returns cleaned-up text from AssemblyAI's EU Dictation API. |
| `openai-compatible` | `TRANSCRIBE_BASE_URL`, `TRANSCRIBE_MODEL` | Posts to `<base>/audio/transcriptions` with `response_format=json`. Optionally set `TRANSCRIBE_API_KEY` and `TRANSCRIBE_LANGUAGE` (e.g. `de`). |

The microphone records a clip. The Worker sends it to the selected service and the
shell adds the text to the comment field. The Worker rejects redirects and responses
over 256 KiB. The field shows a short error such as “AssemblyAI answered 401”.
Provider details stay in the Worker log with secrets replaced by `[key]`.

**Audio formats.** Salon sends WebM (Chrome, Helium) or MP4 (Safari) unchanged.
OpenAI (`https://api.openai.com/v1`) and Groq accept both. Other compatible services
include OpenRouter and Speaches. Some local servers accept only WAV.

**Apple silicon.** Run `pip install "mlx-audio[server]"` and start `mlx_audio.server`.
Set `TRANSCRIBE_MODEL=mlx-community/cohere-transcribe-2.0-nano-8bit` and, from Docker,
`TRANSCRIBE_BASE_URL=http://host.docker.internal:<port>/v1`. No key is required.
Set `TRANSCRIBE_LANGUAGE` or expect English. The HTTP API lacks Cohere's filler removal.
Send a warm-up request first. One model download took 76 s against the Worker's 90 s
timeout. Short clips in either format then took about 0.1 s.

**Docker networking.** Use the same host alias for all local providers and MCP servers,
either `host.docker.internal` or `gateway.docker.internal`. Only configured MCP servers
and the selected provider can trigger the extra gateway address. Local tests select
`assemblyai-dictation` and point `ASSEMBLYAI_DICTATION_ORIGIN` and `TRANSCRIBE_BASE_URL`
at the test service on proxy port + 9. Leave `ASSEMBLYAI_DICTATION_ORIGIN` unset in production.

### Add a provider

1. Copy an entry in `src/worker/transcribers.ts`. Change its name, `settings` and
   `transcribe`. A trailing `?` marks an optional setting.
2. Prefix settings with `TRANSCRIBE_` so `scripts/worker-env.sh` passes them to the Worker.
3. Add the path to `ROUTES` and the request checks in `tests/support/fake-transcription.mjs`.
4. Add a `transcriberCases(…)` call with success and error responses to
   `tests/transcribers.spec.mjs` and run the test.
5. Add a row to the table above.

## License

[MIT](LICENSE).
