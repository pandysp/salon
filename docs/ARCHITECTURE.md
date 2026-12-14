# Artifacts platform: architecture

<!-- Codex · 2026-12-14T17:43:10Z -->
Agents publish static pages with a manifest. A trusted shell displays each page and connects its live rooms.
The owner can keep a page private, invite specific guests or share a link. One Worker runs on self-hosted
workerd in Docker. Tailscale serves the shell and page content on separate hostnames.

For an existing celld installation, start with the [offline migration guide](../MIGRATION.md).
For the design trade-offs, see [the decisions](DECISIONS.md). The [security model](#security-model) explains
who can read or change a page.

## Map

```
browser ──https──▶ app host (artifacts-app node)          browser ──https──▶ content host (artifacts-usercontent node)
                    tailscaled serve/funnel → 127.0.0.1:8080                  tailscaled serve/funnel → http://artifacts-app:8080
                    └──────────────▶ workerd (artifacts-app, 0.0.0.0:8080 on the private Docker network) ◀──┘
                                       one Worker: src/worker/index.ts, routes by Host
                                         ├─ Platform DO "main" (src/worker/platform.ts): guests, passkeys, invites, sessions,
                                         │    artifacts, sharing, immutable versions + files, event log, MCP connections
                                         │    (encrypted), consents (one SQLite DB); makes every MCP call ──▶ allowlisted MCP
                                         │    servers configured by the owner
                                         └─ Room DO per room (src/worker/room.js): "app:<artifact>", "comments:<artifact>"
```

| Path | What |
|---|---|
| `src/worker/index.ts` | routing (app vs content host), identity, Origin check, all HTTP/WebSocket routes, CSPs |
| `src/worker/errors.ts` | Keeps expected errors and their HTTP status intact across Durable Object calls |
| `src/worker/platform.ts` | `Platform` Durable Object: the single source of truth except room messages |
| `src/worker/tools.ts` | chunk 3: The owner's MCP server config, the egress allowlist (`gatewayFetch`), token encryption, the SDK client call |
| `src/worker/room.js` | `Room` Durable Object: bake-off room protocol + `from` stamp + `$` reserved types + seq/rollback/archive |
| `src/worker/comments.js` | comments-room rules (`checkComment`) and **the gate for pi** (`agentItems`); pure, also bundled into the shell (chunk 4) |
| `src/worker/mcp.ts` | pi's authoring MCP endpoint `POST /api/mcp` (chunk 4) |
| `integrations/pi/artifact-bridge.ts` | the pi extension: `publish_artifact {name, dir}` (local build) + comment push/replay (chunk 4) |
| `src/shell/main.jsx` | the shell (Solid 2): home, sign-in, invite, viewer page (iframe, room sockets, SDK broker, comments, owner panel) |
| `src/sdk/artifact-sdk.js` | the plain-JS SDK artifacts load from `/_sdk/artifact-sdk.js` on the content host |
| `lib/bundle-artifact.mjs` | `bundleArtifact(dir)`: compiles a Solid 2 artifact (or takes a static folder) into a publish payload |
| `scripts/build.mjs` | builds `app/worker.js` (Worker + shell bundle + SDK inlined) |
| `infra/`, `scripts/up.sh` `down.sh` `status.sh` | container image and ops (`local` or `prod`) |
| `infra/*.mcp.json` | MCP servers selected by `scripts/stack.sh`, including `infra/prod.mcp.json` for production |
| `artifacts/studio-status`, `my-items`, `attio-companies` | example pages for use case A (owner queries), B (viewer tools), B on real Attio |
| `tests/` | Playwright suite (`npm test`), test-only tailnet proxy, adversarial fixture, test MCP servers (`tests/fixtures/mcp-*`), negative controls |

### Hosts and config

`scripts/up.sh` mounts the selected stack's Worker settings, MCP configuration and token key read-only.
`scripts/worker-env.sh` assembles just the Worker bindings in `/run/salon/workerd.env` on a memory-backed
filesystem inside the app container. workerd reads that file with `--env-file`. The app and content origins,
owner login list, display name and agent token come from the stack settings. The MCP configuration supplies
`MCP_SERVERS`. The separate key file supplies `TOKEN_KEY` for OAuth encryption. Keep that key when restoring
or transferring the database. The volume holds ciphertext and cannot recover the key.

Tailscale terminates TLS and forwards plain HTTP with the original `Host`. The Worker compares that header
with the two configured hosts. Any other host gets 421. Switching from the local names (`https://app.localtest.me:8340`
/ `https://content.localtest.me:8340`, same site like production, behind the test proxy) to the real `*.ts.net` names is a
config change.

### Storage and migration

The app mounts the Docker volume `${APP}-workerd` at `/app/.workerd`. The `Platform` object named `main`
owns one SQLite database. Each artifact can also have an app room and a comments room, each with its own SQLite database.
The two Tailscale nodes keep their existing identities and routes separately from the app data.

The offline transfer reads a copy of the source through its own runtime, then
writes the application rows through the destination runtime into a new volume. Both runtimes use the same
Worker and SQLite classes. This preserves existing URLs, grants, sessions, registered passkeys, invitations,
approval state, versions, files, encrypted connections, event history and room archives. It also preserves
the counters for events and messages, even if a rollback archived the highest message number.
Anyone with a pending passkey prompt starts that prompt again. Keep the existing hostnames and token key.

`scripts/migrate.sh prepare CELLD_IMAGE WORKERD_IMAGE` builds the isolated transfer tool. Once writers
have stopped, `scripts/migrate.sh forward SOURCE_VOLUME NEW_VOLUME` imports the data. Use `reverse` with
a new target to return to celld after accepting writes on workerd. Reusing the old volume would lose those
writes. Follow the [migration guide](../MIGRATION.md) for the full sequence.

The transfer reopens the new store and compares its contents with the source before marking it migrated.
`scripts/up.sh` checks the store before replacing the app. A deployment with a legacy volume requires
a verified migration. Readiness opens the Platform object, so an HTTP listener alone cannot report success.

### Routes
App host (shell pages render from one bundle; the server decides access and passes boot data as JSON, no inline script):
- pages: `/`, `/signin`, `/invite/<token>`, `/v/<artifact>[?k=<link token>]` (the viewer)
- `GET /api/me`, `GET /api/artifacts` (owner/agent: all; guest: granted), `GET /api/view/<artifact>[?k=]` (current version + content URL)
- owner or agent: `GET /api/artifacts/<n>` (name, sharing, version, versions; the agent never sees the link, the owner gets
  `link`: the live link URL while sharing is `link`, read without rotating it; R2), `POST /api/artifacts/<n>/versions` (publish `{manifest, files}`)
- owner only: `POST …/rollback {version}`, `POST …/sharing {mode}` (→ `{url}` with a **new** link token for `link`, every time; R2),
  `POST …/link-write {on}`, `POST …/invites {label}` → `{url}`, `GET …/archive`, `GET /api/events[?artifact=]`
- sign-in: `POST /api/signin/owner` (tailnet header → owner session), passkeys: `GET /api/invites/<t>`,
  `POST /api/invites/<t>/options|verify|accept`, `POST /api/signin/options|verify`, `POST /api/signout`
- rooms (WebSocket): `/api/rooms/<artifact>/app`, `/api/rooms/<artifact>/comments` (the agent may join comments: gated view)
- agent only: `POST /api/mcp` (MCP: `publish_artifact`, `list_artifacts`, `get_comments`, `reply_comment`, `resolve_comment`)
- `POST /api/tools/<artifact>/<tool>[?k=]`: access, manifest, binding, pinned args, consent, then the MCP call (chunk 3)
- chunk 3: `POST /api/consent/<artifact> {version}`, `POST /api/connect/<server>/start {return}` (→ `{authorize_url}`),
  `GET /api/connect/callback?state&code` (OAuth redirect target), owner: `POST /api/artifacts/<n>/versions/<v>/approve`;
  `/api/view` also returns `consent` (viewer tools of this version, asked or not) and, for the owner, `approval`

The content host serves `GET /_sdk/artifact-sdk.js` and `GET /c/<cap>/<path>`. Other paths return 404.
A content URL contains `<artifact>~<version>~<expiry>.<HMAC>`. It expires after 12 hours or sooner if
the owner changes sharing or the version falls outside the current and latest approved versions. The
signature covers the link token without including it in the URL (R2). The signing key lives in the Platform
database. HTML requires an iframe request and SVG requires an image request. Opening either directly
returns 403 (R7).

### Rooms
The bake-off protocol, unchanged for clients: send any JSON object; the server stores it and broadcasts it with `seq`, `ts`
and now **`from`** (the authenticated viewer id: `owner`, `agent` or `g:<id>`; client values are overwritten). A link visitor's
socket (access only through the link, no grant; `Platform.access()` → `write` false) has no `from` and is read-only: it gets the history and every broadcast, and any frame it sends closes it (4003 "view
only"); the Worker never passes on a client-sent `x-room-from` (R10). **Unless the owner turns on "link visitors may write to the
room" for the page** (R11; `access()` → `roomWrite`): then a link visitor writes to the app room as `v:<hash of its
__Host-visitor cookie>` (one id per browser; without the cookie one per socket), still with no comments and no tools; the
switch closes app sockets. A sharing change closes both app and comments sockets (4012), so reconnecting
viewers must pass the access check again. On every connection and after a rollback the server sends `{type:"history", messages}`. Types starting with `$` are the platform's:
the room disconnects a client that sends one (4003). The platform sends none since T16. **A version that
declares viewer tools has a read-only app room** for everyone (DoD 6, T16), and every new version closes all app sockets
(4012) so each reconnects under the version its viewer now sees. <!-- Codex · 2026-12-14T18:01Z --> Limits are 64 KiB of UTF-8 per message including JSON syntax (close 4003), 100 messages per 10 s per socket (close 4008), and
**1 MiB per live room** (close 4009 "room full"; for pi's MCP tools a tool error). Each stored row counts as it appears in the
history frame (body + `from` + 64 bytes), so every history frame stays under 1 MiB; the archive does not count, so a rollback
frees space, and a rollback that would restore more than 1 MiB is refused (409). R4.
The shell owns the sockets. The artifact sees the app room only through the SDK.

The room accepts ordinary WebSockets. A connected room stays awake and keeps the identity, room kind and
rate counter for each socket in memory. Closing a socket removes those permissions before the close handshake
finishes, so queued frames cannot write under an old grant. A reconnect gets a fresh decision and history
from SQLite. A room without connected clients can go idle.

### Comments and pi (chunk 4)
`comments:<artifact>` is a room like the app room, but the Worker marks it (`x-room-kind`, kept in the socket session)
and the room runs every message through `checkComment()` (`src/worker/comments.js`): `comment {id, text, version?, forPi?}` by the
owner or an invited guest (`forPi: false`, owner only: "Send to agent" unticked); `forward {comment}` by the owner only; `reply {comment, text}` and `resolve {comment}` by pi only,
on a thread pi can see. Anything else closes the socket (4003) and is not stored. Writers: the shell (people) and the
Worker on pi's behalf (MCP tools → `Room.postComment`); never artifact code (DECISIONS.md A4).
**The gate:** `agentItems(messages)` is the only definition of what pi sees: The owner's threads (except those sent with `forPi: false`) and the ones he forwarded,
with replies and resolved state. pi's socket gets `{type:"history", messages: agentItems(...)}` on connect and after every
append, never the raw log; `get_comments` returns the same; the shell's "for pi" badge uses it too. Each item's `seq` is
the seq at which it became visible to pi, which the bridge compares with its last delivered seq.
**The bridge** (`integrations/pi/artifact-bridge.ts`): a session follows the artifacts it publishes or names in
`follow_artifact` (stored in the pi session; DECISIONS.md A14), joins their comments rooms with the bearer token, injects open items above the last delivered seq as one
follow-up message, then saves that seq in `artifact-bridge.state.json` next to the extension (all sessions of the install
share it, keyed by origin). Replay falls out of the history frame on every (re)connect; tested for a network drop (the
bridge reconnects by itself), a session stopped and resumed, a session killed and revived (real pi), a fresh session
that republishes and a fresh session that follows without republishing. Delivery is at least once.
**Comment pins**: the shell's 💬 button (only with `canComment`) sends
`comment.mode {on}` over the SDK port; the SDK then frames the hovered element and turns a click into
`comment.pick {text, rect}` (visible text, max 300 chars, and its box; never HTML). The shell takes a pick only while comment
mode is on, pins a composer there and, when the owner or a guest sends it, writes an ordinary `comment` whose text starts with
the quote (`> quote\n\ncomment`). "Send to agent" (pin and Comments panel) is a real box for the owner, on by default; unticked,
the comment carries `forPi: false`, stays out of pi's view and can be forwarded later like a guest's; guests get no box (the owner forwards). No re-anchoring, no pins on old comments.
Pages without the SDK (a hand-written `index.html` that skips it) get no comment mode.

### Versions
Every publish is an immutable version (files + manifest + the app room's `seq` at that moment). Rollback to vK creates a
new version with vK's files and sets the live room to exactly the messages with `seq <= room_seq(vK)`; the rest move to the
room's `archive` table (and come back if a later rollback includes them). Nothing is deleted; seqs are never reused.
Open viewers switch versions live: a new version closes the room's sockets, the shell reconnects, re-reads `/api/view` (on
every reconnect) and mounts a fresh iframe if the version changed (T16); the SDK re-sends the room state to the new frame.

## Tools (chunk 3)
How an artifact gets data: the page calls `artifact.tools.call(name, args)`; the shell posts it to `/api/tools/<artifact>/<name>`;
the Worker checks access, that the **served** version's manifest declares the tool, the binding, pinned args and consent; the
Platform object runs the call and logs it.
- **The owner's config, not the manifest, says where MCP servers are** (`infra/*.mcp.json`):
  `{"<server>": {"url", "auth": "none"|"oauth", "oauthOrigins"?}}`. A manifest tool names a configured server (publish refuses
  others). Production reads `infra/prod.mcp.json`.
- **Owner tools** (`binding: owner`) are named queries with pinned `args`; they run on the owner's account (`owner` connection, or
  none for `auth: none` servers). **Viewer tools** run on the signed-in viewer's own connection, only after that viewer's consent
  for this version, and make the page's room read-only (DoD 6, T16). **Both kinds** run for the owner and for guests with a grant
  while sharing is not private, so invited guests keep them on a link page; link visitors get none (the tool rule, R10).
- **Read-only** = the server marks the tool `readOnlyHint` (checked with `tools/list` on every call); publish refuses
  `access` other than `read`.
- **Connections**: one row per (subject, server) in `connections`, the whole OAuth state AES-256-GCM sealed (T3). OAuth with
  dynamic client registration + PKCE + `state` through the SDK; tokens refresh on a 401 (serialised per connection, T1); a failed
  refresh or a revoked grant → `not_connected` → the shell shows "Connect <server>".
- **Approval gate** (T6): guests and link viewers see the latest version the owner approved; a version with viewer tools, or with a
  changed owner-query set, waits for his Approve button (the owner bar lists its tools). `readContent()` serves the current
  and the latest approved version.
- **Consent** (T5): the shell shows a dialog before the first viewer-tool call of a version; the frame's calls wait for the
  answer; "not now" answers `declined` to the page without calling anything.
- **Call log**: `tool-call` events (`/api/events?artifact=`): tool, server, binding, `account` (`owner via studio`,
  `g:<id> via items`), ok/error, duration.

### Errors across object calls

When an HTTP or MCP request crosses a Durable Object boundary, workerd drops custom error properties.
`UserError` carries a status in the name of a `DOMException`. The Worker recognizes its own local refusals
and that name on remote exceptions. HTTP callers get the intended status and message. MCP callers get
a tool error. Other exceptions go to the server log and return a generic 500.

## Security model

**Same site, separate origins.** `ts.net` is the Public Suffix List entry, so both production hosts
(`artifacts-app.<tailnet>.ts.net`, `artifacts-usercontent.<tailnet>.ts.net`) are the *same site*: SameSite cookies protect
nothing between them, and the content host counts as a same-site attacker. Nothing here relies on SameSite. The local
test hosts are same-site too (`app.localtest.me` / `content.localtest.me`; the browser reports `Sec-Fetch-Site:
same-site` for the frame request, tested).

**Who is who** (`identify()` in `index.ts`; the tailnet header is *not* identity):
- **Owner:** a session cookie `__Host-session` with subject `owner`, minted only by `POST /api/signin/owner` (the
  `/signin` page's button). That route needs `Origin == APP_ORIGIN` and the tailnet header: `Tailscale-User-Login` in
  `OWNER_LOGINS` and **no** `Tailscale-Funnel-Request`. Tailscale v1.104.7 `ipn/ipnlocal/serve.go`
  (`addTailscaleIdentityHeaders`) deletes client-sent copies of both headers, sets `Tailscale-Funnel-Request: ?1` on public
  (Funnel) traffic and the login only for tailnet users (not for tagged nodes); the marker check is defence in depth.
  Tailscale attaches the header to every request from the owner's devices, which is why it counts nowhere else.
  **On Funnel traffic an owner session counts as not signed in** (`identify()`, the one place): no owner actions, no
  reads, no rooms; the shell shows "not signed in" (R1).
- **Agent (pi):** `Authorization: Bearer <AGENT_TOKEN>` → identity `agent`: list, details, publish, the MCP endpoint, and
  its gated view of each comments room (see *Comments and pi*); nothing else; refused entirely on Funnel traffic.
- **Guest:** passkey (WebAuthn, `@simplewebauthn/server` 14.1, discoverable credential, rp = app host) registered through a
  one-use invite link (14 days). An atomic update claims the invite once (R8). Sign-in and registration
  share a SQLite table of challenges, so an idle eviction during a prompt is harmless. A challenge lasts
  five minutes. Verification consumes it in one database operation, even if the answer is wrong. Each
  new prompt clears expired rows and keeps at most the newest 1,000 pending challenges including itself.
  A successful sign-in sets the same `__Host-session` cookie with subject `g:<id>` (HttpOnly, Secure,
  SameSite=Lax, host-only, 30 days, stored hashed). A signed-in guest can accept another invite without
  registering a new passkey.
- **Link viewer:** no identity at all: the link token (`?k=`, 32 chars) on every request; **views only** (the owner's spec): a read-only room socket, no tools, no comments (R10); app-room writes only while the owner's per-page switch is on (R11). The same holds for a signed-in guest who opens a page
  through its link without a grant for it; invited guests on a link-mode page keep writing. Every sharing change makes a new token (valid as a link only in `link` mode), so a revoked
  link stays dead and old file URLs end with it (R2).
- **After sign-in** the shell returns only to a `return` URL whose resolved origin is the app's own (R6).

**What each may do** (`Platform.access()`): owner and agent see everything; `invited` → also guests with a grant;
`link` → also anyone presenting the link token, to view only (no room writes unless the owner's switch is on (R11), no tools, no comments; R10; invited guests keep
writing and their tools); `private` → owner (and agent) only. No
access answers 404 (existence is not revealed). Owner tools run only their pinned arguments (`args` in the manifest);
any arguments from the page are refused (`args_pinned`).

**Only Tailscale should reach the production Worker.** Anyone who can send requests directly to workerd can
forge the identity header at the sign-in route. Prod publishes no host port; the only other client of
`artifacts-app:8080` is the usercontent container's tailscaled. Local mode publishes `127.0.0.1:8341` for the tests (the
test proxy plays tailscale serve, including TLS).

**Cross-origin writes (CSRF / cross-site WebSocket):** every non-GET request and every WebSocket handshake on the app host
must carry `Origin == APP_ORIGIN` (or no Origin: a non-browser client, which holds no ambient credential) and no
`Sec-Fetch-Site` other than `same-origin`/`none` (so `same-site`, i.e. a request from the content host, is refused
too). The OAuth callback completes an existing flow on GET. A writable visitor page can also set a visitor cookie.
Both hosts send `Referrer-Policy: no-referrer`.

**The artifact sandbox:** `/v/<artifact>` embeds `<iframe sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer">`
from the content host (another origin; same site in production, see above).
- Content CSP: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:;
  connect-src 'none'; frame-ancestors <app>; form-action 'none'; base-uri 'none'; object-src 'none'; frame-src 'none';
  child-src 'none'; worker-src 'none'; manifest-src 'none'`. Tested: `fetch` (same origin, app host, a canary host), WebSocket and an image
  from the canary are blocked; the canary logs nothing. XHR, `sendBeacon` and foreign scripts fall under the same
  directives but were not tried separately.
- Shell CSP: `… frame-src <content origin>; connect-src 'self'; frame-ancestors 'none' …`. **`frame-src` also governs
  navigations of the child frame**, so a frame that navigates itself to any other origin (a canary, or the app host) is
  blocked before the request leaves the browser (Chrome: "Framing '…' violates … frame-src").
- Sandbox: no popups, no top navigation, no form submission. Artifacts must not use `<form>` submission (the ported list
  uses a button + Enter).
- No cookies: the session cookie is HttpOnly, host-only on the app host and `__Host-` prefixed, so content-host JS can
  neither read it nor set or shadow it (a `__Host-` cookie cannot carry `Domain`); the content host never reads identity.
  Tested on same-site hosts: seven read/set/shadow attempts, including cookies for the shared parent domain. Those do
  reach the app host (`session`, `__Secure-session`), but none can be or replace `__Host-session`, and the app ignores
  them. The Worker reads only a cookie named exactly `__Host-session`, at the start or after `; ` (R9).
- The SDK is the only channel: after the SDK's `hello`, the shell hands the frame a private `MessagePort` and accepts
  exactly three requests on it: `room.send` (to the app room, stamped with this viewer's id by the server),
  `tools.call` (tool name URL-encoded into `/api/tools/<artifact>/<tool>`; the server checks the manifest) and
  `comment.pick` (only in comment mode: text and box pre-fill a composer the viewer must still send; comment pins). Anything else is dropped. There is no path from the artifact to the comments room.

**Outbound requests.** The Platform MCP client uses `gatewayFetch` for both tool calls and OAuth. It allows
the selected server's origin and its declared `oauthOrigins`, with an exact scheme, hostname and port match.
Redirects are handled manually. This check also applies when a server supplies OAuth discovery URLs.

workerd normally permits outbound connections to public IPs. For a server configured at
`host.docker.internal` or `gateway.docker.internal`, `scripts/workerd-config.mjs` generates a configuration
that additionally permits the selected gateway's IPv4 address only. The local Docker tests use their fixture
gateway and native tests use loopback. The origin check still applies to every MCP request.

**OAuth tokens** stay in the Platform object. Tools return results to the page. The database stores each
connection encrypted with the separate token key. Tests scan the store for known test tokens and check that
the scanner also finds a known artifact name.
**OAuth callback** is the one GET with an effect; it completes only a flow started by the same signed-in subject (`state`
bound to the row, 10 min, single use).

**W3c cross-viewer attack:** its C1 half (an artifact *server* stashing one viewer's capability and using it in another
viewer's request) has nothing to run against: v1 has no artifact server code. Its C3 half (artifact JS calling platform
endpoints as the viewer) is tested: CSP blocks the calls (negative control: without the content CSP the fetches go
through), and a write arriving from the content origin *with* the viewer's session cookie is still refused by the Origin
check (tested with a direct request). In production the browser *does* attach the cookie to such a request (same
site), which is why the Origin check, not SameSite, is the guard.

## Residual risks (known, accepted or open)
1. **WebRTC exfiltration: the remaining residual channel.** No CSP directive governs `RTCPeerConnection`
   (`webrtc 'block'` had no effect in Chrome 157), and the sandbox does not block it. A CSP-locked artifact sent
   `SECRET-DATA-viewer-g123` as a TURN `USERNAME` to a UDP server it chose. Anything the artifact can see (room contents, the viewer's id and name, tool
   results in chunk 3: The owner's data for use case A, the viewer's data for B) can leave this way. A DNS variant
   (`stun:<data>.attacker.example`, data in the lookup) is likely too but **untested**.
   *What we rely on:* artifacts are written by the owner's own agents, not by strangers; the sandbox and CSP stop accidents
   and the common exfil paths, not a determined author. *What would close it:* no CSP directive exists. A hardened
   removal does **not** hold: CSP `frame-src`/
   `child-src`/`worker-src 'none'` plus a first script that deletes ~20 RTC globals non-restorably and scrubs child frames
   (patched `contentWindow`/`contentDocument` getters, a MutationObserver). Held: restoring the deleted global, `contentWindow`
   of a new frame, `data:`/`blob:` frames, workers, `window.open`, and a scan of all 1,240 `window` properties found no peer-connection
   constructor (only RTC event classes and `RTCRtpScriptTransform` remain, none can connect). **Bypassed,
   data arrived:** reading `window[i]` of a just-inserted `about:blank` frame (synchronous, before any observer runs; indexed
   frame access cannot be patched), and `document.write` into such a frame. Closing that would mean patching every DOM
   insertion path, an arms race. Closing it would need
   control outside the page. Untested ideas: a managed-browser policy that disables WebRTC (an IP-handling policy may
   not stop TURN to arbitrary servers), or not giving artifacts data worth stealing. **Accepted by the owner for use case B with
   invited guests, to revisit 🔁** (a leak needs a malicious page from his own agent).
2. **Same-origin self-navigation:** `frame-src` allows the frame to navigate within the content host, so data in such a URL
   reaches only the platform's own content host (404, not logged, not readable by artifacts); shown by a probe. Not a leak to a third party.
3. **Server isolation.** Only Salon's Worker runs in workerd. Artifact code runs in the browser. Running
   untrusted server code would require a separate isolation review.
4. **Content capability URLs** are bearer links: anyone holding one can read that version's files (not the room) for up
   to 12 h, while the version is current or the latest approved version and sharing stays unchanged. They appear only in the shell page of a viewer
   with access. A file URL opened top-level serves no HTML or SVG (R7), but its JS/CSS/JSON/text answer as text.
5. **Owner access depends on the tailnet route.** The app must receive the owner's login header over the
   tailnet. A request that arrives through public ingress cannot use an owner session. The local test proxy
   models those paths, so check both hostnames and owner access on the actual deployment too.
6. **The local test hosts depend on public DNS** (`*.localtest.me` → loopback, someone else's zone). Global setup refuses
   to run unless both names resolve to `127.0.0.1`/`::1` only, so the tailnet marker and cookies cannot leak to another
   host; without DNS the suite cannot run. The proxy cannot check a deployment's Tailscale configuration.
7. **All artifacts share the content origin and its storage** (spec): artifact A can read or plant data in B's
   `localStorage`/IndexedDB/cookies on the content host. It follows from the shared origin; not tested separately.
   Nothing of the platform is stored there.
8. **Room rate caps are per socket:** a viewer can open several sockets to get more than 100 messages per 10 s. The
   total is capped (1 MiB per live room, R4), which turns the old growth problem into an availability one: **anyone who
   may write to a room (the owner, pi, invited guests; link visitors only while the owner's switch is on, R11) can fill it in seconds, and then
   nobody can write until the owner rolls back** (accepted, R4). The comments room likewise (invited
   guests). A sender with a large upload already in flight may miss the close frame. The storage cap
   holds even if the client never receives code 4009.
9. **A forwarded guest comment is a prompt for pi.** the owner's forward is the only gate; the text reaches pi as a user
   message (quoted, labelled "by a guest, forwarded by the owner"). The agent token sits in pi's environment, where any tool
   pi runs can read it (it works only from the tailnet).
10. **pi delivery is at least once, per install:** a crash between injecting and saving the seq re-delivers; two pi
   sessions following the same artifact both receive a new comment. A session that has neither published nor followed an
   artifact gets none of its comments; following never stops another session (DECISIONS.md A3, A14).
11. **pi's socket learns that the comments room changed** (it gets a frame after every append, also a guest comment's),
   though not what changed.
12. **The container may have network access beyond the Worker.** The MCP origin checks and workerd's
    network settings apply to the Worker. They do not restrict other container processes or the Docker host.
    Check those routes separately, especially when the host can reach the tailnet.
13. **Cookie handling depends on both hosts and the runtime.** The Worker recognizes the exact
    `__Host-session` cookie name (R9). The old runtime could discard an entire cookie header containing
    a non-ASCII byte ([celld issue 327](https://github.com/denoland/celld/issues/327)). That observation
    was specific to celld. Keep testing the shared-domain cookie boundary on runtime changes.
14. **Any program or container on the owner's devices can sign in as owner** (review F1). The owner sign-in trusts the tailnet
   identity header, and every process on the host (pi, other containers, other user accounts) reaches the platform as
   the owner's device. So "pi is never owner" and the guest-comment forward gate are conventions, not enforced. **Accepted by
   the owner, to revisit 🔁**: agents overstepping and prompt injection are out of his threat model; the closing
   option is an owner passkey.
15. **A flood of anonymous sign-in starts** (`POST /api/signin/options`, ~1,000 per ceremony's duration) ends other
   people's passkey ceremonies in progress ("sign-in attempt expired, try again") while it lasts; it stores nothing beyond
   1,000 rows (R5).

16. **Tool data and WebRTC (chunk 3 makes 1. concrete):** a page that receives the owner's data (use case A) or a viewer's own data
   (B) can send it out over WebRTC. What limits it: The owner approves every version with viewer tools or new owner queries (and
   sees its tools), viewers consent per version, and pages come from the owner's agents.
17. **The approval gate reviews tool lists, not code:** a version with only unchanged owner queries is approved at publish, so
    new code can show the same owner data differently (e.g. send it over WebRTC). Viewer-tool pages always wait for approval.
18. **A configured server is trusted with what it returns** (tool results go to the page as is; `readOnlyHint` is the server's
    own claim).
19. **Live rooms use memory while clients are connected.** workerd can unload idle objects. Ordinary
    sockets keep their room awake until disconnect. The 1 MiB history cap bounds the live message history
    of one room. It does not bound the number of open rooms or the total memory they use. The Docker
    memory limit is 2 GiB (`scripts/stack.sh`).
20. **One vote per phone is best effort** (R11). A link visitor who may write has no identity: its id is a hash of a cookie
    the platform sets, so clearing cookies, a private window, a second browser or a raw socket without the cookie (an id per
    socket) each count as a new voter, and nothing limits how many. Writes stay capped per socket and per room (residual 8):
    while the switch is on, anyone with the link can fill the room and stop the poll until the owner rolls back.
    Disk usage includes archived messages and SQLite's write-ahead logs. Pages should count the last message
    per `from` and treat totals as indicative.

## Tests for a runtime change

Run the [local test suite](../README.md) with an isolated store. `tests/identity.spec.mjs` holds a real
browser passkey response for 16 seconds, verifies sign-in and rejects a replay. `tests/review.spec.mjs`
checks HTTP and MCP refusals, eviction of the oldest challenge and actual storage growth during 2,000
anonymous starts. Its 8 MiB growth limit applies to that workload. Total database size depends on the stored
data. `tests/room.spec.mjs` checks both close directions and restores history after an idle connection.
`tests/loop.spec.mjs` checks bridge reconnects and replay.

`tests/ops.spec.mjs` covers store checks and restart behavior. `tests/negative-controls.sh` uses native
workerd to verify that removing a guard breaks its test. A migration rehearsal on a copy is a separate
check of the data transfer.
