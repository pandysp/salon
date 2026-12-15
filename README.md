# Salon
<!-- Codex · 2026-12-14T18:00Z -->

Salon hosts interactive pages your agents publish. Keep a page private, invite guests with
passkeys or share a link. Viewers can collaborate live. A single
[workerd process](https://github.com/cloudflare/workerd/releases/tag/v1.20261211.1) runs
the application in Docker. Tailscale Funnel serves the app and its content on separate hosts.

**Upgrading from celld?** Follow the [migration guide](MIGRATION.md) before starting the
new image. It covers the data transfer, verification and rollback. Existing links depend
on the stored keys and page permissions.

See [Architecture](docs/ARCHITECTURE.md) for how data and access work and
[Decisions](docs/DECISIONS.md) for the tradeoffs. The owner operates Salon and publishes
through pi. Set `OWNER_NAME` to change the display name from “Owner”.

## Run it

Use Linux arm64 containers, Node.js 24 or newer and npm. The browser suite uses Chrome
and Playwright WebKit. Install WebKit once with `npx playwright install webkit` after
installing dependencies if it is missing.

```sh
npm ci
scripts/up.sh local       # HTTP on 127.0.0.1:8341, with a test TLS proxy on 8340 during tests
scripts/status.sh local
npm test                  # includes container replacement and restart checks
NO_STACK=1 npx playwright test --project anchors   # these tests run without the stack
scripts/down.sh local     # retains the workerd store
```

For a clean local store, choose another `CORE_STACK_NAME`. Give parallel stacks different
`CORE_PROXY_PORT` and `CORE_UPSTREAM_PORT` values and leave the next ten ports free.
The default local volume is `artifacts-local-app-workerd`.


`scripts/local-env.sh` adjusts the local hostnames and ports in `infra/local.env` and
`infra/local.mcp.json`. The first run creates a private key at `.run/<stack>-token-key`
for OAuth tokens. Keep it with the store. To supply it separately, set `CORE_TOKEN_KEY_FILE`.
`npm test` runs its own MCP fixtures in `tests/fixtures/mcp-studio` and `tests/fixtures/mcp-oauth`.

### Production

Copy `infra/prod.env.example` to `infra/prod.env`.
See [dictation settings](#dictation-transcription-services) for the required transcription selector.
Use the real hostnames, owner login and secrets. Keep the token encryption key in the file
named by `TOKEN_KEY_FILE` in `infra/prod.env`. For a new installation, use a fresh
32-byte key encoded as base64. Restrict both files to the account that runs Salon.
Configure the tool servers in `infra/prod.mcp.json`.

Run `scripts/up.sh prod`. On a new installation, join both nodes using the printed login
URLs, then run the command again. Existing installations retain the Tailscale identities
and routes. Startup verifies the root proxies for both hosts. Production publishes no
host ports. Changes to `infra/prod.env` take effect on the next deployment.

### Native development

Use the [workerd 1.20261211.1 binary](https://github.com/cloudflare/workerd/releases/tag/v1.20261211.1)
for your machine. Stop the Docker test stack before reusing its ports. Native development
uses `app/.workerd`. Keep any old development data in `app/.celld` until you have migrated
it. To start a separate empty test store, set `CORE_NATIVE_DATA_DIR` to a new directory.

```sh
export WORKERD=/absolute/path/to/workerd
scripts/dev.sh
scripts/dev.sh stop
tests/negative-controls.sh    # use a clean checkout, then stop the restored dev server
scripts/dev.sh stop
```

Real-pi smoke runs (a real pi session on the bridge, the owner played in Chrome): `tests/smoke/` (`loop-smoke.mjs` for the authoring loop,
`anchors-smoke.mjs` for element and text-range comments); setup in each file's header.

## Dictation (transcription services)

The microphone in the comment fields records a clip; the Worker sends it to the transcription service the env file names, and the text lands
in the field. A service's failure shows in the field as its name and status only ("AssemblyAI answered 401"); its own message is in the
Worker's log, with keys replaced by `[key]`. Answers over 256 KB and redirects are refused. **`TRANSCRIBER` is required.** A missing selector stops setup.
The Worker refuses requests if the selected service lacks a required setting.

| `TRANSCRIBER` | Settings (env file) | What it does |
|---|---|---|
| `none` | none | dictation off: no microphone, the route answers 404 |
| `assemblyai-dictation` | `ASSEMBLYAI_API_KEY` | AssemblyAI's Dictation API (EU), its cleaned-up text |
| `openai-compatible` | `TRANSCRIBE_BASE_URL`, `TRANSCRIBE_MODEL`, `TRANSCRIBE_API_KEY` (optional), `TRANSCRIBE_LANGUAGE` (optional, e.g. `de`) | `POST <base>/audio/transcriptions` with `response_format=json`: OpenAI (`https://api.openai.com/v1`), Groq, OpenRouter, Speaches and other local servers (no key) |

`openai-compatible` sends the browser's clip as is, WebM (Chrome, Helium) or MP4 (Safari): OpenAI and Groq take both; some self-hosted servers take
only WAV.
**Self-hosted on Apple silicon**: `mlx_audio.server` (`pip install "mlx-audio[server]"`) with
`TRANSCRIBE_MODEL=mlx-community/cohere-transcribe-2.0-nano-8bit` works, WebM and MP4 alike, ~0.1 s per short clip, no key (from the Docker stack:
`TRANSCRIBE_BASE_URL=http://host.docker.internal:<port>/v1`). Its first request downloads the model (76 s here; the Worker waits 90 s): send one
request before the first dictation. Set `TRANSCRIBE_LANGUAGE`, or it assumes English. Cohere's clean mode (no "um") is not reachable over its HTTP API.
Local stacks use `assemblyai-dictation` against the fake the tests start on proxy port + 9 (`ASSEMBLYAI_DICTATION_ORIGIN`, `TRANSCRIBE_BASE_URL`;
prod leaves `ASSEMBLYAI_DICTATION_ORIGIN` unset). A local provider on the Docker host can use
`host.docker.internal` or `gateway.docker.internal`. Only the selected provider and the configured MCP
servers determine whether workerd gets the extra gateway address. Use the same alias for both.

To add another provider, follow these steps.
1. copy an entry in `src/worker/transcribers.ts` and change its name, `settings` (a name ending in `?` is optional) and `transcribe`;
2. name its settings `TRANSCRIBE_…` (they then reach the Worker through `infra/entrypoint.sh`);
3. give `tests/support/fake-transcription.mjs` a route for it: its path in `ROUTES` and its request rules;
4. add one `transcriberCases(…)` line with its answer and error shapes to `tests/transcribers.spec.mjs`, and run it;
5. add its row to this table.

## Publish from pi (authoring loop)
pi publishes and maintains pages through the platform's MCP endpoint plus a small pi extension (chunk 4; design in
[docs/ARCHITECTURE.md → Comments and pi](docs/ARCHITECTURE.md#comments-and-pi-chunk-4)). On the machine pi runs on (a
tailnet device), with this repo checked out and `npm install`ed:
1. Environment for pi: `ARTIFACTS_ORIGIN=https://<app host>` and `ARTIFACTS_AGENT_TOKEN=<AGENT_TOKEN from infra/prod.env>`.
2. `~/.pi/agent/mcp.json` (or a project's `.pi/mcp.json`):
   ```json
   { "mcpServers": { "artifacts": { "url": "https://<app host>/api/mcp",
     "headers": { "Authorization": "Bearer ${ARTIFACTS_AGENT_TOKEN}" },
     "exposure": "direct", "toolExposure": { "publish_artifact": "hidden" } } } }
   ```
   Check it with `pi mcp list` (5 tools; `publish_artifact` hidden: the extension's version builds locally).
3. Load the extension: `"extensions": ["<repo>/integrations/pi/artifact-bridge.ts"]` in pi's `settings.json`.
4. **Stop every pi session that follows artifacts before a deploy of the platform, and start or reload them after it**: a running session keeps the extension it
   loaded, and an old one misreads the new comments; a mismatch the extension notices is an error in the session, with nothing
   delivered until the reload (DECISIONS X5).

pi then has `publish_artifact {name, dir}` (builds `<dir>`: `manifest.json` + Solid 2 `main.jsx` [+ `style.css`], or a static
folder with `index.html`) and the MCP tools `list_artifacts`, `get_comments`, `reply_comment`, `resolve_comment`. The owner and invited guests reply and resolve in the shell; pi answers in the thread and resolves only when asked; a reply the owner sends to pi (or forwards) is new work for pi like a comment (DECISIONS C1, C2, C7). A session
that published an artifact, or follows it with `follow_artifact {name}` (no republish; every such session gets the comments), receives the owner's comments on it (unless he unticks "Send to agent"; those and guest comments reach pi once he presses the shell's
"Forward to pi" button) as follow-up messages, also those made while pi was offline. Without pi: POST `bundleArtifact(dir)`'s
output to `/api/artifacts/<name>/versions` from the tailnet with the bearer token, or as the owner's signed-in browser.

Several local stacks side by side: `CORE_STACK_NAME=<container> CORE_PROXY_PORT=<port> CORE_UPSTREAM_PORT=<port+1>` for
`scripts/*.sh` and `npm test` (the test proxy also opens a test-only tailnet door on proxy port + 2 for pi and its bridge).
Artifacts talk to the platform only through `/_sdk/artifact-sdk.js` (room, tools, viewer); see the header of
`src/sdk/artifact-sdk.js` and the ported example `artifacts/shared-list/`. Show inputs only when `artifact.viewer.canWrite`
(link visitors view only, unless the owner turns on "link visitors may write to the room" for the page; then each browser writes as
one `v:…` id, so one vote per phone is best effort).

## Tools (live data from MCP servers)

Set the owner's MCP servers in `infra/local.mcp.json` or `infra/prod.mcp.json`.
For tool requests, Salon contacts only their configured origins. A manifest declares tools by name and server:
`{"name": "uptime", "server": "studio", "binding": "owner", "args": {}}` (the owner's account, pinned arguments) or
`{"name": "list_my_items", "server": "items", "binding": "viewer"}` (each viewer's own account, after their consent). Read-only
tools only (the server must mark them `readOnlyHint`). Versions with viewer tools or new owner queries wait for the owner's Approve
button before guests see them, and a version with viewer tools gets a read-only room (personal data stays personal). Examples: `artifacts/studio-status/` (use case A), `artifacts/my-items/` (B),
`artifacts/attio-companies/` (B on Attio). Details: [docs/ARCHITECTURE.md → Tools](docs/ARCHITECTURE.md#tools-chunk-3).

## Known limitations
A pi session receives comments on the pages it published or followed (`follow_artifact {name}`, no republish needed; comments nobody has received yet are replayed). Every session that follows a page receives its comments; following does not make the others stop, and there is no unfollow yet.

## License
MIT, see [LICENSE](LICENSE).
