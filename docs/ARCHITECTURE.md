# Artifacts platform: architecture

<!-- Codex · 2026-12-14T17:43:10Z -->
Agents publish static pages with a manifest. A trusted shell displays each page and connects its live rooms.
The owner can keep a page private, invite specific guests or share a link. One Worker runs on self-hosted
workerd in Docker. Tailscale serves the shell and page content on separate hostnames.

For an existing celld installation, start with the [offline migration guide](../MIGRATION.md). The
[runtime decisions](DECISIONS.md#runtime-change-on-2026-12-14) explain what changed.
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
                                         │    servers only (the owner's config: e.g. a host service via host gateway, Attio)
                                         └─ Room DO per room (src/worker/room.js): "app:<artifact>", "comments:<artifact>"
```

| Path | What |
|---|---|
| `src/worker/index.ts` | routing (app vs content host), identity, Origin check, all HTTP/WebSocket routes, CSPs |
| `src/worker/errors.ts` | Expected HTTP and MCP refusals across Durable Object calls |
| `src/worker/platform.ts` | `Platform` Durable Object: the single source of truth except room messages |
| `src/worker/tools.ts` | chunk 3: The owner's MCP server config, the egress allowlist (`gatewayFetch`), token encryption, the SDK client call |
| `src/worker/room.js` | `Room` Durable Object: bake-off room protocol + `from` stamp + `$` reserved types + seq/rollback/archive |
| `src/worker/comments.js` | comments-room rules (`checkComment`) and **the gate for pi** (`agentItems`); pure, also bundled into the shell (chunk 4) |
| `src/worker/transcribers.ts` | Configured dictation service, response limits and error handling |
| `src/worker/mcp.ts` | pi's authoring MCP endpoint `POST /api/mcp` (chunk 4) |
| `integrations/pi/artifact-bridge.ts` | the pi extension: `publish_artifact {name, dir}` (local build) + comment push/replay (chunk 4) |
| `src/shell/main.jsx` | the shell (Solid 2): home, sign-in, invite, viewer page (iframe, room sockets, SDK broker, comments, owner panel) |
| `src/sdk/artifact-sdk.js` | the plain-JS SDK artifacts load from `/_sdk/artifact-sdk.js` on the content host |
| `src/sdk/anchor.js` | comment anchors: turns a click (chunk 1), a text selection or a dragged box (chunk 3) in comment mode into an anchor + box, and finds a saved anchor on the page again (`resolveAnchor`, `markerPoint`, `resolveSpan`; chunks 2–3); bundled into the SDK by `scripts/build.mjs`; tests `tests/anchors.spec.mjs` (no stack) |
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

The stack settings also supply `TRANSCRIBER` and the selected service's settings. The binding script requires
a non-empty selector. The Worker validates the selected entry and its required settings before serving
requests. Set `TRANSCRIBER=none` to turn dictation off. An invalid provider configuration fails readiness.

Tailscale terminates TLS and forwards plain HTTP with the original `Host`. The Worker compares that header
with the two configured hosts. Any other host gets 421. Switching from the local names (`https://app.localtest.me:8340`
/ `https://content.localtest.me:8340`, same site like production, behind the test proxy) to the real `*.ts.net` names is a
config change.

### Storage and migration

The app mounts the Docker volume `${APP}-workerd` at `/app/.workerd`. The `Platform` object named `main`
owns one SQLite database. Each artifact can also have an app room and a comments room, each with its own SQLite database.
In production, `artifacts-app-workerd` holds the application data. The two Tailscale nodes keep their
identities separately in `artifacts-app-ts` and `artifacts-usercontent-ts`. An upgrade retains the existing
content node and its Serve routes, including any paths handled by a separate media service. Those external
files and the pi extension's local replay cursor live outside the Salon database.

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

The offline tool reopens the target and compares SHA-256 digests of the schema, rows and sequence
counters. It also checks that the source stayed unchanged. Only then does it mark the transfer complete.

Before replacing the app, `scripts/up.sh` checks the volume. An existing store needs a completion marker
and a valid Platform database header. If the legacy volume still exists, only a verified migration qualifies.
A fresh installation can start with an empty volume. Readiness opens the Platform object. After deployment,
check both hostnames, open an existing link and reconnect to a room to confirm that its history returns.

### Routes
App host (shell pages render from one bundle; the server decides access and passes boot data as JSON, no inline script):
- pages: `/`, `/signin`, `/invite/<token>`, `/v/<artifact>[?k=<link token>]` (the viewer)
- `GET /api/me`, `GET /api/artifacts` (owner/agent: all; guest: granted), `GET /api/view/<artifact>[?k=]` (current version + content URL; for viewers who may comment also `people`: the invited guests' names by room id)
- owner or agent: `GET /api/artifacts/<n>` (name, sharing, version, versions; the agent never sees the link, the owner gets
  `link`: the live link URL while sharing is `link`, read without rotating it; R2), `POST /api/artifacts/<n>/versions` (publish `{manifest, files}`)
- owner only: `POST …/rollback {version}`, `POST …/sharing {mode}` (→ `{url}` with a **new** link token for `link`, every time; R2),
  `POST …/link-write {on}`, `POST …/invites {label}` → `{url}`, `GET …/archive`, `GET /api/events[?artifact=]`
- sign-in: `POST /api/signin/owner` (tailnet header → owner session), passkeys: `GET /api/invites/<t>`,
  `POST /api/invites/<t>/options|verify|accept`, `POST /api/signin/options|verify`, `POST /api/signout`
- `POST /api/artifacts/<name>/dictate` for a signed-in person who may comment, when dictation is enabled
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
switch and every sharing change close all app sockets (4012) so each is decided again. A sharing change closes the comments room's sockets too: a socket keeps the identity it connected with, so a guest's open comments socket would otherwise keep reading and writing after the page went private (DECISIONS X1). On every
(re)connect and after a rollback the server sends `{type:"history", messages}`. Types starting with `$` are the platform's:
the room disconnects a client that sends one (4003). The platform sends none since T16. **A version that
declares viewer tools has a read-only app room** for everyone (DoD 6, T16), and every new version closes all app sockets
(4012) so each reconnects under the version its viewer now sees.

Each app message can contain up to **64 KiB of UTF-8**, including JSON syntax (close 4003). The room
allows 100 messages per socket in 10 seconds (close 4008) and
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
owner or an invited guest (`forPi: false`, owner only: "Send to agent" unticked); `forward {comment, reply?, seen}` by the owner only
(`seen`: the item's last change as his page shows it, `lastChange()`; the room refuses the forward if the item changed since, so a guest's
edit that lands first is never approved unseen; X9) (with `reply`: one reply, a guest's or his own held one, in a thread pi has); `reply {comment, id, text, forPi?}` and `resolve {comment}`
by the owner or an invited guest on any thread (`forPi: false` owner only), and by pi on a thread pi can see; a repeat `resolve` is a no-op (nothing stored, the socket stays open).
`edit {comment, reply?, text | anchor}` (Edit: one's own comment or reply; Move pin: the thread's author or the owner) and `delete {comment}`
(the thread's author or the owner); pi may do neither; a deleted thread takes no more messages (the thread menu, 2026-12-08, DECISIONS C10).
In the shell a Move pin pick only proposes the spot in the pick composer; its "Move here" stores the `edit {anchor}` (the pick is page data; review 3 M1).
A comment id is new across the whole log, deleted threads included (X6). The history a new people's connection gets leaves out deleted
threads entirely, their delete events too (`peopleView()`); live clients got the delete event when it happened; the room keeps the whole
log (X6).
Anything else closes the socket (4003) and is not stored. Writers: the shell (people) and the
Worker on pi's behalf (MCP tools → `Room.postComment`); never artifact code (DECISIONS.md A4).
**The gate:** `agentItems(messages)` is the only definition of what pi sees: The owner's threads (except those sent with `forPi: false`) and the ones he forwarded,
with pi's own replies, the owner's (except those with `forPi: false`) and the replies he forwarded (a guest's words reach pi only through the owner's forward), and the resolved state.
**A guest's edit or move of a forwarded comment or reply clears its forward** (review 3 H1, X4): pi loses the item (a thread: all of it)
until the owner forwards it again, which hands pi the current text as new; the Forward button shows again on its own. The owner's own edits and moves
reach pi at once. A thread pi ever had (also one whose forward was cleared) keeps a tombstone in pi's view once deleted, so pi gets
"stop" (X10); the bridge sends that stop for every tombstone it sees, without comparing its cursor with the forward, so a re-forward while
pi was offline doesn't hide it (an extra stop is harmless; X12); one pi never had stays absent. pi's socket gets `{type:"history", messages: agentItems(...)}` on connect and after every
append, never the raw log; `get_comments` returns the same; the shell's "@pi" chips use it too. Seqs say when something became
visible to pi: `openedSeq` the thread, each reply's `seq` the reply (its own or its forward's), and the item's `seq` the latest
thing pi was asked (the thread or a newer reply that is not pi's own), which the bridge compares with its last delivered seq
(replies to pi: DECISIONS C7).
**The bridge** (`integrations/pi/artifact-bridge.ts`): a session follows the artifacts it publishes or names in
`follow_artifact` (stored in the pi session; DECISIONS.md A14), joins their comments rooms with the bearer token, injects everything above the last delivered seq as one
follow-up message (a thread it gets for the first time, if open, as a comment with its replies so far as context; a newer reply
to pi in a thread it has, also a resolved one, as a reply: the thread fenced as context, the new reply as the request; a thread it gets for the
first time that is resolved is skipped, except replies to pi made after the resolve, which come as such a reply (review finding 3), and a
thread forwarded after the resolve, which comes as a comment marked resolved (review 2 M4); in a thread it has, an edit or a moved pin as a
"thread changed" notice, one change per target with its latest value (X8), and a deletion as "stop working on it" (the thread menu);
the stop notice goes to every thread pi was given, also one it skipped because it was already resolved when it first arrived: the cursor
says what pi was shown, not what it worked on, so such a notice is expected and harmless (review 3 L3, X8)), then saves that seq in
`artifact-bridge.state.json` next to the extension (all sessions of the install
share it, keyed by origin). Replay falls out of the history frame on every (re)connect; tested for a network drop (the
bridge reconnects by itself), a session stopped and resumed, a session killed and revived (real pi), a fresh session
that republishes and a fresh session that follows without republishing. Delivery is at least once.
**Deploys** (review 3 H3, X5): the bridge checks every item for the shape it reads; anything else (e.g. main's items) is an error in the pi
session (once per artifact), with nothing delivered and the cursor unchanged; the change kinds (`text`, `anchor`, `reply` with its id) and the
anchor fields it formats are closed sets, so a kind from a later worker is refused the same way (X11). No compatibility layer: deploys follow the deploy step in README (step 4) (a running session keeps the extension it loaded; an old extension can't be fixed: main's reads
a deletion as a new comment by "undefined").
**Who may do what with comments** (the owner; DECISIONS C1–C2):

| | comment | reply | resolve, Resolve all | forward to pi |
|---|---|---|---|---|
| owner | ✓ | any thread | any thread | ✓ |
| invited guest | ✓ | any thread | any thread | — |
| pi (MCP) | — | threads it sees | threads it sees, **only when a person asks it to** (tool description and the bridge's message say so; nothing enforces it) | — |
| link visitor | — (no comments socket, no panel) | — | — | — |

"Resolve all" is the shell sending one `resolve` per open thread (no message type of its own; two people pressing it at once never
clash, since a repeat `resolve` is a no-op). **Replies to pi** (lead, 2026-12-07,
like Claude's per-comment choice to send it to Claude; DECISIONS C7): The owner's reply box has "Send to agent", on in a thread pi has ("What do you
want to edit?") and off elsewhere ("Add your comment"), as observed in Claude. A reply sent to pi is new work for pi like a comment;
unticked (`forPi: false`) it stays away until the owner forwards it ("Forward to pi" on the reply); ticked in a thread pi lacks, the
shell sends the reply and then `forward` for the thread, so pi gets one message: the thread with his reply. A guest's reply
reaches pi only through the owner's forward. "pi is working…" shows until pi answers the latest of them.
**Sending** (review 2): each composer submits one snapshot at a time and stays frozen until the room's
echo or a later connection's history settles it; a refusal, a lost write or a reply saved without its forward to pi is shown next to
the composer with the text kept; refusals without a composer show in one room notice (DECISIONS C10). Edit and Move pin send the
same way (review 3): an `edit` has no id, so its echo is the same edit by the same viewer, stored after the submission
(seq above the last one the shell had seen; review 4 M1); the edit field closes only then. A write missing from the next history is
"Not confirmed: it may not have been stored, or someone deleted it. Check before sending again." (deleted threads leave human
histories, so absence no longer proves it was lost; review 4 M2).
**The panel** (`src/shell/main.jsx`, like Claude's "All comments"): author (guests by name: `/api/view` returns `people`, the
names of the page's invited guests, to viewers who may comment; the shell asks again when a guest it can't name writes) and age
("now", "5m", "1h", "2d", "3w"; the version stays in the data, not on screen), the "@pi" chip on threads and replies pi has, replies collapsed
behind "N replies" with a reply box, a resolve button per thread, "Resolve all", and "Show resolved" (off by default) in the filter menu.
**Markers, shell side** (DECISIONS C4; the protocol is in *Comment pins* below): the shell asks only in comment mode, for the open
threads with an anchor, and draws the author's avatar at each located point (its bottom-left corner is the point) on a layer
with the frame's box; a hidden anchor has no marker but its thread stays in the panel. A marker click opens its thread as a
**card at the marker** (as in Claude, 2026-12-08: the panel's own thread row in a popover, with a header (the quote, "Selected area" or
the element's label), resolve, a "…" menu with Forward to pi for the owner, ×, the replies and the reply field; one open thread at a
time; × or Escape closes it); a thread clicked in the panel turns comment mode on and opens the same card; page-level comments
without a marker stay in the panel. Comment mode off: no requests, no markers, no card.
**Text-range and region comments, shell side** (chunk 3, DECISIONS C8; the protocol is the SDK's, see *Comment pins*): the comment
button turns comment mode on and asks the frame for its current selection (`comment.pickSelection`), so text selected before
pressing it becomes a text-range comment. As observed in Claude: a text-range composer sits below the end of the selection, with
the place as its location line and the selected text as a quote; a region drag's live box (`comment.box`) and the picked region
are drawn dashed amber with a dot at the drag's start corner, and the region composer sits beside the drag's end point with the
location line "Selected area" (with the region's label above it when it has one); a draft avatar marks the pick point while composing, and a text range being written already has
the saved yellow highlight (the shell locates it under the reserved draft id, see the protocol section, and draws
its rects without a marker). The composer has a plain send arrow (grey while the field is empty), a muted grey quote bar, a thin blue frame while its field
has focus, and no Cancel: Escape closes it, and a click elsewhere in comment mode picks anew (as in
Claude). The composer and every reply field have a microphone (AssemblyAI dictation, DECISIONS C10). Region comments get markers like clicks;
text-range and region comments show only their marker (hovering it shows a preview card); while the thread is open a span gets a
yellow highlight over each `span.rects` entry and a region its dashed box from `region` (as in Claude), which sits at the end of the quote
(the last rect's top-right; at the SDK's x, y when there are no rects). pi's place block (`<salon-place from="the page">`
with `Place:`, `Tag:`, `CSS path:`, Salon's own names, X14) adds `Quoted text: "<quote>"` (escaped, line breaks as `\n`) for a text range
and `Area:` (the box as percentages of the element's box, and how many children it covers) for a region. Regions come only from drags in the page (no host-drawn boxes; lead, 2026-12-07/08).
**"Send to agent" on new comments** (pin and panel composers) starts with the owner's last sent choice, kept in this
browser's localStorage (`salon:send-to-agent:<viewer id>`; first use checked; DECISIONS C9); reply boxes keep their rule (C7).
**Real-pi smoke** (`tests/smoke/anchors-smoke.mjs`): a real pi
(claude-sonnet-5-5, the bridge and the MCP tools) got the owner's comment on the second of two identical "Vote" buttons with its anchor
context, made only that button red, republished, replied and left the thread open; then a text-range comment ("shorten this
sentence") with its quoted text (then labelled `Selected text`, now `Quoted text`, X14), and pi rewrote only that sentence. No `resolve_comment` call in its transcript. The thread menu
(phases `edit`, `delete`): The owner's "make the heading red" edited to "make the heading blue" after pi's v2 reached pi as the "thread
changed" notice and pi made it blue (v3); of two plan-first threads, A's "OK, go" gave "Bye A", while B's "OK, go" and its deletion
reached pi in the same turn and pi left B alone (no "Bye B" 60 s after "Bye A"); a message of deletion notices alone carries no
how-to-work trailer. All four phases were run again on the final content (the final check), with the same results.
**Comment pins**: the shell's 💬 button (only with `canComment`) sends
`comment.mode {on}` over the SDK port; the SDK then frames the hovered element and turns a click into
`comment.pick {anchor, rect}` (never HTML): the anchor says where (path, sig, label, pin, …; built by `src/sdk/anchor.js`,
checked by `checkAnchor`; a background click gives path `""`), rect is the element's box, only to place the composer. The
shell takes a pick only while comment mode is on, pins a composer there and, when the owner or a guest sends it, writes an
ordinary `comment` carrying the anchor. "Send to agent" (pin and Comments panel) is a real box for the owner, on by default; unticked,
the comment carries `forPi: false`, stays out of pi's view and can be forwarded later like a guest's; guests get no box (the owner forwards). **Markers** (SDK side, ec-impl): while comment mode is on, the shell sends `comment.locate {anchors: [{id, anchor}]}` (the whole set; turning comment mode off drops it and stops the SDK's observers, so markers show only in comment mode, as in the reference); the SDK answers `comment.located {at: [{id, x, y} | {id, hidden: true}]}` (frame viewport coordinates) after every locate and again when the page changes (DOM, resize, scroll, a change of the page body's size such as an image that loads late, and any resource load caught on the document, which also covers a body of fixed height; once per frame, only on change). Re-anchoring follows the reference's rules (`resolveAnchor` in `src/sdk/anchor.js`), checked against the reference vectors; cases the vectors don't cover are inferred, and one known risk is accepted (a short tag-only element can land on the wrong copy after an insert, DECISIONS E13).
**Text ranges and regions, SDK side** (chunk 3, exactly like the reference): in comment mode a press on text selects text as usual, and releasing it after a new or changed selection sends a text-range `comment.pick` (`anchor.span {start, quote}`; the click that follows is swallowed). The host's `comment.pickSelection` picks the current selection the same way (not whitespace, not the range picked last). A press with the primary mouse button on empty space (or with Shift) starts a region drag: no text selection, no focus change, the page's handlers never see it; once its diagonal passes 5 px the SDK reports the live box (`comment.box {box: {rect, corner}}`, once per frame, only on change; `{box: null}` at the end), and the release sends a region `comment.pick` (`anchor.region {x0, y0, x1, y1, kids?}` + `corner`). Escape, a released button, a lost focus or scrolling a box around the start cancels it. After any pick the hover frame stays away until the pointer really moves (as in Claude, no frame while the composer is open; 2026-12-08). After a text-range pick the frame's own selection is hidden, not cleared (a `::selection` style), while the shell shows the pick: it shows again when the shell's `comment.locate` no longer asks for the picked anchor under the reserved draft id (protocol section; a saved thread with the same range does not count) (Escape, send, comment mode off), on the next press or key in the frame, or when the selection changes (as in Claude; 2026-12-08). `comment.located` adds `span: {mode, rects}` for text-range comments (`resolveSpan`); a region comment's entry adds `region: {top, left, width, height}`, its saved region re-found on the page (the found element's Box and the saved fractions), which the shell draws while the thread is open (as observed in Claude). Code: `src/sdk/anchor.js` (picks, re-finding), `src/sdk/artifact-sdk.js` (gestures, messages); tests `tests/anchors-ranges.spec.mjs` (no stack; vectors in `tests/fixtures/anchors/ranges-regions/`).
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
  others). Production: `infra/prod.mcp.json` (e.g. a server on the Docker host via its host gateway, + Attio).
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
  answer; "not now" answers `declined` to the page without calling anything. An answer counts only for the version whose dialog
  was answered (the server refuses a yes for another version with 409; the shell keeps a newer version's dialog open).
- **Results go only to the frame that asked** (X2): a call starts only while the asking frame is still shown (checked again after
  the consent wait), and its result, or a "Connect <server>" prompt, reaches only that frame's port, only while it is still shown.
  A republish that mounts another version while a call waits drops the call or its result.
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
  exactly five requests on it: `room.send` (to the app room, stamped with this viewer's id by the server),
  `tools.call` (tool name URL-encoded into `/api/tools/<artifact>/<tool>`; the server checks the manifest; answered only on the
  asking frame's port, X2),
  `comment.pick` (only in comment mode: anchor and box place a composer the viewer must still send, the anchor checked by `checkAnchor`; comment pins), the reserved id `draft:pin` in the shell's `comment.locate` (the composer's draft: the shell
  draws its highlight, and while it is asked for the SDK keeps the page's own selection hidden; no comment id can take it), `comment.located` (only in comment mode; each entry exactly `{id, x, y}` with finite numbers,
  `{id, x, y, span: {mode, rects}}` for a text range (mode `exact`/`requote`/`element`, at most 64 rects of exactly `{top, left, width,
  height}` with positive size), `{id, x, y, region: {top, left, width, height}}` for a region (the saved region re-found on the page, in frame
  viewport coordinates, finite with positive size), or `{id, hidden: true}`; the id one the shell asked about in its last `comment.locate`, once) and
  `comment.box` (only in comment mode; exactly `{box: null}` or `{box: {rect, corner}}` with a finite non-negative rect and a corner
  `nw`/`ne`/`sw`/`se`); anything malformed is dropped with a console warning (test `frame messages are
  checked strictly` with a forged frame). Anything else is dropped. There is no path from the artifact to the comments room.

**Outbound requests.** The Platform MCP client uses `gatewayFetch` for both tool calls and OAuth. It allows
the selected server's origin and its declared `oauthOrigins`, with an exact scheme, hostname and port match.
Redirects are handled manually. This check also applies when a server supplies OAuth discovery URLs.

workerd normally permits outbound connections to public IPs. For an MCP server or active transcription service configured at
`host.docker.internal` or `gateway.docker.internal`, `scripts/workerd-config.mjs` generates a configuration
that additionally permits the selected gateway's IPv4 address only. The local Docker tests use their fixture
gateway and native tests use loopback. The origin check still applies to every MCP request.

**OAuth tokens** stay in the Platform object. Tools return results to the page. The database stores each
connection encrypted with the separate token key. Tests scan the store for known test tokens and check that
the scanner also finds a known artifact name.

**Dictation.** The app checks comment access before and after the upload, then sends one recording to
the selected provider (C10). `app/wrangler.jsonc` enables `fetch_redirect_error` so `redirect: "error"` refuses
a redirected upload. The Worker caps the answer at 256 KiB. If the selected service uses a Docker host alias,
that one IPv4 address is allowed even with no local MCP server. Settings for unselected services do
not affect access.

**OAuth callback.** A signed-in subject can finish only the flow they started. The state lasts ten minutes
and can be used once.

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
   reaches only the platform's own content host (404, not logged, not readable by artifacts); shown by a probe.
   Not a leak to a third party.
3. **Server isolation.** Only Salon's Worker runs in workerd. Artifact code runs in the browser. Running
   untrusted server code would require a separate isolation review.
4. **Content capability URLs** are bearer links: anyone holding one can read that version's files (not the room) for up
   to 12 h, while the version is current or the latest approved version and sharing stays unchanged. They appear only in the shell page of a viewer
   with access. A file URL opened top-level serves no HTML or SVG (R7), but its JS/CSS/JSON/text answer as text.
5. **Owner identity depends on I4** (checked on prod 2026-11-25: the owner's devices reach the Funnel name over
   the tailnet and sign in as owner; from the public internet owner sign-in is refused). If tailnet requests ever arrive
   without the login header, the owner would need the passkey fallback from the spec (not built). Since R1 this decides all
   owner access, not only actions: a request from the owner's device that arrives as Funnel traffic is "not signed in".
6. **The local test hosts depend on public DNS** (`*.localtest.me` → loopback, someone else's zone). Global setup refuses
   to run unless both names resolve to `127.0.0.1`/`::1` only, so the tailnet marker and cookies cannot leak to another
   host; without DNS the suite cannot run. The proxy cannot check a deployment's Tailscale configuration.
7. **All artifacts share the content origin and its storage** (spec): artifact A can read or plant data in B's
   `localStorage`/IndexedDB/cookies on the content host. It follows from the shared origin; not tested separately.
   Nothing of the platform is stored there.
8. **Room rate caps are per socket:** a viewer can open several sockets to get more than 100 messages per 10 s. The
   total is capped (1 MiB per live room, R4), which turns the old growth problem into an availability one: **anyone who
   may write to a room (the owner, pi, invited guests; link visitors only while the owner's switch is on, R11) can fill it in seconds, and then
   nobody can write until the owner rolls back**. The comments room likewise (invited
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
12. **Containers on the host reach the owner's tailnet through the host.** A plain container under Docker Desktop on
   the host opened TCP 22 on other tailnet devices and the host itself via their 100.x addresses (probe). Joining the containers as tagged tailnet nodes does not change this: their traffic can leave through the
   host's Tailscale with the host's rights. The platform's own code is what runs in the container (artifacts run in
   browsers). The workerd network policy applies only to Worker requests. Other container processes need separate filtering
   for the containers (e.g. no route to 100.64.0.0/10). **Accepted by the owner, 2026-11-24, to revisit 🔁**.

13. **Historical cookie behavior on celld 0.6.3** (review F5, minor). The previous runtime could drop the
   entire `Cookie` header when a shared-domain cookie contained a non-ASCII byte. This made a viewer appear
   signed out until they deleted the cookie. See the [original report](https://github.com/denoland/celld/issues/327)
   from 2026-11-24. The strict cookie check remains (R9).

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
    The November 2026 memory traces and capacity failures were measured on celld 0.6.3. They do not predict the new runtime's capacity.
20. **One vote per phone is best effort** (R11). A link visitor who may write has no identity: its id is a hash of a cookie
    the platform sets, so clearing cookies, a private window, a second browser or a raw socket without the cookie (an id per
    socket) each count as a new voter, and nothing limits how many. Writes stay capped per socket and per room (residual 8):
    while the switch is on, anyone with the link can fill the room and stop the poll until the owner rolls back. The November 2026 review on celld measured about 9 seconds and 82 MB per fill. That disk measurement includes the previous storage engine. Each rollback allows another fill. The owner accepted this without a per-connection write cap ("overengineered"); fallback on stage: show of hands. Pages should
    count the last message per `from` and treat totals as indicative. Accepted for the stage demo (the owner's decision).
21. **Invited guests of a page learn each other's names** (the invite labels the owner typed): `/api/view` returns `people`, all guests
    with a grant on the page, also those who never commented, so the panel can name comment authors like Claude does (DECISIONS C5).
    Link visitors get none.

## Tests for a runtime change

Run the [local test suite](../README.md) with an isolated store. `tests/identity.spec.mjs` holds a real
browser passkey response for 16 seconds, verifies sign-in and rejects a replay. `tests/review.spec.mjs`
checks HTTP and MCP refusals, eviction of the oldest challenge and actual storage growth during 2,000
anonymous starts. Its 8 MiB growth limit applies to that workload. Total database size depends on the stored
data. `tests/room.spec.mjs` checks the 64 KiB limit with ASCII and multibyte messages, closes sockets
from either end and verifies history after an idle connection. `tests/loop.spec.mjs` checks bridge
reconnects and replay.

S1 sums only increases in individual SQLite databases and write-ahead logs. An unrelated idle room can
shrink its log during the flood. Looking only at the whole volume could hide a leak.

The suite also checks revoked comment access (`tests/access.spec.mjs`), dictation against a local
service (`tests/dictation.spec.mjs`) and whether an existing session, link, room and content URL survive a
restart (`tests/ops.spec.mjs`). A local run exercises the test proxy. Use the [migration guide](../MIGRATION.md)
to check a transferred store separately.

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
- The regression checks for the original security review live in `tests/review.spec.mjs` and `tests/negative-controls.sh`.
- Preserve both Tailscale identities on upgrades. Provisioning new nodes would change hostnames and
  invalidate assumptions made by passkeys, browser cookies and existing links.
