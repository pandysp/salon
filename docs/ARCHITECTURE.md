# Salon architecture

A page (an *artifact* in the API) is a set of static files and a manifest. Page code
runs in the browser. The **shell** is Salon's trusted interface around the page. It
opens the room sockets, shows comments and handles requests from the page's SDK.

One Worker in Docker serves two hosts. Tailscale terminates TLS on each and forwards
HTTP with the original `Host`. The Worker routes by that header and rejects unknown
hosts with 421. The separate origins keep page scripts out of the shell's DOM.

See the [security model](#security-model) for access rules, [decisions](DECISIONS.md)
for trade-offs and the [migration guide](../MIGRATION.md) for celld installations.

For example, publishing the shared list saves a version of its files. The shell
gets a signed file URL from `/api/view/<artifact>` and opens it in an iframe. Checking an item
sends a room message through the SDK. Other tabs replay those messages to build
the same list. A forwarded comment can prompt pi to publish new files. When guests
switch to the approved version, the room still holds their edits.

## Map

```text
Browser over HTTPS
  ├─ App host      → artifacts-app Serve/Funnel         → 127.0.0.1:8080
  └─ Content host  → artifacts-usercontent Serve/Funnel → artifacts-app:8080
                          Both reach the same workerd process (0.0.0.0:8080)
                            ├─ Platform "main" → configured MCP servers
                            └─ Room "app:<artifact>" or "comments:<artifact>"
```

A Durable Object pairs code with private storage. Each has a SQLite database. `Platform` stores guests, passkeys,
invites, sessions, sharing rules, immutable versions and files, events, encrypted
MCP connections and consent. Each `Room` stores its own message history.

| Where to look | Responsibility |
|---|---|
| `src/worker/index.ts` | HTTP and WebSocket routes, identity, origins and content security policies |
| `src/worker/platform.ts`, `room.js` | Platform and Room objects |
| `src/worker/errors.ts` | Expected HTTP and MCP errors across object calls |
| `src/worker/tools.ts` | MCP configuration, allowed origins, encryption and client calls |
| `src/worker/transcribers.ts` | Dictation providers, response limits and errors |
| `src/worker/comments.js` | Comment validation and pi visibility rules shared with the shell |
| `src/worker/mcp.ts`, `integrations/pi/artifact-bridge.ts` | pi's MCP endpoint, local builds, comment delivery and replay |
| `src/shell/main.jsx` | Solid 2 shell, sign-in, invitations, viewer, owner controls and SDK messages |
| `src/sdk/artifact-sdk.js`, `anchor.js` | Plain JavaScript API, comment gestures and marker positions |
| `lib/bundle-artifact.mjs` | `bundleArtifact(dir)` packages Solid 2 or static pages for publishing |
| `scripts/build.mjs` | Builds `app/worker.js` with the shell and SDK embedded |
| `infra/`, `scripts/stack.sh` | Image and configuration for `up.sh`, `down.sh` and `status.sh` in local and production modes |
| `artifacts/` | Shared list, owner queries (`studio-status`) and viewer tools (`my-items`, `attio-companies`) |
| `tests/` | Playwright, test proxy, adversarial fixtures, MCP servers and negative controls |

### Hosts and config

Local tests use `https://app.localtest.me:8340` and `https://content.localtest.me:8340`
behind a proxy. Production uses two `*.ts.net` hosts on a private Docker network.
Switching hostnames requires no code changes.

`scripts/up.sh` mounts the stack settings, `infra/*.mcp.json` and token key read-only.
`scripts/worker-env.sh` writes the Worker bindings to `/run/salon/workerd.env` in memory.
workerd reads them with `--env-file`. The stack supplies both origins, owner logins,
display name, agent token and dictation settings. The MCP file supplies `MCP_SERVERS`.
Keep the separate `TOKEN_KEY` when restoring the database. The volume stores encrypted
connections. You cannot recover the key from it.

Setup requires `TRANSCRIBER`. The Worker checks the provider and its required settings
before serving any request, so invalid settings fail readiness. Use `none` to disable
[dictation](../README.md#dictation-transcription-services).

### Storage and migration

The app mounts `${APP}-workerd` at `/app/.workerd`. Production uses
`artifacts-app-workerd`. Keep `artifacts-app-ts` and `artifacts-usercontent-ts` for
the two Tailscale identities. Changing hostnames can break passkeys, cookies, links
and pi replay. Upgrades keep the content node and its Serve routes. External media
and pi's local replay position live outside Salon's database.

celld and workerd have different storage layouts. The [offline transfer](../MIGRATION.md)
uses the same Worker and SQLite classes on both sides (see
[runtime decisions](DECISIONS.md#runtime-change-on-2026-12-14)).

1. `scripts/migrate.sh prepare CELLD_IMAGE WORKERD_IMAGE` builds the transfer image.
2. With writers stopped, `scripts/migrate.sh forward SOURCE_VOLUME NEW_VOLUME` reads
   a copy through celld and writes rows through workerd. It preserves URLs, grants,
   sessions, registered passkeys, invitations, approvals, versions, files, encrypted
   connections, events and room archives. Event and message counters survive even
   when the highest message number is archived. Restart pending passkey prompts.
3. The tool reopens the target, compares SHA-256 digests of the schema, rows and
   counters, and checks that the source stayed unchanged before marking success.
4. To return to celld after workerd takes writes, use `reverse` with a fresh target.
   The original volume lacks those writes.

Before replacing the app, `scripts/up.sh` requires a completion marker and a valid
Platform database header for an existing store. If the celld volume exists, the
migration must match its fingerprint. Only a new installation can start empty.
Readiness opens `Platform.main`. Check both hosts, an existing link and room history
after deployment.

### Routes

The app host serves one shell bundle with JSON startup data and no inline scripts.
The viewer opens at `/v/<artifact>[?k=<link token>]`. Other pages are `/`, `/signin`
and `/invite/<token>`.

| App route | Purpose |
|---|---|
| `GET /api/me`, `GET /api/artifacts` | Identity and page list. Owner and pi see all pages. Guests see their non-private grants. |
| `GET /api/view/<artifact>[?k=]` | Served version, content URL, room write access and viewer-tool consent state. Commenters get `people` by room ID. The owner gets `approval`. |
| `POST /api/signin/owner`, `POST /api/signout` | Start an owner session or end a session |
| `GET /api/invites/<t>`, `POST /api/invites/<t>/{options,verify,accept}` | Inspect an invite, register a passkey or accept with a guest session |
| `POST /api/signin/{options,verify}` | Passkey sign-in |
| `/api/rooms/<artifact>/app`, `/api/rooms/<artifact>/comments` | WebSockets for shared state and comments |
| `POST /api/mcp` | pi only. `publish_artifact`, `list_artifacts`, `get_comments`, `reply_comment`, `resolve_comment` |
| `POST /api/tools/<artifact>/<tool>[?k=]` | Call a declared tool |
| `POST /api/consent/<artifact> {version}` | Allow viewer tools for one version |
| `POST /api/connect/<server>/start {return}`, `GET /api/connect/callback?state&code` | Get `authorize_url` and finish OAuth |
| `GET /api/events[?artifact=]` | Owner event log |

Under `/api/artifacts/<name>`, the owner and pi can read details with GET and publish
`{manifest, files}` with `POST /versions`. Details include name, sharing and version
history. Only the owner gets the live `link` without rotating it (R2).

- Owner only — `POST /rollback {version}`, `POST /versions/<v>/approve` and `GET /archive`.
- Owner only — `POST /sharing {mode}` returns a fresh `url` in link mode, even when
  already in that mode. `POST /link-write {on}` controls visitor writes.
  `POST /invites {label}` returns an invite `url`.
- People who may comment — `POST /dictate` when dictation is enabled.

The content host accepts GET and HEAD for `/_sdk/artifact-sdk.js` and `/c/<cap>/<path>`.
Other paths return 404. The signed file token `<artifact>~<version>~<expiry>.<HMAC>`
expires after 12 hours, a sharing change or when the version is neither current nor
latest approved. The Platform database holds the signing key. The signature covers
the link token without revealing it (R2). HTML requires an iframe request and SVG
an image request. Opening either directly returns 403 (R7).

### Rooms

The shell owns the WebSockets. The page uses the SDK to send JSON objects to its
app room. The room stores and broadcasts each message in order, overwriting `seq`,
`ts` and `from`. On connect, reconnect and rollback it sends `{type:"history", messages}`.
Types starting with `$` are reserved. Salon sends none (T16).

The Worker strips any client-supplied `x-room-from`. Writers get `owner`, `agent`
or `g:<id>`. Read-only sockets receive history and broadcasts but close on any write
(R10). With link writes enabled, a link visitor gets `v:` plus a hash of the
`__Host-visitor` cookie, or a fresh ID per socket without a valid cookie (R11).
Viewer tools make the app room read-only for everyone on that version (DoD 6, T16).

| Limit | Result |
|---|---|
| Invalid object, reserved type, read-only write or over 64 KiB of UTF-8 including JSON syntax | Close 4003 |
| Over 100 messages per socket in 10 seconds | Close 4008 |
| Over 1 MiB per live room | Close 4009 or return an MCP tool error |
| Rollback would exceed 1 MiB | HTTP 409 |

Each room, app or comments, counts every stored body plus `from` and 64 bytes for framing
to keep its live history under 1 MiB (R4). Rollback frees space only in the app room;
a full comments room has no equivalent recovery.
Archived messages do not count. Ordinary WebSockets keep a room awake. The room tracks
identity, room kind and rate per socket in memory and drops permissions before the
close handshake finishes. Queued frames cannot write under an old grant. A room
with no connections can go idle.

### Versions

Each publish saves immutable files, a manifest and the app room's current `seq`.
Rolling back to version K creates a new approved version with K's files and manifest.
The app room keeps exactly the messages with `seq <= room_seq(K)`. Later messages
move to `archive` and earlier archived messages return. No message is deleted or
number reused. Comments stay intact.

Publish, rollback, approval and the link-write switch close all app sockets (4012).
Sharing changes close both rooms so a guest loses comment access when a page goes
private (X1). Each reconnect checks permissions again. The shell rereads `/api/view`,
mounts a new iframe if the version changed and sends the room state to it (T16).

### Comments and pi

The shell sends people's messages to `comments:<artifact>`. The Worker sets
`x-room-kind` and calls `Room.postComment` for pi's MCP tools (A4). The page has
no channel to this room. `checkComment()` in `src/worker/comments.js` validates
every write. Comments and replies must contain nonblank text of at most 4,000
UTF-16 code units. Invalid socket messages close the socket (4003) without storage.

| Message | Who can send it |
|---|---|
| `comment {id, text, version?, anchor?, forPi?}` | Owner or invited guest |
| `reply {comment, id, text, forPi?}`, `resolve {comment}` | Owner and invited guests on any thread. pi only on threads it can see |
| `forward {comment, reply?, seen}` | Owner only. Forward a reply only in a thread pi already sees |
| `edit {comment, reply?, text}` | Author of the comment or reply, excluding pi |
| `edit {comment, anchor}`, `delete {comment}` | Thread author or owner |

Link visitors have no comments socket or panel. **Resolve all** sends one `resolve`
per open thread. Repeats store nothing and leave the socket open, so concurrent
resolutions are harmless. A reply leaves a resolved thread closed. pi is instructed
to resolve only on request. The server does not enforce that instruction (C1, C2).

Deleted threads accept no further messages. Comment IDs stay unique across the full
log. Live clients see the deletion. On reconnect, `peopleView()` excludes the thread
and its deletion event. Storage retains the log, including earlier edits (X6).

#### What reaches pi

`agentItems(messages)` defines pi's view for sockets, `get_comments`, reply and
resolve permissions, and the shell's **@pi** badges. pi sees its own replies,
owner messages sent to pi, explicitly forwarded messages and resolution status.
The room sends this filtered history on connect and after every append.

- Only the owner can set `forPi: false` by clearing **Send to agent**. New comments
  start checked and remember the last sent choice in this browser’s localStorage under
  `salon:send-to-agent:<viewer id>` (C9). Guests have no checkbox.
- Replies default to checked in threads pi sees (“What do you want to edit?”) and
  unchecked elsewhere (“Add your comment”). If pi lacks the thread, the shell saves a
  checked reply before forwarding the thread. pi gets one request with context. The
  shell shows “pi is working…” until pi answers the latest request (C7).
- **Forward to pi** sends a held message or guest contribution. `seen` must match
  `lastChange()` for that item. If the guest edited it in transit, the owner must
  review it again (X9). A subsequent guest edit or pin move clears the forward
  without notifying pi. The item, or the whole thread for a root comment, disappears
  from pi's view until forwarded again. Owner edits to visible items reach pi
  immediately (X4).
- Deleting a thread ever visible to pi leaves a record with its ID and sequence
  numbers, even after a guest edit cleared the forward (X10). `get_comments` omits
  these records. The bridge sends a stop notice for each new deletion, even if pi
  skipped the original request or missed a later forward while offline (X8, X12).
  Threads never visible to pi leave no trace in its view.

#### Delivery and replay

The [bridge](../integrations/pi/artifact-bridge.ts) saves followed pages in the pi
session (A14). It opens one bearer-authenticated comments socket per page. The
replay position lives in `artifact-bridge.state.json` beside the extension, or at
`ARTIFACTS_BRIDGE_STATE`. All sessions of an installation share it by origin and page.

`openedSeq` marks when the thread became visible to pi. A reply's `seq` reflects its
creation or forward, no earlier than `openedSeq`. The thread's `seq` tracks the latest
request or change. pi's own replies do not count as new work.

The bridge batches new work above the saved position into one follow-up message,
then saves the highest sequence number. On reconnect it reads the full history again.

| What changed | What the bridge sends |
|---|---|
| First delivery of an open thread | Comment with visible replies as context |
| First delivery of a resolved thread | Skip it unless someone asked for work after resolution. Deliver later requests as replies or a later forward as a comment marked resolved |
| New request in a known thread, even if resolved | New replies with the earlier thread as context |
| Edits or a moved pin | One “thread changed” notice with the latest value per target (X8) |
| Deletion | “Stop working on it.” A batch of deletions alone carries no instructions to edit or reply |

Replay covers network drops, stopped or killed sessions, and new sessions that
republish or follow a page. Delivery is at least once per installation.
**Stop followers before deploying** and restart them with the matching extension
([step 4](../README.md#publish-from-pi-authoring-loop), X5). An old bridge can
mistake a deletion for a new comment. The current bridge validates each item,
including `text`, `anchor` and `reply` changes, reply IDs and anchor fields (X11).
On mismatch it reports one error per affected page until a valid frame arrives.
It delivers nothing from that frame and keeps the replay position.

#### Sending and reading comments

Each composer freezes one submission until the room echoes it or reconnect history
settles it. A refusal or unconfirmed write preserves the draft and shows an error.
A missing write may have been deleted, so check before resending. When an owner reply
also forwards a thread pi lacks, the shell tracks both writes: if only the reply lands,
it reports the partial send so the owner can retry with **Forward to pi**, and it ignores
any forward stored before that reply (X12). Errors outside a composer appear in one room notice.

Edits and pin moves have no submission ID. Confirmation requires an identical edit
by the same viewer with a sequence number above the last one seen at submission.
**Move pin** proposes a location from page data. Only **Move here** saves it.

The comments panel shows author, age (`now`, `5m`, `1h`, `2d`, `3w`), **@pi** status,
collapsed replies and a resolve button. Version stays in the data. The shell refreshes
`people` when an unknown guest writes. **Show resolved** defaults to off.

#### Comment pins

Pages need the SDK for comment mode. For viewers with `canComment`, the comment
button sends `comment.mode {on}` and `comment.pickSelection`. The SDK outlines the
hovered element and sends `comment.pick {anchor, rect}` for a click, selection or
drag. The anchor describes the location. The rectangle positions the composer.
Only the viewer can submit the comment (C4, C8, C10).

- **Click.** The anchor includes a path, signature, label and pin. The background
  uses an empty path. After any pick the outline stays hidden until the pointer moves.
- **Text.** Releasing a changed selection sends `anchor.span {start, quote}` and
  suppresses the following click. The button also picks an existing selection,
  skipping whitespace and the last pick. The composer sits below the end of the
  selection and shows the location and a grey quote bar.
- **Area.** Press the primary button on empty space or hold Shift to drag. The page
  gets no gesture, selection or focus change. Past a 5 px diagonal the SDK reports
  `comment.box {box: {rect, corner}}` changes at most once per frame. Release sends
  `anchor.region {x0, y0, x1, y1, kids?}` and `corner`. Escape cancels the drag, as does
  losing focus, losing the button press or scrolling a container around the start.
  The SDK clears the box with `{box: null}`. The shell draws a dashed amber outline
  with a dot at the start. The composer at the end shows a label when available
  above “Selected area”. Only a drag inside the page can create a region.

A draft avatar marks the pick. Focus gives the card a thin blue border. The send
arrow is grey while empty. Escape closes the composer and another click picks
again. Dictation adds a microphone to the pin composer and reply fields when enabled.

For open threads with anchors the shell sends the full set in
`comment.locate {anchors: [{id, anchor}]}`. The SDK answers with `comment.located {at: [...]}`.
It checks again on DOM changes, resize, scroll, body size changes and resource loads
(including late images in a fixed-height body). Updates go out at most once per
frame, only on change. Leaving comment mode clears the set, observers, markers and card.

The shell places the bottom-left of each avatar at the reported point. For text it
uses the top-right of the last quote rectangle when available. Hidden anchors and
page-level comments stay in the panel. Hover previews the thread. Clicking the marker
or its panel row opens one card with a quote, “Selected area” or element label,
replies, resolve and a menu with forwarding for the owner. Selecting a thread in the
panel enables comment mode. Close the card with × or Escape.

Only the open thread shows its saved yellow text highlight or dashed region. The SDK
rebuilds the region from the current element box and saved fractions. For a draft the
shell requests the reserved ID `draft:pin` to draw the highlight without a saved marker.
Comment IDs cannot contain a colon, so they cannot collide with that ID.
The SDK hides the native selection with `::selection`. It reappears when the draft
leaves the request, on the next press or key in the frame, or when the selection
changes. A saved thread on the same range cannot keep it hidden.

`resolveAnchor`, `markerPoint` and `resolveSpan` live in `src/sdk/anchor.js`.
`tests/anchors.spec.mjs` and `tests/anchors-ranges.spec.mjs` run without a stack.
Cases outside the test vectors rely on inference. A short element identified only
by its tag can match the wrong copy after an insertion. This risk is accepted (E13).

pi gets an escaped `<salon-place from="the page">` block with `Place:`, `Tag:` and
`CSS path:` where available (X14). `Quoted text:` escapes line breaks as `\n`.
`Area:` gives percentages of the element's box and a count of covered children.

`tests/smoke/anchors-smoke.mjs` runs the same flows against a real pi session: element,
text-range, edit and delete comments.

## Tools

A page calls `artifact.tools.call(name, args)`. The shell posts to
`/api/tools/<artifact>/<name>`. The Worker checks access, the **served version's**
manifest, binding, arguments and consent. The Platform object calls the server and
logs the result.

The owner configures server names, URLs, `auth` (`none` or `oauth`) and optional
`oauthOrigins` in `infra/*.mcp.json`. Publishing rejects unknown servers and access
other than `read`. Every call checks `readOnlyHint` via `tools/list`.

| Binding | Account and arguments | Effect |
|---|---|---|
| `owner` (A) | Owner connection or no credentials for `auth: none`. Only fixed manifest `args`. Caller arguments fail with `args_pinned`. | Invited guests can see the same results. |
| `viewer` (B) | Signed-in viewer's connection after consent for this version | The app room is read-only for everyone on that version (DoD 6, T16). |

Invited guests keep both kinds of tools when sharing switches to link mode. Link
visitors get neither (R10). The owner sees the current version and its tools.
Guests and link visitors see the latest approved version. A version with viewer
tools or a different set of owner queries waits for **Approve** (T6).

Before the first viewer-tool call, the shell asks for consent and holds pending calls.
“Not now” returns `declined` without calling the server. Consent applies only to
the version shown in the dialog. A stale yes gets 409 and a newer dialog stays
open (T5). After the wait the shell rechecks the requesting frame's port. Replacing
the frame drops pending calls, results and “Connect” prompts (X2). Until replacement,
the old frame can still ask under the newly served manifest (X3).

Each `connections` row holds one account's OAuth state for one server, encrypted
with AES-256-GCM (T3). The SDK uses dynamic client registration, PKCE and `state`.
A 401 triggers token refresh. Calls run serially per connection to avoid races
when tokens rotate (T1). A revoked grant or failed refresh returns `not_connected`
and the shell offers `Connect <server>`.

`GET /api/events?artifact=` lists `tool-call` events with tool, server, binding,
account (e.g. `owner via studio` or `g:<id> via items`), outcome and duration.

### Errors across object calls

workerd drops custom error properties across Durable Object calls. `UserError`
encodes the status in a `DOMException` name. The Worker recognizes local refusals
and that name on remote exceptions. HTTP callers get the intended status and message.
MCP callers get a tool error. Other exceptions go to the server log and return a
generic 500.

## Security model

Treat the content host as untrusted. Both production hosts share a site because
`ts.net` is the public suffix. SameSite cookies cannot isolate them. The local
app and content hosts reproduce this (`Sec-Fetch-Site: same-site` on iframe requests).

### Identity and access

`identify()` in `src/worker/index.ts` establishes identity. `Platform.access()`
decides page access. A missing page and a denied page both return 404.

- **Owner.** Only `POST /api/signin/owner` uses the Tailscale login. It requires the
  app origin, `Tailscale-User-Login` in `OWNER_LOGINS` and no `Tailscale-Funnel-Request`.
  It creates an `owner` session. On public Funnel traffic an owner session counts as
  signed out for reads, writes and rooms (R1).
- **pi.** `Authorization: Bearer <AGENT_TOKEN>` identifies `agent` on the tailnet.
  Funnel rejects it. pi can list pages, read details, publish, use the authoring
  endpoint and see filtered comments. The token also has app-room and owner-query
  access under the rules above. It cannot dictate, start OAuth connections, grant viewer
  consent or use owner controls.
- **Guest.** A one-use invitation expires after 14 days. An atomic update claims it
  once (R8). Guests register a discoverable WebAuthn passkey for the app host
  (`@simplewebauthn/server` 14.1) or accept another invite while signed in.
  Registration and sign-in share a SQLite challenge table that survives idle eviction.
  Verification consumes a challenge atomically even on failure. Challenges expire
  after five minutes. Each new prompt clears expired rows and keeps the newest 1,000
  including itself. The guest subject is `g:<id>`.
- **Link visitor.** A 32-character `?k=` token grants access without identity. Send
  it with every request. This includes signed-in guests without a grant for this
  page. Visitors cannot comment or use tools. App-room writes require the owner's
  per-page switch (R10, R11).

Private pages admit only the owner and pi. Invited mode adds guests with grants.
Link mode also admits visitors with the token. Every sharing change rotates the
token and invalidates earlier file URLs (R2). Leaving link mode disables link writes.

Salon stores session tokens hashed. The 30-day `__Host-session` cookie is host-only,
Secure, HttpOnly and SameSite=Lax. After sign-in the shell follows `return` only
when it resolves to the app origin (R6).

### Request boundaries

**Only Tailscale should reach production workerd.** Direct clients could forge sign-in
headers. Production publishes no host port. Only the app and content proxies should
reach `artifacts-app:8080`. Local tests publish `127.0.0.1:8341` behind a TLS proxy.

Tailscale 1.104.7 (`addTailscaleIdentityHeaders` in `ipn/ipnlocal/serve.go`) strips
both incoming identity headers, marks public traffic with `Tailscale-Funnel-Request: ?1`
and adds the login for tailnet users only. Tagged nodes get no login. Every request
from an owner device can carry that header, so Salon ignores it outside sign-in.

The app checks all WebSocket handshakes and requests other than GET and HEAD.
`Origin` must match `APP_ORIGIN` if present. Non-browser callers may omit it except
at owner sign-in. `Sec-Fetch-Site` must be absent, `same-origin` or `none`. This
rejects the content host even when the browser sends a session cookie. GET can
finish an existing OAuth flow or set a writable visitor's cookie. Both hosts send
`Referrer-Policy: no-referrer`.

### Page sandbox

The shell embeds the content origin with `sandbox="allow-scripts allow-same-origin"`
and `referrerpolicy="no-referrer"`. The sandbox blocks popups, top navigation and
form submissions. Use a button and Enter as in the shared list.

Pages use this content security policy (CSP).

```text
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
img-src 'self' data:; connect-src 'none'; frame-ancestors <app>; form-action 'none';
base-uri 'none'; object-src 'none'; frame-src 'none'; child-src 'none';
worker-src 'none'; manifest-src 'none'
```

Tests block fetches to the same origin, the app and a test receiver, plus WebSocket
and image requests. The receiver logs nothing. The same directives cover XHR,
`sendBeacon` and foreign scripts, which lack separate probes. The shell's CSP uses
`connect-src 'self'`, `frame-ancestors 'none'` and `frame-src <content origin>`.
Chrome also applies `frame-src` when the child navigates itself, blocking navigation
to the app or test receiver before a request leaves the browser.

The content host ignores identity. Page scripts cannot read or replace the app's
`__Host-session` cookie. In seven same-site attempts, shared-domain cookies such as
`session` and `__Secure-session` reached the app but could not replace it. The Worker
matches the exact name at the start of the header or after a semicolon and at most
one ASCII space (R9).

**Cross-viewer isolation.** No artifact server code runs, so it cannot retain
one viewer's credentials for another request. For browser code, removing
the content CSP lets fetches through. A direct write with the content origin and
the viewer's cookie still fails the Origin check.

### SDK messages

After the SDK's `hello`, the shell gives the frame a private `MessagePort`. It accepts
only five message types. The last three require comment mode. Malformed messages
produce a console warning (test `frame messages are checked strictly`).

| Type | Accepted input and effect |
|---|---|
| `room.send` | Send to the app room with the server's viewer ID |
| `tools.call` | URL-encode the tool name, check the manifest on the server and return results only to this port (X2) |
| `comment.pick` | Validate the anchor with `checkAnchor` and place a composer. The viewer must still send it. |
| `comment.located` | Return each requested ID at most once from the latest `comment.locate` |
| `comment.box` | Exactly `{box: null}` or `{box: {rect, corner}}` with finite coordinates, nonnegative size and corner `nw`, `ne`, `sw` or `se` |

A location is exactly `{id, hidden: true}` or `{id, x, y}` with finite frame viewport
coordinates. A visible point can also include one of these fields.

- `span: {mode, rects}` for text. Mode is `exact`, `requote` or `element`. At most
  64 rectangles, each exactly `{top, left, width, height}` with finite values and positive size.
- `region: {top, left, width, height}` for a region on the current page with the same rectangle rules.

### Outbound requests

`gatewayFetch` restricts MCP and OAuth requests, including discovery URLs, to the
configured server origin and its `oauthOrigins`. Scheme, hostname and port must
match exactly. Redirects require manual handling. Each request has a 20 s deadline
and a 16 MiB response limit.

workerd normally permits public IPs. For an MCP server or active transcription
provider at `host.docker.internal` or `gateway.docker.internal`, `scripts/workerd-config.mjs`
adds only that gateway's IPv4 address. Local Docker tests use their fixture gateway.
Native tests use loopback. MCP origin checks still apply.

Only the signed-in person who started an OAuth flow can finish it. State expires
after ten minutes and works once. OAuth tokens stay in Platform. Tests scan the
store for known test tokens and confirm the scanner finds a known artifact name.

For dictation (C10), Salon checks comment access before and after upload and sends
one recording to the selected provider. `fetch_redirect_error` in `app/wrangler.jsonc`
makes `redirect: "error"` reject redirects. Responses are capped at 256 KiB. An active
provider alone can require the Docker gateway. Inactive providers cannot.

## Residual risks (known, accepted or open)

Acceptance here records the original owner’s decisions. Assess these risks for your own deployment.

1. **WebRTC can leak anything the page sees.** The sandbox and CSP block common
   channels. Neither stopped `RTCPeerConnection` in Chrome 157, even with
   `webrtc 'block'`. A test page sent a viewer value as a TURN username to a UDP
   server. Room data, names, IDs and owner or viewer tool results are exposed.
   A DNS variant using a STUN hostname remains untested.

   Removing about 20 RTC globals and scrubbing child frames with patched getters
   and a MutationObserver also failed. Tests found no usable constructor through
   global restoration, `contentWindow`, data or blob frames, workers, `window.open`
   or 1,240 window properties. Only event classes and `RTCRtpScriptTransform`
   remained. But indexed access to a new blank frame before observers ran and
   `document.write` both bypassed the removal. Indexed frame access cannot be
   patched. Covering every DOM insertion path is impractical.

   Salon relies on pages coming from the owner's agents. Limit sensitive data or
   consider a managed browser that disables WebRTC. This is untested and an IP
   handling policy alone may still allow TURN. **The owner accepts this risk for
   viewer tools with invited guests and plans to revisit it.**
2. **Same-origin navigation.** The frame can send data in a URL on the content
   host. A probe received an unlogged 404. Other pages could not read it and no
   third party received it.
3. **Server isolation.** Only Salon's Worker runs in workerd. Running untrusted
   server code would require a separate isolation review.
4. **File URLs grant access by possession.** An authorized viewer's shell receives
   a URL valid for that version's files for up to 12 hours under the version and
   sharing rules above. It grants no room access. Top-level HTML and SVG fail (R7).
   JavaScript, CSS, JSON and text remain readable.
5. **Owner sign-in depends on Tailscale (R1).** A production check on 2026-11-25
   confirmed owner devices reached the Funnel hostname over the tailnet and public
   traffic could not sign in as owner. Without the login header the owner cannot
   sign in. There is no owner passkey fallback. Funnel traffic loses owner access
   even with a session.
6. **Test DNS is external.** Stack tests require both `*.localtest.me` hosts to
   resolve only to `127.0.0.1` or `::1` before sending cookies or the test marker.
   Without DNS the suite cannot run. The proxy cannot verify production Tailscale.
7. **Pages share content storage.** One page can read or plant another's
   localStorage, IndexedDB or content cookies. This follows from the shared origin
   and lacks a separate test. Salon stores no platform state there.
8. **Writers can fill a room in seconds.** Multiple sockets bypass the per-socket
   rate limit. At 1 MiB no one can write (R4), even if an upload in flight obscures
   close code 4009. The owner, pi, invited guests and enabled link visitors (R11)
   can fill an app room. Owner rollback can free app space. A full comments room,
   which invited guests can also fill, has no equivalent rollback.
9. **Forwarded text is a prompt.** The owner decides which guest messages reach pi.
   The bridge quotes and labels them as guest text forwarded by the owner, but they
   arrive as user messages. Tools pi runs can read its tailnet-only token from the
   environment.
10. **Delivery can repeat.** A crash after delivery but before saving the sequence
    number can replay a message. Sessions following the same page can both receive
    it or one can advance the shared position before another reads it. Unrelated
    sessions receive nothing (A3, A14).
11. **pi observes activity.** Every append triggers a history frame, even when
    pi cannot see the guest comment that caused it.
12. **Containers may inherit host access to the tailnet.** A Docker Desktop probe
    reached TCP port 22 on the host and other tailnet devices via their 100.x
    addresses. Tagged nodes can still route through the host with its rights.
    workerd policy covers only Worker requests. Other container processes need
    separate filtering, such as removing routes to `100.64.0.0/10`. **The owner
    accepted this on 2026-11-24 and plans to revisit it.**
13. **Legacy cookies.** celld 0.6.3 could drop the entire Cookie header for
    a non-ASCII byte in a shared-domain cookie. Viewers appeared signed out until
    they removed it. See the [celld issue](https://github.com/denoland/celld/issues/327).
    Salon keeps strict cookie parsing (R9).
14. **Any process on an owner device can sign in as owner.** Tailscale
    identifies the device user to Salon. Other accounts, containers and pi can
    therefore obtain owner access outside the agent token's limits. The forwarding
    rule depends on pi respecting those limits. **The owner accepts this and plans
    to revisit it.** Agent overreach and prompt injection are outside the owner's
    threat model. Requiring an owner passkey would address this.
15. **Sign-in floods interrupt passkeys.** Around 1,000 anonymous
    `POST /api/signin/options` requests during a prompt can evict it. Users must
    retry. At most 1,000 challenges remain stored (R5).
16. **Tool results reach page code.** Both owner queries (A) and viewer tools (B)
    expose data to the WebRTC risk in item 1. Owner approval, viewer consent per
    version for viewer tools and trust in the page author limit exposure.
17. **Approval checks tool lists.** New code with unchanged owner queries and no
    viewer tools gets automatic approval. It can use the same data differently.
    Viewer-tool publishes always require approval.
18. **Servers define read-only.** Salon trusts each server's `readOnlyHint` and
    passes results to the page as returned.
19. **Connected rooms consume memory.** Idle objects can unload. The 1 MiB cap
    bounds one room's live history. The number of rooms and their combined memory
    remain unbounded by that cap. Docker limits the container to 2 GiB
    (`scripts/stack.sh`). November 2026 memory traces and failures on celld 0.6.3
    cannot predict workerd capacity.
20. **One vote per phone is best effort (R11).** Clearing cookies, private windows,
    other browsers and raw sockets without a cookie give unlimited new IDs.
    Count the last message per `from` and treat totals as estimates. While writes
    are enabled, anyone with the link can fill the room after each rollback (item 8).
    A November 2026 celld test measured about 9 seconds and 82 MB per fill, including
    the old storage engine. **The owner accepted this for the stage demo** and
    declined a further per-connection cap. The fallback is a show of hands.
21. **Guests learn one another's names.** `/api/view` includes the names of all
    guests with grants, even those who never commented, so the panel can identify
    authors (C5). A guest name defaults to the invite label. Link visitors
    receive no names from `people`.

## Tests for a runtime change

Run the [local test suite](../README.md) on an isolated store. It covers:

- passkey hold past idle eviction and replay refusal (`tests/identity.spec.mjs`);
- HTTP and MCP refusals, challenge eviction, and storage growth of at most 8 MiB over 2,000
  anonymous sign-in starts, summed per SQLite database and write-ahead log so a shrinking idle
  room cannot hide a leak (`tests/review.spec.mjs`, S1);
- the 64 KiB frame limit with ASCII and multibyte text, both close directions and history after
  an idle connection (`tests/room.spec.mjs`);
- bridge reconnect and replay (`tests/loop.spec.mjs`), revoked comment access (`tests/access.spec.mjs`),
  dictation (`tests/dictation.spec.mjs`) and sessions, links, rooms and content URLs surviving a
  restart (`tests/ops.spec.mjs`).

Check a transferred store with the [migration guide](../MIGRATION.md).

After preparing the migration image, run `node tests/migration.mjs` for a rehearsal with disposable
volumes and no network access in the test containers. It checks that an active source and an existing
destination are refused. It then verifies binary data, archived message numbers and a new workerd write
after a round trip back to celld.

For negative controls, point `WORKERD` at the matching native binary and use a clean, isolated checkout.
`tests/negative-controls.sh` builds a disposable store per control. If a local test stack grows beyond
500 MiB, use a fresh `CORE_STACK_NAME` and unused ports, or a fresh `CORE_NATIVE_DATA_DIR` for native runs.
The test limit applies only to the suite.

## Maintenance notes

- The authoring loop uses `checkComment()` to admit messages and `agentItems()`
  to select what reaches pi. Keep socket delivery, MCP results and shell badges on the same rule.
- Security regression checks live in `tests/review.spec.mjs` and `tests/negative-controls.sh`.
