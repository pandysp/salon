# Build decisions

Salon runs each published page (an *artifact* in the API) in the viewer's browser. The trusted **shell** mediates access to shared state and tools. These decisions explain which boundaries matter and what would break if they changed.

- **pi** is the coding agent. It publishes pages and receives selected comments through Salon's Model Context Protocol (MCP) endpoint and comment bridge.
- Each page has two **rooms**, one Durable Object for shared page state (`app`) and one for discussion (`comments`).
- **Negative controls** in `tests/negative-controls.sh` remove one guard at a time and require its test to fail.
- **Residual risks** refer to the numbered list in [ARCHITECTURE.md](ARCHITECTURE.md).
- **Owner**: anyone signing in from a Tailscale login listed in `OWNER_LOGINS`. Entries saying *the owner decided* or *the owner chose* record the owner's own product decision.
- **Guest**: a person the owner invited, signed in with a passkey (D4). **Link visitor**: anyone opening a shared link without signing in (R10).
- **Tailnet**: the owner's private Tailscale network. **Funnel**: Tailscale's public entry. Funnel requests never get owner or pi rights (D6, R1).
- **Gate**: the rule that decides which comments pi sees (A2). The owner **forwards** a guest comment, or a **held** owner comment (sent with *Send to agent* off), to pass it to pi.
- **Cursor**: the last comment sequence a pi session has received (A3).

| Prefix | Section |
|---|---|
| RT | [Runtime change](#runtime-change-on-2026-12-14) (overrides older entries) |
| D, L | [Core platform](#core-platform) and local stacks |
| A | [Authoring loop and pi](#authoring-loop-and-pi) |
| R | [Security hardening](#security-hardening) and [link visitor room writes](#link-visitor-room-writes) |
| T | [Tools and MCP](#tools-and-mcp) |
| P | [Request, response and storage limits](#request-response-and-storage-limits) |
| E | [Anchors and re-anchoring](#anchors-and-re-anchoring-sdk) |
| C | [Comments UI, thread menu and dictation](#comments-ui-thread-menu-and-dictation) |
| X | [Access boundaries and pi gate edges](#access-boundaries-and-pi-gate-edges) |

## Runtime change on 2026-12-14

The owner chose to move Salon from celld (its previous Cloudflare Workers runtime) to self-hosted workerd. See the [migration guide](../MIGRATION.md) for operator steps and [ARCHITECTURE.md](ARCHITECTURE.md) for the current system.

| # | Decision | Why | Alternatives considered |
|---|---|---|---|
| RT1 | **Run the existing Worker on self-hosted workerd.** Keep the same hostnames, Tailscale identities, SQLite classes and authorization rules. Docker and the native test loop use the same runtime release. | Keeps existing pages and clients working while replacing celld. | Running two live backends would duplicate routing and access decisions. |
| RT2 | **Transfer application rows offline into a new volume.** Keep the source read-only, reopen the target and compare digests with the original before accepting it. Preserve event and message counters even when the highest message is archived. | Each runtime owns its storage layout. Reusing an archived sequence number would break rollback and comment replay. | Renaming a volume or copying raw SQLite files depends on runtime internals. Restoring an old snapshot loses writes accepted since the switch. |
| RT3 | **Keep pending passkey prompts in SQLite.** Sign-in and registration share one table. Challenges expire after 5 minutes and verification consumes them atomically. Purge expired rows first, then evict the oldest to stay within the 1,000-row cap. | An in-memory prompt can vanish if workerd evicts an idle object while a guest is approving it. Migration drops pending prompts. Registered credentials and unclaimed invites survive. | Keeping the old in-memory map would require keeping the object awake. Removing the cap would let anonymous requests grow the table without bound. |
| RT4 | **Carry expected refusals across Durable Object RPC in a named `DOMException`.** `UserError.statusOf` recognizes local refusals and the explicit remote error name. | workerd strips custom error properties across RPC. HTTP status codes and MCP tool errors must survive multiple object calls. | Parsing arbitrary error text or status fields could leak unexpected errors. |
| RT5 | **Use ordinary WebSockets and remove the socket session before closing it.** Reconnects re-check access. Sharing changes close both rooms (app and comments). | With hibernation, a close handshake could stall until the room went idle. Followers need a prompt close to reconnect and replay missed messages. | Hibernation saves memory on quiet connections. Keeping connected rooms awake makes closure reliable. |
| RT6 | **Keep exact per-server MCP origin checks and restrict workerd's private network access.** Allow the configured Docker gateway address only when needed, and use a separate fixture config for tests. | Private MCP servers may live on the Docker host. Production must not inherit local test network access. | Allowing the full private network grants more access than the configured server needs. |
| RT7 | **Keep OAuth keys outside the data volume.** Docker mounts the config and key file read-only and writes Worker bindings to a temporary memory-backed file. | A database backup contains encrypted connections and needs the same key to restore. | Storing the key inside the volume exposes key and ciphertext together. |
| RT8 | **Test behavior and storage directly.** Hold a browser’s signed passkey response past idle eviction, replay it, test both WebSocket close directions and compare disk growth across 2,000 anonymous sign-in starts. | workerd uses SQLite write-ahead logs. The `S1` flood test (`tests/review.spec.mjs`) sums growth per SQLite database and WAL (8 MiB budget for the test workload) so a checkpoint in an idle room cannot hide leaks elsewhere. The `F4b` test verifies which challenge survives at the 1,000-row cap. | Counting legacy log files would always report zero on workerd even if the database grew without bound. |
| RT9 | **Preserve existing Tailscale nodes, Serve paths and separate media storage.** Replace only the app runtime during an upgrade. | Existing hostnames matter to WebAuthn, cookies, shared links and pi bridge replay (`A3`). Other services can share the content host on separate paths. | Creating new nodes or rewriting Serve routes could break access independently of the database transfer. |
| RT10 | **Keep transcription redirects disabled** with `fetch_redirect_error`. The binding script requires `TRANSCRIBER`. The Worker checks provider settings before serving requests. | Audio must stay with the selected provider. A provider URL alone grants no private-network access. | Following a redirect could send a recording elsewhere. |

## Earlier decisions

The runtime decisions above take precedence:

| Earlier entry | Changed by |
|---|---|
| D11, L2, P3 (celld deployment details) | RT1, RT2 |
| P4, P5 (R5's cap stays) | RT3, RT8 |
| A13 | RT4 |
| T16, R11, X1 (how rooms enforce them) | RT5 |
| T2, T3 | RT6, RT7 |
| Ingress routes | RT9 (preserved) |
| C10 | RT10 |

Measurements on celld describe the old runtime. For test resets see the
[current local instructions](../README.md#local-tests).

Test names below are parts of test titles; search for them in `tests/`. **Controls** are
entries in `tests/negative-controls.sh`. Counts such as `(4/4)` record the checks behind a
decision. A caught mutation means a test failed when the corresponding rule changed.
Titles and controls also carry short codes (`F4`, `B1`, `H1`, `M3`, `review 4`, `astra-*`,
`r3-*`, `DoD 7`, `use case B`). They are search keys, nothing more.

IDs stay stable across code and tests. Three retired numbers are discussed in other entries: D14 in R10, R3 in R2 and T14 in L3.

## Core platform

| # | Decision | Why | Alternatives considered |
|---|---|---|---|
| D1 | **Rollback creates a new version** (`vN+1` with `vK`'s files, manifest and `restored_from: K`) and cuts the app room back to `vK`'s `room_seq`, moving later messages to `archive`. | Versions stay append-only and immutable, rollback is auditable, and later publishes keep incrementing cleanly. | Moving a "current version" pointer back to `vK` (makes history look rewritten and makes the next version number ambiguous). |
| D2 | **Anonymous link visitors cannot read or write comments.** Comments are limited to the owner and invited guests with a grant. | Link access covers the page and app room (R10, R11). Comments feed pi, so anonymous comments would open a spam and prompt-injection path into the authoring loop. | Letting link visitors comment (requires moderation first). |
| D3 | **Tighten the page's content security policy (CSP).** Add `form-action 'none'; base-uri 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; manifest-src 'none'`. | v1 pages need none of these features. The blocks close paths for nested frames, workers, `<base>` rewrites and form posts. | Keeping the original policy, which left gaps even with `default-src 'self'`. |
| D4 | **`acceptInvite` lets a signed-in guest accept a second invite without registering a new passkey.** | Both initial use cases were likely to share guests. About 6 lines and one test step avoid duplicate identities and passkeys. | Requiring a new passkey per invite. |
| D5 | **Ops scripts live in `scripts/`** (`up.sh`, `down.sh`, `status.sh`), container files (`Dockerfile`, `entrypoint.sh`) in `infra/`. | The operator contract names `scripts/up.sh`. | Putting all scripts under `infra/`. |
| D6 | **Only `POST /api/signin/owner` trusts the login header.** An allowlisted `Tailscale-User-Login`, no `Tailscale-Funnel-Request` and the app origin yield an `owner` session (`__Host-session`). Other routes use cookies or bearer tokens. On Funnel traffic, Salon ignores owner sessions and rejects agent tokens. | Tailscale adds the login to every request from an owner device. Tailscale v1.104.7 strips incoming identity headers (verified in `ipn/ipnlocal/serve.go`, `addTailscaleIdentityHeaders`). Checking the Funnel marker adds a second safeguard. | Trusting the header everywhere would let pages the owner visits act as owner. |
| D7 | **Check every app request except GET and HEAD, plus every WebSocket upgrade.** A supplied `Origin` must match `APP_ORIGIN`. Only owner sign-in requires it (D20). `Sec-Fetch-Site` must be absent, `same-origin` or `none`. | Both hosts share a site. `ts.net` is a public suffix, so the registrable domain is `<tailnet>.ts.net`. Non-browser clients can omit Origin. GET can finish OAuth (T4) or set a visitor cookie (R11). | Relying on `SameSite` cookies alone leaves the app exposed to the content host. |
| D8 | **Content capabilities live in the URL path** (`/c/<artifact~version~exp.sig>/…`, HMAC-SHA256, ≥128 bits, 12 h TTL) and stay valid only while that version is current (or latest approved, `T6`). The signing key is generated once in the Platform DB. | Same unguessable, access-checked guarantee as a random per-version token, plus expiry and no extra table. A path prefix keeps relative URLs inside bundles working. | Storing a random token per version (no expiry). Passing the token in a query string (breaks relative URLs). |
| D9 | **Shell and artifact talk over a `MessageChannel`** created after the SDK's `hello`. The shell limits requests to five message types (`room.send` for the app room only, `tools.call` and comment messages). | One private port per iframe load prevents origin confusion on later messages and limits what the page can ask for. | Plain `postMessage` with per-message origin checks. |
| D10 | **Reserve `$`-prefixed room message types for Salon.** A one-line check closes a client socket with `4003` before storing or broadcasting such a frame. | Future control frames cannot collide with stored page messages. Version changes close sockets instead of sending an event (T16), and the shell rereads `/api/view` on reconnect. | A separate control socket. |
| D11 | **Pre-bundle the Worker with esbuild** into `app/worker.js`, inlining shell JS/CSS and the SDK. | One file deploys without `node_modules`. celld re-bundled it unchanged. | Letting celld bundle `src/` required `node_modules` in the image. |
| D12 | **Bundles allow text files only** (`html`, `js`, `css`, `json`, `svg`, `txt`). | Limits validation in v1. Images can use `data:` URIs or inline SVG. | Accepting base64 binary files. |
| D13 | **Rollback restores app-room state to `seq <= vK.room_seq`**. Later live messages move to `archive`, and archived messages with `seq <= room_seq` move back to live. Nothing is deleted and `seq` values are never reused (`AUTOINCREMENT`). | Makes rollbacks reversible (`v2 → v1 → v2` restores v2 messages) and keeps `archive` equal to what is currently rolled away. | Archive-only rollback (rolling forward could never restore archived messages). |
| D15 | **pi uses one bearer token** (`AGENT_TOKEN` in `infra/<mode>.env`, identity `agent`, tailnet only). It can list pages, read details, publish, use MCP, run owner queries and write to the app room except under T16. A2 adds filtered comments. No sharing, invites, rollback or events. | The token keeps pi's permissions separate from the owner's. Funnel rejects it. | A token table and management UI add little for one agent. |
| D16 | **The local test proxy terminates TLS** with a per-checkout self-signed cert (`tests/support/tls.mjs`). Chromium trusts it via `--ignore-certificate-errors-spki-list` (WebAuthn rejects untrusted certs). WebKit uses `ignoreHTTPSErrors`. | On `http://localhost`, Playwright WebKit returned 200 at sign-in but stored no `Secure` cookie. No WebKit viewer could keep a session. Production is HTTPS anyway. | Running local tests on plain HTTP and dropping the local WebKit viewer. |
| D17 | **Local test hosts are same-site like production** (`app.localtest.me` and `content.localtest.me`, not on the Public Suffix List). Global setup refuses to run unless both resolve exclusively to `127.0.0.1`/`::1`. | A 45-minute check confirmed `Sec-Fetch-Site: same-site` and parent-domain cookies reaching the app. Tests depend on third-party wildcard DNS resolving to loopback. | `localhost` vs `127.0.0.1` (cross-site, hiding same-site bugs). Another option was `*.artifacts.test` with Chromium resolver rules (unsupported in WebKit). |
| D18 | **Owner tools take no arguments from the page.** Pinned `args` live in the manifest. Any client arguments are refused (`args_pinned`). | Prevents guests from sending arbitrary arguments to tools running on the owner's account. | Allowing arguments equal to the pinned ones adds a comparison with no benefit. |
| D19 | **Rooms allow 64 KiB UTF-8 per message (`4003`) and 100 messages per 10 s per socket (`4008`).** Queued frames on a closed socket are ignored. | Each socket needs only its own counter, though opening several can bypass the rate limit ([residual 8](ARCHITECTURE.md)). | Shared per-viewer counters across sockets. |
| D20 | **Owner sign-in is `POST /api/signin/owner`**, triggered by the `/signin` page button, requiring `Origin == APP_ORIGIN` (a missing `Origin` is also refused). | Restricts tailnet-header trust to one route that foreign pages cannot trigger, without making GET change state. | A GET sign-in route (a cross-site link could sign the owner in). |
| L2 | **Keep the native dev stack (`scripts/dev.sh`)** alongside Docker for local iteration and negative controls. | Negative controls patch source and restart per guard. Native workerd (RT1) avoids rebuilding an image. Native restarts took about 1 s on celld. | Running negative controls against Docker only. |
| L3 | **Use one renderer for parallel stacks.** `scripts/local-env.sh` shifts every `*.localtest.me:<port>` by `CORE_PROXY_PORT - 8340` in copies of `infra/local.env` and `infra/local.mcp.json`. It sets Docker `--add-host` entries for fixtures. | `stack.sh`, `dev.sh` and `tests/support/env.mjs` now agree on ports. This replaces separate origin and MCP port calculations, including T14's `scripts/tools-env.sh` and `scripts/local-mcp.mjs`. | Editing scripts per worker, separate config files or duplicate port arithmetic. |

Set `CORE_STACK_NAME`, `CORE_PROXY_PORT` and `CORE_UPSTREAM_PORT` for each stack. Test output changes on every run, so `CORE_EVIDENCE_DIR` defaults to untracked `.run/evidence/`. For a new store, `up.sh` or `dev.sh` creates a missing key with mode 0600 at `CORE_TOKEN_KEY_FILE` or `.run/<stack>-token-key`. The default keeps it with stack files instead of user settings.

## Authoring loop and pi

| # | Decision | Why | Alternatives considered |
|---|---|---|---|
| A1 | **The room checks every comment write** with `checkComment` in `src/worker/comments.js`, including MCP writes. The owner and invited guests can comment, reply and resolve. Only the owner can forward a guest or held owner message, once until a guest edit clears approval (X4). pi can reply and resolve only on visible threads. Unknown fields drop. IDs must be new. | The original tests caught four raw-socket refusals, including a guest's own forward and a forged pi reply. | Trusting shell controls would let a socket bypass them. Human replies and owner resolution were initially excluded as unused, then enabled by C1. |
| A2 | **One function, `agentItems(messages)`, defines pi's view.** It includes owner messages sent to pi, forwarded items, pi's replies and resolution status. The same rule governs socket history on connect and after each append, `get_comments`, reply and resolve rights, and the shell's `@pi` badges. | One rule keeps push, replay and `get_comments` in agreement. `openedSeq` is when pi could first see a thread: its own sequence, or the forward's for a guest or held comment. `seq` is the latest request or visible change (C7, X5), never below `openedSeq`. So a guest comment forwarded long after it was written still lands above pi's saved cursor. | Separate push and pull filters or per-item frames with their own filter could diverge. |
| A3 | **Each pi session follows only pages it publishes or follows explicitly** (A14). `appendEntry("artifact-follow")` restores them on resume. Sessions share the last delivered sequence (cursor) by full origin and page in `integrations/pi/artifact-bridge.state.json`. | One installation can run many sessions. A fresh session receives no comments automatically until it adopts a page, then catches up on pending work even from periods with no followers. A new origin starts a fresh replay of open threads. | Following every saved page starts work in every session. Keys using just the page or omitting the port can hide work across stacks. Auto-follow on `get_comments` requires intercepting MCP results. |
| A4 | **pi writes replies and resolves through the Worker's MCP tools in `comments:<artifact>`** (`Room.postComment("agent", …)`), subject to the same rules and gate as sockets. Trusted writers are the shell (people) and the Worker (pi), never artifact code. | Keeps untrusted artifact code out of the comments room without needing a browser for pi. | Storing pi replies outside the room (two sources of truth). Direct socket writes would pass the same checks, but MCP is the documented path. |
| A5 | **Use stateless JSON-RPC at `POST /api/mcp`** with the tailnet agent token only. GET returns `405`. No event stream (SSE) or sessions. Tools call `Platform.publish`, `listFor`, `access`, `Room.postComment` and `agentView`. | The ~30-line design passed tests with the official SDK client and a `pi mcp list` check on pi 1.6. | The `@modelcontextprotocol/sdk` server adds bundle weight and Node-only transports. No browser client needs owner-cookie access. |
| A6 | **Use pi's built-in MCP client** for `list_artifacts`, `get_comments`, `reply_comment` and `resolve_comment`. pi 1.6 reads `.pi/mcp.json` or `~/.pi/agent/mcp.json`. The bridge adds push, replay and local `publish_artifact {name, dir}`. Hide the raw publish tool (manifest and files) via `toolExposure`. | Local builds keep ~30 KB of JavaScript out of model-generated arguments. | Wrapping all five tools duplicated calls to the same endpoint once pi gained native MCP support. |
| A7 | **Send the full filtered history on every append.** The bridge batches work above the cursor (`seq > last`) in one follow-up user message, then saves the highest sequence. It skips already resolved work on first delivery but includes later requests (C10) and deletion notices (X12). `get_comments` omits those notices. | Rooms are small. A full history recovers missed frames. A crash before saving can repeat delivery (at least once per installation). | Incremental frames need both history and update logic. A claim/ack mailbox or server delivery table duplicates file-backed replay. |
| A8 | **The bridge reads only environment variables.** It uses `ARTIFACTS_ORIGIN`, `ARTIFACTS_AGENT_TOKEN` (shared with `mcp.json`) and optional `ARTIFACTS_BRIDGE_STATE`. No test flags in the extension. | One secret location for both MCP and bridge. Production code stays free of test switches. | A token file duplicates configuration. Also rejected a JSON file and custom CA or extra-header options. |
| A10 | **The test proxy treats every client on `CORE_PROXY_PORT+2` as a tailnet device.** It rewrites `Host` to the main port. | Neither the bridge test nor the real pi smoke run could send the per-run marker. The extra port keeps test logic out of the extension. | An extra-headers env var in the extension or a second proxy instance. |
| A11 | **`bundleArtifact` resolves `solid-js` and build dependencies from the repo's `node_modules`** (`nodePaths`). | Lets pi author artifacts in directories outside the repo without installing dependencies per folder. | Installing Solid in every artifact folder. |
| A13 | **Superseded by RT4.** On celld 0.6.3, a comment refusal crossed Durable Object RPC as a plain `Error` with `status: 400`. Callers checked for a local `UserError` or a remote status. | celld preserved the status but lost the class. This kept the original `comments.js` free of imports for shell bundling. workerd drops custom properties too. | Checking only `instanceof` would turn refused comments into 500s. |
| A14 | **`follow_artifact {name}` adopts a page without republishing.** `get_comments` checks the name (404 for a missing page). It reuses the publish path's `follow(name, persist)`, session entry and cursor. Other followers stay subscribed. See `A14 follow` in `tests/loop.spec.mjs` (negative control in the original check). | Originally unnecessary for `DoD 7`, this tool lets a new or restarted session listen without creating a version. | Giving the last publisher or follower exclusive ownership needs a shared owner per page checked on every frame. `unfollow_artifact` needs a second entry type to subtract on resume. Following on read has the cost in A3. |
| A15 | **The owner chose a “Send to agent” checkbox** in the pin and panel composers. It starts checked (C9). Only the owner can supply a boolean `forPi`. Invalid flags fail. Only `false` is stored. A held comment reaches pi as the owner's at the forward's sequence. See `pin agent toggle` in `tests/pins.spec.mjs` and control `gate-for-pi`. | One optional field keeps the room, bridge and visibility rule intact. Both composers share a send helper, so restricting the box to pins saves little. | A `note` message needs separate rules and forwarding. Storing `forPi: true` needlessly changes the stored format. |

**Concurrent followers (A3, A14).** A follower can advance the shared cursor before another reads it. If both read before either saves, both can deliver the same change. Separate state files replay independently ([residual 10](ARCHITECTURE.md)).

## Security hardening

The `F` labels refer to findings covered in `tests/review.spec.mjs`.

| # | Decision | Why | Alternatives considered |
|---|---|---|---|
| R1 | **On Funnel traffic, `identify()` treats an owner session as signed out** (`public`, `F2`). `need()` no longer checks Funnel separately. | One rule covers rooms, `/api/view`, lists and pages. Off the tailnet, the owner can still open a link like any visitor. | Returning `403` in `identify()` would block even link access. Per-route checks missed a route. |
| R2 | **Rotate `link_token` on every `setSharing` call**, even `link` → `link` (`F3a`, `F3b` and `F7`, tests `F3:` and `R2 owner link read`). Only `link` mode accepts it. Sign content capabilities with it, using `""` for never-shared pages. Only the owner's tailnet session gets the live `link` URL from `GET /api/artifacts/<n>`. The owner panel reads it without rotating it. | One existing column invalidates revoked links and all prior 12 h file URLs immediately, without migration. File URLs omit the token, so leaking one cannot expose the page link. Neither pi nor Funnel can retrieve it through this API. | Stable tokens could revive revoked links. A separate `sharing_epoch` counter (`R3`) or owner-only reread route adds state or API surface. Putting the token in the capability leaks it. |
| R4 | **Cap each live room at 1 MiB** (`F4a`, tests `F4:` and `F4 rollback bound`). `Room.#append` charges `utf8(body) + utf8(from) + 64` per history row. Overflow closes the socket (`4009`) or returns an MCP tool error. A three-line app-room rollback check rejects restores over the cap (`409`). | Excluding the archive lets owner rollback free app-room space. A full comments room has no equivalent recovery. The 1 MiB cap was retained despite the accepted risk that any writer can fill a room in seconds. There is no per-identity limit across sockets (`D19`, [residual 8](ARCHITECTURE.md)). | Truncating history breaks pages that rebuild state. Counting the archive defeats rollback. Message counts poorly bound bytes with 64 KiB messages. Owner clear and snapshot compaction both add complexity. |
| R5 | **Keep at most 1,000 pending passkey challenges** (`F4b`, SQLite restored in `RT3`). One helper deletes expired rows, keeps the newest 999 by `rowid`, then inserts. | Anonymous requests cannot grow the table indefinitely. Floods can disrupt sign-in while they last ([residual 15](ARCHITECTURE.md)). | Refusing with `429` risks a further 5-minute lockout. Per-IP limits see the proxy. A one-time expiry check avoided adding a test TTL setting. |
| R6 | **Accept relative and absolute sign-in return URLs only when `URL.parse(return, origin)` resolves to the app origin** (`F6`). Otherwise return to `/`. | Browser parsing catches foreign origins, including `/\host`, `\\host` and `javascript:`. Requires Chrome/Firefox 126+ and Safari/iOS 18+. | Prefix checks missed backslashes. `new URL` inside `try/catch` supports older Safari at the cost of another branch. |
| R7 | **Require `Sec-Fetch-Dest` of `iframe` for HTML and `image` for SVG** (`F8`). Missing or wrong values get `403`. | A top-level SVG ran scripts on the content host and leaked stored viewer data (`F8 SVG`, control `document-dest-svg`). Chrome 80+, Firefox 90+ and Safari/iOS 16.4+ send the header, below `R6`'s minimum. | Checking only HTML leaves SVG exposed. Allowing missing headers lets older browsers open documents directly. Redirecting to the viewer loses `?k=`. |
| R8 | **Grant access only if this request claimed the invite** with `UPDATE invites … RETURNING`. Claim before storing the guest and passkey. | Concurrent requests can pass the initial check before either finishes registration. | Relying on serialization appeared safe on celld 0.6.3. Even without the guard, four parallel registrations produced exactly one `200` in 3 of 3 runs. Other runtimes can interleave them. |
| R9 | **`cookieOf` accepts at most one ASCII space after `;`** (`F5`, test `cookieOf`). | Browsers let the content host set `<U+00A0>__Host-session` on the parent domain because the name lacks the protected prefix. `\s*` mistook it for the session. | Relying on celld dropping non-ASCII headers merely masked the bug. |
| R10 | **The owner decided that link visitors are view-only by default** (`D14`, exception `R11`). The shell sends `?k=` on every view, room and tool request. A visitor relying solely on that token gets no visitor cookie, identity or name. This includes a guest granted access only to another page. | No state change on page GET by default, no anonymous credential to forge or steal, no cookie for WebKit to drop. With `R11` off, link visitors cannot fill a room. | A signed `__Host-anon` cookie on the first GET or a later POST adds state. Keeping `anon:` identities just to refuse writes duplicates the rule. Checking only `public` let ungranted guests write. SSE adds a second transport. |

**R10 permissions.** `Platform.access()` gives `write` to the owner, pi and guests with a grant on a non-private page.
Both tool bindings require `write` (`403 view_only` otherwise). Guests keep both in link mode, so no separate
`viewerTools` flag is needed. pi cannot give viewer consent. Pages see `artifact.viewer.kind === "link"`
and can hide controls without a shell banner.

The Worker strips client `x-room-from` headers and sets its own only for authorized room writers.
A forged header otherwise allowed a visitor to write as `owner`. The shell warns and drops read-only `room.send` calls.
A direct frame closes a read-only socket (`4003`, “view only”). Without that guard, `from_id NOT NULL`
prevented storage but crashed the socket (`1011`).

Tests include `R10 link view only`, `sharing:` in `tests/identity.spec.mjs` and the switch to link mode in
`use case A` and `use case B`. Controls include `view-only-socket`, `room-from-header`, `view-only-tools`,
`write-needs-grant` and `tools-keep-on-link`.

## Link visitor room writes

| # | Decision | Why | Alternatives considered |
|---|---|---|---|
| R11 | **The owner decided to add “link visitors may write to the room” for live polls.** The per-page switch (`artifacts.link_write`) defaults to off. | Phones can vote and every screen can show live totals. One extra app-room permission leaves tools, consent and comments closed to visitors. | Keeping the switch on after leaving link mode could silently enable writes on re-sharing. A visitor-only socket close needs another room RPC. |

**Permission.** Only the owner on the tailnet can call `POST /api/artifacts/<n>/link-write {on}`.
Neither pi nor Funnel qualifies. Outside `link` mode the owner panel disables the switch and enabling it returns `409`.
The timestamped `link-write` event records `{from, to}`. Leaving `link` resets the switch and records
`link_write: {from, to}` in the `sharing` event. Rotating a link while staying in `link` mode preserves the switch.

`roomWrite` extends `write` to valid link holders when the switch is on. The app socket and `/api/view`
also apply `T16`. `artifact.viewer.canWrite` reflects the result, false for everyone on viewer-tool versions.

**Visitor identity.** With the switch on, `GET /v/` replaces a missing or invalid `__Host-visitor`
cookie (32 random bytes, Secure, HttpOnly, host-only, 400 days). The room shows `v:` plus the first 22 characters
of `base64url(SHA-256(cookie))`. Everyone sees `from`, so exposing the raw cookie would allow impersonation.
Hashing avoids a separate HMAC key. A missing or malformed cookie at connect gets a random ID per socket.
Using only socket IDs would make every reconnect a new voter. One vote per phone remains best effort
([residual 20](ARCHITECTURE.md#residual-risks-known-accepted-or-open)). The owner accepted repeat votes and room exhaustion for a live poll, declined another connection cap and kept a show of hands as a fallback. Issuing cookies with the switch off would change `R10`.

**Revocation.** Toggling or changing sharing closes all app sockets via `Room.versionChanged()` (`4012`, `RT5`).
Reconnecting checks access again. Previously, a revoked socket could still receive updates. Revoked visitors and guests on pages made private immediately lose live updates.
Sharing changes also close comment sockets (`X1`). When write access changes, a link visitor's shell reloads
so `GET /v/` handles the cookie before reconnect. A live remount using `/api/view` would need a second cookie path.

`tests/review.spec.mjs` covers `R11 switch`, `R11 link visitors write` and `R11 poll in the browser`.
Controls are `link-write-owner-only`, `link-write-needs-link`, `link-write-reset`, `link-write-gate`,
`link-write-off-closes`, `sharing-closes-sockets`, `visitor-from-hash`, `visitor-cookie-only-when-on` and `visitor-personal`.

## Tools and MCP

| # | Decision | Why | Alternatives considered |
|---|---|---|---|
| T1 | **`Platform` makes every outbound MCP call** with the official `Client` and `StreamableHTTPClientTransport`, one session per call. An in-memory promise chain serializes calls per `(subject, server)`. | Parallel refreshes can invalidate rotating tokens and log viewers out. The `W2a` server rotated them. In the 2026-11-23 check, Attio returned the same refresh token and 24 h access tokens. | The stateless Worker cannot guarantee serialization. Per-request viewer capabilities, a `ViewerStore` per viewer and a `Gateway` entrypoint served server-side page code, which v1 does not run. |
| T2 | **Use the owner's MCP config as the egress allowlist.** `gatewayFetch` checks exact scheme, host and port against the server origin and its `oauthOrigins`. It is the SDK's only fetch for transport, discovery, registration and tokens. Redirects use `manual` mode. Every new target must pass the same check. | Platform code and the SDK choose paths. OAuth paths vary by provider. This was the sole network guard on celld (`W2b`). `RT6` adds private network restrictions. | Listing each `METHOD origin+path` by hand is brittle. A separate allowlist can drift. |
| T3 | **Encrypt each connection as one AES-256-GCM blob** containing client registration, tokens, PKCE verifier and pending state. Authenticated data `subject\|server` prevents moving blobs between rows. Fresh local stacks create a 0600 `TOKEN_KEY_FILE` via `up.sh`. Production requires a supplied key. | Docker mounts the key read-only outside the volume. Memory-backed bindings (`RT7`) replace celld's container-layer `/app/.dev.vars`. A search with positive and negative controls found no plaintext tokens on the data volume. | A database key would sit beside the ciphertext. Per-field encryption costs more code for the same protection. |
| T4 | **Start OAuth by POST.** `GET /api/connect/callback` finds the connection by `state_hash` (SHA-256), checks the cookie subject against the row (`403` on mismatch) and verifies the sealed `state` (10 min lifetime). | The redirect requires GET. A different user cannot complete the flow. Attio also rejected authorization without `state`. | A separate pending-flow table duplicates connection state. |
| T5 | **Store viewer-tool consent per `(viewer, artifact, version)`.** Save only “yes”. “Not now” lasts until reload. Without consent the server returns `403 consent_required`. | Viewer tools use the viewing person's own account, even for the owner. Every viewer-tool version already needs owner review (`T6`), and changed code can reuse the same tools. | A tool-set fingerprint misses code changes. Stored declines need a way to change the answer. |
| T6 | **Require approval for every version declaring viewer tools or changing owner queries** (server, tool, pinned args) since the latest approved version. This includes a first version with owner queries. No bypass switch. Owner rollback counts as approval. | Guests and link visitors see the latest approved version or have no access. The owner and pi see the current one. `readContent()` serves both. Approval closes app sockets so guests switch live (`T16`). | Checking only owner-query changes misses viewer tools. `versions.approved_at` makes a separate approvals table redundant. |
| T7 | **Require `readOnlyHint: true` from `tools/list` on every call.** The extra round trip lets Salon refuse unmarked tools (`403 not_read_only`) before invoking them. | The server decides which tools are read-only. | A cache goes stale when a server changes. A publish-time check lacks the viewer's connection. |
| T8 | **Warn when sharing the current version with owner tools in any non-private mode.** `POST …/sharing` returns `warning`. The owner panel shows it and the `sharing` event records it. | The owner learns at the point of sharing that invited guests see results and link visitors do not (`R10`). | A `409` followed by `confirm: true` would break the existing API. |
| T9 | **Log calls in the existing event log.** `tool-call` records `{tool, server, binding, account, ok, error?, ms}`. Other events include `connect-start`, `connect`, `consent`, `approve` and `egress-denied`. | The viewer field records who asked. `account` records whose connection ran, e.g. `owner via studio` or `g:<id> via items`. | A separate call log duplicates storage. Decoding `sub` or `workspace_id` depends on provider-specific claims. |
| T10 | **Owner tools need no viewer consent.** | The owner authorizes use of the owner's account by approving and sharing. | Asking viewers to consent to someone else's queries. |
| T11 | **Reject unconfigured manifest server names at publish.** Omit `scope` from config so the SDK uses `scopes_supported` from the resource. | Pages cannot supply arbitrary URLs. The server is the sole source of scopes. | Declaring scopes in the local config. |
| T13 | **Log upstream OAuth failures and return `502` with the reason.** These include blocked egress, unhandled redirects and service errors. Tool failures carry `ok: false` and details for the shell. | `409` covers `not_connected` (show Connect) and `owner_not_connected`. `403` covers `consent_required`, `not_read_only` and `unknown_tool`. `502` covers `egress_denied` and `upstream_error`. | A generic `500` obscured the redirect failure. |
| T16 | **The owner decided that viewer tools make the app room read-only for everyone.** For the version each viewer sees, the rooms route withholds `x-room-from`. Every new version closes all app sockets (`Room.versionChanged()`, `4012`, `RT5`). The shell rereads `/api/view` on reconnect. | One viewer's tool data must stay out of the shared room. Without a close, a socket opened on a shared version kept its original `from` and could still write on a personal version. | Per-socket flags need per-version state as audiences differ. Checking every message requires the manifest in the room. Combining a `$platform` frame with the close caused two view reads per change and still missed updates. |

**T16 coverage.** In `DoD 8`, back-to-back rollbacks fell inside the 500 ms reconnect gap. The frame arrived before close,
but the shell missed the v4 view read. Reconnect is now the sole signal. `tests/tools.spec.mjs` covers
`DoD 6, personal or shared` and a refused write in `use case B`. Controls are `personal-no-room-writes`
and `version-closes-sockets`.

## Request, response and storage limits

| # | Decision | Why | Alternatives considered |
|---|---|---|---|
| P1 | **Cap all incoming JSON at 8 MiB** (`B1`). Every JSON route, including tools and `/api/mcp`, uses the streaming `readJson()` in `src/worker/body.ts`. Both declared and chunked oversize bodies get `413`. Both production containers use `--restart unless-stopped`. | The cap is over 100× the largest measured publish (`artifacts/shared-list`, about 73 KB of JSON) and 8× a full room. On celld, 120 parallel 8 MB uploads did not crash the server. | Per-route caps drift or miss new routes. A 1 MiB cap leaves little space for inline SVG and data URIs. Funnel had no documented cap. Restarts drop live rooms and one oversized request per second could keep the service down. |
| P2 | **Reject invalid tool JSON with `400`** through the same reader. | Falling back to `{}` hid broken callers and left an uncapped path. | An empty-body exception serves no caller. The shell sends `m.args ?? {}` and tests send objects. |
| P3 | **`B1 body cap` requires `413` on both upload forms, `200` on `/api/me` and unchanged Docker `RestartCount`** (`X13`, control `body-cap`). Native runs skip the Docker check. | A container can answer `413`, die and restart within seconds. Native celld had no automatic restart. | Checking only `413` and liveness misses that crash. Per-route 9 MB tests would exercise one reader five times. |
| P4 | **Superseded by `RT3`.** On celld, `Platform` dropped the `challenges` table at startup and kept both passkey flows in one `Map` (single use, 5 minutes, 1,000 entries, oldest out). | Every SQLite transaction left an undeleted `.ltx` file. Anonymous sign-in starts could fill the disk. In-memory prompts required a retry after restart. | Registration required an invite, so it could have stayed in SQLite. That meant two stores for one concept. |
| P5 | **Superseded by `RT1` and `RT8`.** Leave `CELLD_LTX_RETENTION_SECS` unset on celld. | Retention did not reclaim space. After `P4`, log growth from invited room writers, the owner and pi remained unresolved on that runtime. | Setting retention anyway would suggest a fix. The separate `CELLD_LTX_COMPACTION*` controls were untested. |
| P6 | **Limit each MCP or OAuth response to 16 MiB and each request to 20 s.** `gatewayFetch` counts streamed bytes and combines the SDK signal with the deadline via `AbortSignal.any`. Preserve `response.url` because SDK redirect resolution failed without it. | Failures surface as `upstream_error` or OAuth `502`. Two sequential OAuth metadata lookups can take about 40 s together. | `Content-Length` duplicates the stream check. Aborting at the cap failed to stop celld reading. The 15 s alternative allowed less time for slow OAuth metadata and token responses. Even 20 s is well below the observed 60 s hang. |

**Why these limits exist.** The measurements below are from celld.

- **P1.** One buffered 150 MB body exhausted the roughly 400 MB isolate heap. celld ran as PID 1,
  so the crash also took down tailscaled and left the container stopped.
- **P4.** In celld 0.6.3 idle eviction required `CELLD_IDLE_EVICT_S`, unset on all stacks.
  Before the change, 20,000 anonymous `POST /api/signin/options` calls added about 200 MB.
  Afterwards, 2,000 added zero files (`S1 flood`, former control `challenges-in-memory`, now `challenge-growth` on workerd).
  On workerd, `RT8` measures database and write-ahead log growth instead.
- **P5.** With 60 s retention in Docker, 10,000 writes added 685 files (108 MB).
  Nothing was freed after 150 s or after a restart plus 95 s. `Platform` stayed in epoch `e3`.
  Garbage collection only removes epochs below the restore chain's base. Its report needs a fleet
  bucket, which `celld dev` lacked.
- **P6.** A 500 MB response caused Docker to kill the container for running out of memory.
  With the cap, memory stayed flat but celld could still waste bandwidth reading and discarding excess bytes.

**P6 coverage.** `tests/tools.spec.mjs` pairs `P2 response cap` with `response-cap` and `M1 request timeout`
with `request-timeout`. The timeout test makes one OAuth connection to a server that never sends headers
and expects `502`. It does not exercise a stalled body after headers, the tool-call `upstream_error` path
or a second request to confirm that the `(subject, server)` queue resumes.

## Anchors and re-anchoring (SDK)

An anchor describes the element, text or area a person picked. The SDK finds it again after a layout change or republish.
The cases in `tests/fixtures/anchors/` (the *vectors* in test titles) fix specific outcomes. Hover, selection, region reconstruction and layout tracking are inferred, not fixed by them. Tests named `… the vectors leave open` cover those rules (E4, E7, E10).

| # | Decision | Why | Alternatives considered |
|---|---|---|---|
| E1 | **Ship one classic script** at `/_sdk/artifact-sdk.js`. `scripts/build.mjs` uses esbuild (D11) to bundle `artifact-sdk.js` and the ES module `src/sdk/anchor.js` into one IIFE. | Tests import the same module. Read the API comments in source because the bundle strips them. | Concatenation precludes test exports. Copies drift. A second script tag changes every artifact. |
| E2 | **Run Playwright project `anchors` without a stack.** `NO_STACK=1 npx playwright test --project anchors` runs `tests/anchors.spec.mjs` and `tests/anchors-ranges.spec.mjs` against local fixtures. | One config serves all projects. Project selection alone still runs global setup. | Require a live stack or move the check into a setup project. The latter affects all core tests because the runner hosts the proxy and passes its secret to workers through the environment. |
| E3 | **Walk up to the first shown element** after the hidden-content and SVG checks. Each skipped node must be visible, use `display: contents` and have a parent outside the closed-container list. | Checking the shown element’s parent too loses the name of a closed `<details>` summary. | Fixtures accept two readings of four other rules. Chosen: include `foreignObject` itself, fall through empty label text to the placeholder, use caption `textContent` and slice signatures at 4,096 units. Also passing: excluding self, stopping at an empty label, another caption source or a surrogate-safe cut. |
| E4 | **Test capture rules separately** in `spec rules the vectors leave open`. | Ten mutations passed every fixture. The spec checks route cutoff at `?`, lone surrogates, closed containers, SVG `foreignObject` bounds and text, design mode, `aria-level`, zero-size targets, scrolling element and scroll height. | Leave the rules untested or add more fixtures. |
| E5 | **The owner decided to match Claude’s re-anchoring exactly.** `resolveAnchor` starts fresh on every lookup. A hidden match gets neither marker nor fallback. Invalid selectors fall through to search. `[data-uncommentable]` includes the element itself. | A path cut at 1,000 units can end mid-selector. Throwing also breaks the empty background path. All 29 cases passed. Reversing any of the three rules failed its cases.<br>**Checks.** `e5-found-by-search-*`, `e5-invalid-path-cut-at-1000-*` and `e5-copy-*-uncommentable*`. | A mutation-invalidated cache has to return the same answer as a fresh lookup. |
| E6 | **Answer each `comment.locate` in comment mode** and replace the watched set. Watch document children, attributes, text, resize and capture-phase scroll, including inner scrolling. Turning mode off clears the set, stops observers and silences pending frames. Off-mode requests warn and drop. | A nonempty set shares one `requestAnimationFrame` callback. It recomputes positions and sends `comment.located` only when the JSON changes, at most once per frame for these updates. | Polling or per-anchor `ResizeObserver`s, which miss position-only shifts. |
| E7 | **Test 19 scenes** in `re-anchoring rules the vectors leave open`. Omit a redundant bare `#id` match at fingerprint distance `d ≤ 20`. | Rule 3a excludes bare IDs and 3b needs `d > 20`, so 3c returns the same hit.<br>**Checks.** Four of 14 predictions escaped 23 initial cases (exact hit, bare ID, tag without fingerprint and hidden-hit fallback). The expanded tests caught 38/38 mutations including comment mode. | Keep an unobservable branch or leave the other rules untested. |
| E8 | **Use pointer events for ranges and regions.** In comment mode `pointerdown` stops propagation immediately. Only a region drag cancels the default action. | Pointer events preserve fractional, float32-like coordinates. Plain clicks retain whole pixels. All 43 range and region cases passed. | Mouse events round coordinates. Cancelling every press prevents text selection. |
| E9 | **Omit three redundant guards.** Cap quotes at 512 UTF-8 bytes only, with no extra UTF-16 unit cap. For region drags cancel only `pointerdown`, not `mousedown`, `selectstart` or `dragstart`. | Byte count is at least the UTF-16 unit count. In Chrome 157 the cancelled press already suppressed `mousedown`, selection and focus changes. | Keep a 512 UTF-16 unit cap, cancel `mousedown` and block `selectstart`/`dragstart` for symmetry. |
| E10 | **Test range and region rules beyond the fixtures.** Line proximity uses `max(2 px, half the line rect height)`. Span rectangles need a shown start parent or a `display: contents` parent with a shown child. Losing focus during a drag or cancelling a live drag suppresses the next click. | Fixtures alone missed 33 of 79 mutations. Separate tests cover ranges, pick points, drag guards, the container walk, labels and spans.<br>**Checks.** The `the vectors leave open` tests caught 77/77 mutations, 74/74 without `comment.drawBox` and 73/73 without `regionBox`. Two host-box cases still call the pick rules directly. `a drag below a short page is a background region` checks two drags covering under 85% overlap and a narrow fixed-height root with overflow. Chrome runs without `--hide-scrollbars` to test coordinates because the scrollbar captures real presses. | Leave uncovered branches untested. |
| E11 | **Hide hover outlines after a pick until movement of at least 1 px.** Track rest position on `mousemove` and `pointerup` because region drags lack `mousemove`. | Chrome can emit synthetic moves after layout changes. Mouse coordinates are whole pixels and pointer coordinates can be fractional.<br>**Checks.** `after a pick the hover frame stays away until the pointer moves` (4/4). | Restore on every move, have the shell reach into an inaccessible frame or add a protocol message. |
| E12 | **Hide the selection with `::selection { background-color: transparent !important }`.** Restore it when `comment.locate` drops the draft, on the next press or key in the frame, or on selection change. | Escape leaves text selected. Overlong quotes lack a draft lookup, so the selection stays hidden until interaction or selection change. Pressing selected text starts Chrome’s text drag.<br>**Checks.** `after a text-range pick the selection is hidden, not cleared` compared pixels with absent and visible selections (7/7). | Clearing and restoring fires two state changes. A composer-close message adds protocol. Waiting only for interaction leaves the selection invisible after Escape. |
| E13 | **Accepted risk under the owner’s E5 decision.** Inserting an identical sibling can move a tag-only pin from the second `Vote` button to the first. | No fixture covers this insertion. The saved label, such as `Option B › button "Vote"`, still identifies the intended target. | The owner could require checking the label or heading before accepting a match. Stable IDs require every page author’s cooperation. |
| E14 | **Watch `document.body` with one `ResizeObserver`**, falling back to `<html>` without a body. Reuse E6’s frame callback. | Setting `src` mutates the DOM before the image moves content. The body can grow while `html { height: 100% }` stays fixed.<br>**Checks.** A late image shifted text 240 px after 8 s. `SDK markers follow a layout change without a DOM change` repeats the shift after 400 ms (2/2). | Watching both adds little. Root alone misses growth. Watching every element costs more. Polling repeats work. Image listeners alone miss fonts. |
| E15 | **Include `region: {top, left, width, height}` in `comment.located`** using the matched element’s box and saved fractions in frame viewport coordinates. Only send positive dimensions. Zero height keeps the marker alone. Hidden targets return `{id, hidden: true}`. | One field beside `span` lets the shell redraw a saved region when its thread opens (C10). This restores the region calculation omitted in E10.<br>**Checks.** `protocol: comment.located carries` checks a re-found region to three decimal places (5/5). | A separate message can drift. Sending box and fractions duplicates SDK math in the shell. `box` or `rect` says less than `region`. |
| E16 | **Reserve `draft:pin` for the active selection.** Keep it hidden only while `comment.locate` contains that ID and the picked anchor. | Matching the anchor alone leaves text hidden after Escape when a saved thread covers it. The constant in `src/shell/main.jsx` and `src/sdk/artifact-sdk.js` must stay in sync.<br>**Checks.** `after a text-range pick the selection is hidden, not cleared` also covers a saved thread at the same range (1/1). | Add a composer-open message or a shared module for one string. |
| E17 | **Listen for resource `load` on `document` in capture phase** alongside E14. | With `body { height: 100vh }`, late images can shift content without resizing the body. Resource loads never reach `window`, even in capture.<br>**Checks.** `SDK markers follow content moved by a late image in a fixed-height body` checks a 240 px shift (2/2). The fixed case extends the behavior observed on a growing page. | Watch every element at higher cost, add font and animation hooks or poll. |

## Comments UI, thread menu and dictation

The table uses test titles from `tests/threads.spec.mjs` unless a different file is named.

| # | Decision | Why | Alternatives considered |
|---|---|---|---|
| C1 | **The owner chose equal reply and resolve rights for the owner and invited guests, including Resolve all.** pi may reply and resolve on visible threads. Link visitors have no comments socket. A reply leaves resolved threads closed. | The shell sends one `resolve` per open thread. Repeats silently return `null`, so two concurrent batches can finish. Over 100 open threads can hit D19’s rate cap (`4008`).<br>**Checks.** `people reply and resolve` covers two people and two raw sockets resolving concurrently. Controls include `people-rights`, `people-known-thread`, `resolve-once`. | A new `resolveAll` message duplicates the protocol. Refusing duplicates closes the socket (`4003`). Neither automatic reopening nor an explicit unresolve was required. Claude’s reopening behavior is unverified. |
| C2 | **The owner decided that pi replies in-thread and resolves only on request.** Either the comment or a reply can ask. | The `reply_comment` and `resolve_comment` descriptions and bridge prompts leave the decision to people. This is guidance, without enforcement. | Removing `resolve_comment` would also block requested resolutions. |
| C3 | **Hide guest replies from pi** until the owner forwards them. | A guest cannot use an owner thread to bypass approval.<br>**Checks.** `people reply and resolve`. Controls include `gate-guest-replies`. | Automatic visibility bypasses the gate. Individual reply forwarding was deferred until C7. |
| C4 | **Draw markers in the shell.** In comment mode, ask for all open anchored threads, excluding replies. Anchor each avatar’s bottom left to the returned point. Drop resolved markers immediately. Clicking a marker opens its card. Clicking a panel thread activates comment mode and highlights its marker. | The owner wanted full Claude parity for cards. Only the frame can read its DOM. A full `comment.located` array avoids incremental state. Accept only requested IDs once each, exact shapes and finite coordinates. Warn on malformed entries and hide offscreen markers.<br>**Checks.** `markers with the real SDK` and `frame messages are checked strictly` cover real and forged frames. The card supersedes `marker-scrolls-panel`. Controls include `locate-needs-mode`, `located-asked-only`, `located-once-per-id`, `located-exact-keys`, `located-numbers`, `located-needs-mode`. | Page code could hide, move or fake in-frame markers and intercept clicks. Polling duplicates SDK tracking. A stub for successful picks duplicates the SDK contract. |
| C5 | **Read guest names from `/api/view` (`people`)** on load for viewers who can comment. Make one extra GET when an unnamed guest writes. | Only the platform knows invite labels. Guests can see each other’s names ([ARCHITECTURE.md](ARCHITECTURE.md), residual 21). | Stamping names into messages adds size and stale copies. Boot data alone misses new guests. |
| C6 | **Show author, relative age and `@pi`** in the panel. Collapse replies behind “N replies”. Offer per-thread resolve, Resolve all and Show resolved. There is no cross-page listing route. | Solid 2 keyed rows (`For keyed`) preserve focus and drafts during room updates. Version stays in the data and pi prompts. | `vN` displaces age. `@agent` conflicts with the name pi elsewhere. Unkeyed rows rebuild on every update. |
| C7 | **Let the owner choose “Send to agent” per reply.** Default on for threads pi sees (“What do you want to edit?”) and off elsewhere (“Add your comment”). In a thread pi has yet to see, send the reply before `forward` to combine two deliveries into one. Held owner replies (`forPi: false`) and guest replies need explicit owner forwarding by ID in a thread pi sees, once per approval. | Each new reply requires a unique ID and has its own visibility `seq`. Human requests advance the thread sequence even after resolution. pi’s replies do not. The bridge separates fenced context from new requests. “pi is working…” lasts until pi answers the latest request.<br>**Checks.** `replies to pi`. Controls include `reply-box-hands-thread`, `reply-held-from-pi`, `reply-is-new-work`, `reply-forward-needs-thread`, `reply-forward-once`, `reply-forpi-owner-only`, `gate-guest-replies`. | A separate channel duplicates replay. Guest `forPi`, implicitly forwarding a parent or including early guest replies with a thread could expose unapproved text. |
| C8 | **Ask the SDK for a selection** via `comment.mode {on}` then `comment.pickSelection`. Show an avatar at the pick, place and quote below a selection, or “Selected area” at the drag end with a dashed amber box and start dot. Pin spans to the last rectangle’s top right. | Paragraph positions drifted 100–200 px after resize or republish. The shell checks exact keys, finite coordinates, modes and corners. A live `comment.box` can start at zero size. Located region and span rectangles must be positive, with at most 64 per span. C10 governs saved highlights.<br>**Checks.** `frame messages are checked strictly`, `text ranges and regions with the real SDK` and `span and region anchors reach pi` (`tests/anchors-room.spec.mjs`). Controls include `pin-quote`, `region-location`, `live-box-drawn`, `span-highlight`, `span-marker-at-quote`, `pick-selection`, `box-needs-mode`, `box-exact`, `span-strict`, `pi-quote`, `pi-region`. | Page code could fake in-frame highlights. A shell drawing tool (`comment.drawBox`) duplicates SDK work. Child indices mean little to pi, so send covered count and box percentages in `Area:` and escaped `Quoted text:` with `\n` for breaks, omitting overlong quotes. |
| C9 | **Remember the owner’s last sent choice** for new comments in browser `localStorage` under `salon:send-to-agent:<viewer id>`. Pin and panel composers start checked. Replies follow C7. | One changed choice in Claude affected subsequent click, range and region picks. Its persistence scope is unknown.<br>**Checks.** `Send to agent remembers the last choice` in `tests/pins.spec.mjs`. Controls include `agent-pref-stored`, `agent-pref-follows`. | Server storage needs a new API. Per-page preferences add state. |
| C10 | **Reuse the locate protocol for draft highlights.** See the [C10 record](#c10-record) for cards, submission handling, the thread menu and dictation. | Drafts use the same span lookup as saved comments. | A dedicated highlight message changes the protocol. The pick’s rectangle describes the element, while the selected text has its own bounds. |

### C10 record

#### Composer and thread card

The owner chose full parity with Claude’s thread card. The shell reuses the panel’s
keyed `Thread` row with a `card` flag and one `popoverAt` for cards and previews.
A second component would duplicate reply and resolve behavior. Opening the panel
alone would separate the conversation from its marker.

- **Draft.** Opening or closing a range composer updates the draft entry in
  `comment.locate`. The reserved `draft:pin` ID cannot collide with comment IDs,
  which exclude `:`. The shell draws `span.rects` in yellow without a saved marker.
  A new highlight message would duplicate the protocol. The pick’s rectangle
  describes the element, too large for the quote. The SDK hides the hover frame
  until real movement (E11, E16).
- **Focus and send.** A thin blue (`#2563eb`) `:focus-within` border surrounds the card.
  A field ring looked like an error and a shadow alone gave no focus cue.
  The plain textarea has no border, focus ring or resize grip. A grey quote bar (`#c9c5bc`) separates
  the quote from the yellow page highlight. A plain ↑ with `aria-label="Comment"` replaces
  a text button and a filled circle. CSS `:has(textarea:placeholder-shown)` greys
  it when empty without a signal or a separate disabled state.
  The dark arrow for nonempty text is a local choice without a style test. Ctrl/⌘+Enter sends. Escape
  dismisses without a Cancel button. Another click in comment mode picks anew.
- **Saved selections.** Only the open thread gets a highlight. Always showing it
  or highlighting on hover would obscure the page. Sending leaves the native
  selection intact. Saved regions use the SDK’s current `region` (E15), since
  the original pick is unavailable. Their dashed amber box has no start dot.
  The composer shows the region label in regular grey 12 px text above “Selected
  area”. The card shows only “Selected area”.
- **Preview.** One hover state shows avatar, name, age and text until the pointer
  leaves, without timers or a duplicate native tooltip. Clicking the marker,
  highlight or panel row opens one card. Its marker suppresses the preview.
  ×, Escape, another thread or leaving comment mode closes it. Closing the panel
  leaves it open. Page-level comments stay in the panel. Flipping left at an
  edge and hiding an empty menu are local choices.

Tests include `comment pins`, `text ranges and regions with the real SDK`,
`frame messages are checked strictly`, `Send to agent remembers the last choice`
and `markers with the real SDK`. Controls include `draft-highlight`,
`pin-escape`, `pin-field-plain`, `card-focus-frame`, `quote-bar-grey`,
`saved-highlight-open-only`, `saved-region-box`, `located-region-strict`,
`region-label` and `marker-preview`. One `card-from-marker` control replaces
five narrower checks because the card shares the tested panel row.

#### Confirming writes and keeping drafts

Each composer freezes one submission until the room confirms it or reports a
problem. Only the submitting pin receives its outcome. A reply that also
forwards its thread needs **two echoes**, with the forward after the reply (X12).

| Room result | Shell behavior |
|---|---|
| Matching echo | Clear or close the composer. |
| Refusal on the sending connection (4003, 4008 or 4009) | Show `Not sent: <reason>`. Keep the text. Errors outside a composer share one dismissible notice. |
| Reply stored without its forward | Show “Reply saved; not sent to pi”. Retry with **Forward to pi**. |
| Missing from a later connection’s history | Keep the draft (X6). Show “Not confirmed: it may not have been stored, or someone deleted it. Check before sending again.” |

Numbered connections and room frames avoid a new acknowledgement or sender-specific
outcome. Clearing on send, silent reconnects and per-message callbacks lost text or
half a reply/forward pair. Editable pending drafts would need revisions for a
sub-second wait. Automatic resend or a general retry button risks duplicates.

An edit has no submission ID. Its echo must match viewer, thread, reply and text
or anchor, with `seq` above the highest seen at submission. An older identical
edit (A → B → C → B) cannot confirm a lost save. Two tabs saving the same edit
simultaneously can still confirm each other. The stored result is identical, so the accepted tradeoff saves a protocol field.

One keyed list puts open threads first and hides resolved rows until **Show
resolved**. Moving between two lists destroyed drafts, expansion state and the
send choice on remote resolve. Keep a card mounted but hidden while its marker
is offscreen. Each reply row uses its ID or legacy sequence and reads initial
text once. No external draft store or shared panel/card draft is needed.
All fields use `MAX_TEXT` from `comments.js`, **4,000 UTF-16 units**. The field
blocks the 4,001st unit. Draft retention and clipping are local choices.

For a resolved thread first seen after reconnect, deliver only requests after
`resolvedSeq`, with the original thread as context. Forwarding after resolution
is a fresh request marked resolved. Delivering every reply repeats old work.
Delivering none and holding the cursor strands new requests.

Tests `finding 3`, `finding 4`, `finding 5`, `review 2 M1-M3`, `review 2 M4`,
`review 3 M3`, `review 3 M4`, `review 4 M1` and `review 4 L1` cover these paths,
including a sharing change with and without a held frame. Controls include
`draft-survives-resolve`, `max-text-fields`, `refused-write-shown`,
`one-submission`, `history-reconciles`, `forward-outcome`, `room-error-shown`,
`r3-m3-close-on-echo`, `r3-m4-card-mounted`, `r4-m1-echo-after` and
`r4-m2-not-confirmed`. The bridge replay controls run manually.

#### Edit, move and delete

Use the existing menu and two messages instead of three separate action types.
`edit {comment, reply?, text}` lets people edit their own words. The field
distinguishes no edit, root and reply ID. Legacy replies without IDs are
read-only. Edit (`.edit-box`) shares the card’s focus styling to avoid duplicate rules.
Save waits for confirmation. Cancel discards the edit. The latest text shows
“(edited)” without an undo action or history UI.

The thread author or owner may move a pin with `edit {comment, anchor}` or
delete the thread with `delete {comment}`. pi has neither permission.
A click, range or region from untrusted page code only proposes a location.
Unlike Claude’s immediate move, **Move here** confirms. Escape or Cancel stops
the move. No keyboard nudging or marker dragging. Deletion asks first, removes
the thread for everyone and rejects further writes. Soft hiding would need
a second visibility rule. Permissions and confirmation are Salon choices.

pi gets one change notice with context for edits to a visible comment or reply
and for moved pins. Sending all edits would bypass the gate. A deleted thread
pi had leaves `{id, deleted: true, openedSeq, seq}` for the stop notice alone.
`get_comments` omits it and pi cannot reply. A batch of only deletions omits
the instructions to edit and reply. Separate batching or a trailer per kind
would add rules for the same result.

Tests `thread menu: Edit, Move pin and Delete thread`, `thread menu and pi`,
`comment pins`, `review 3 M1` and `review 3 M2` exercise the three actions,
refusals and offline notices. Controls include `edit-author-only`, `move-by-pick`,
`delete-applied`, `r3-m1-move-confirmed` and `r3-m2-edit-states`. The bridge
control `bridge-thread-changed` runs manually.

**Replay check** (`tests/smoke/anchors-smoke.mjs`). One pi session using Sonnet 5.5
on two pages (`twocards-smoke` and `menu-smoke`) changed only the second Vote
button and shortened only the selected sentence. Editing the comment turned the
red heading (v2) blue (v3). In the delete check, threads A and B each asked pi
to wait for an OK. A got its OK and its footer appeared in v4. B got its OK and
was deleted right after, so both arrived as two messages in one turn. B's footer
stayed absent for 60 s, and pi never resolved a thread. A turn that receives
only an approval is not covered.

#### Dictation

The owner chose AssemblyAI’s Dictation API first and a single provider table
for now. Helium lacks browser speech recognition and Chrome’s Web Speech sends
audio to Google. Calling AssemblyAI directly would expose the key to guests.
Salon records a clip instead of streaming live words and never falls back to
another service.

**Recording.** With dictation enabled, pin and reply fields show a mic if
`getUserMedia` and `MediaRecorder` exist. The first press records at a requested
32 kbit/s in 1 s chunks. The second press or reaching **2 MiB minus 64 KiB**
stops capture for transcription. The margin covers the last chunk and trailer.
The shell checks `MAX_DICTATION_BYTES` on each chunk and again before upload.
An oversize clip shows an error and stays local. A separate 120 s timer would
impose a second limit.

- Chrome WebM/Opus measured ~3.4 KB/s, about 10 minutes per clip. Synthetic
  AAC in Playwright WebKit 27.2 used ~43 kbit/s even when asked for 32
  (~0.65 MB per 120 s). Safari itself was outside this measurement.
  Both formats worked unchanged at the EU endpoint.
- A manual check with a 256 KB upload cap stopped at 194 KB after 58 s.
  Checking the final size guard alone required disabling the chunk check.
- Card and panel fields have separate recording keys. Sending, closing,
  hiding (`ResizeObserver`) or starting another recording cancels capture
  and transcription, including the “Transcribing…” phase. Ignore late results.
  Polling reacts late and ignoring results alone leaves the mic on.
- Denial, constructor, start and recording errors release the mic and reset
  the button. Read-only fields cannot record or receive text. Append without
  sending, fitting `MAX_TEXT` at a word boundary when possible. The error line
  previews up to 80 omitted units. A missing or non-string result is an error.

Tests `dictation through AssemblyAI`, `review 3 H2`, `review 3 L1` and
`review 4 L1` use a fake mic and provider. The recorder error case fires after
0.8 s. The fake-device grant overrode Chrome’s permission setting, so the denial
test rejects the media request. Controls include `dictation-into-field`,
`astra-m4-constructor`, `astra-m4-start`, `astra-m4-onerror`, `astra-m5-mic-off`,
`astra-l2-reply-text`, `r3-h2-dictation-ends`, `r3-l1-dictation-limit` and
`r4-l1-finishing-bound`.

**Access.** Each clip can bill the owner. `POST /api/artifacts/<name>/dictate`
requires a person who may comment. Link visitors (even with link writes) and
pi get 403. No page access gives 404. Repeat the check after reading the clip.
On celld 0.6.3 the Worker could start while uploads above ~256–512 KB were
still arriving. Revoking a grant halfway through a 1.5 MB clip must prevent
the upstream call. Off returns 404 before reading even an oversized body.
Reject non-audio media types with 415 and bodies over 2 MiB with 413.
Tests `dictation: who may` and `review astra M2` pair with `dictation-who`,
`dictation-not-agent`, `dictation-cap`, `astra-m2-asked-again` and
`astra-l3-audio-only`.

**Provider selection.** `scripts/worker-env.sh` passes `TRANSCRIBE*` and
`ASSEMBLYAI_*` settings and requires `TRANSCRIBER`. In `src/worker/transcribers.ts`
each row names a provider, its settings (`?` means optional) and
`transcribe({audio, type, settings, signal})`. No loader, registry or per-entry
validator. The Worker checks the selected row at the start of `fetch()`.
Unknown selectors and missing provider settings give 500 on every route,
including `/api/me`, without echoing a possible key. Checking only at the Docker
entrypoint would miss native dev. Module-scope bindings were empty on celld
0.6.3. See [RT10](#runtime-change-on-2026-12-14) for workerd.

| Provider | Request and result |
|---|---|
| `none` | Boot sets `dictation: false`. Hide the mic and refuse uploads. |
| `assemblyai-dictation` | POST multipart `audio` to `https://dictation.eu.assemblyai.com/v1/transcribe`. Use the raw key in `Authorization`, default cleanup and `llm_response ?? text`. |
| `openai-compatible` | POST multipart `file` as `clip.<subtype>` to `<TRANSCRIBE_BASE_URL>/audio/transcriptions` with `TRANSCRIBE_MODEL` as `model`. Send bearer auth only with a key. Request `response_format=json` because mlx-audio defaults to NDJSON. Set `TRANSCRIBE_LANGUAGE` to override its English default. Read `text`. |

Keep the browser’s WebM or MP4 content type. WAV-only providers need a
different adapter. The filename extension is a compatibility precaution
(openai-python PR 733). Live OpenAI rejection of an extensionless upload was
not verified. Local tests select AssemblyAI and point both providers at one
fake on proxy port + 9. See [provider setup](../README.md#dictation-transcription-services).

**Failures.** A 90 s deadline covers the request and response body. Reject
redirects (`redirect: "error"`). A 307 must send nothing to the second receiver.
Cap both success and error replies at **256 KiB** before parsing, with or without
a declared length. Cancel oversized bodies, including those refused on headers.
A stalled or truncated reply, absent text or any provider failure returns 502.
The field gets fixed wording with the service and status, never provider text.
Reject transcripts containing a secret setting.

Log only service, status, size, exception name and a structured error string
(`error.message`, `detail`, `error` or `title`). Replace values of settings ending
in `KEY`, `TOKEN` or `SECRET` with `[key]` **before** flattening whitespace and
truncating to 300 characters. Even a key across that boundary must disappear.
Never log raw bodies or transcripts. Success is silent.

| Checks | Coverage and controls |
|---|---|
| `tests/transcribers.spec.mjs`, `transcriberCases` | Both adapters in Node, success, 401, 429, 5xx, abort and missing text. Also keyless mode without secret checks and a temporary provider to verify inventory. `transcriber-check`, `transcriber-none-off`, `transcriber-upstream-error`, `transcriber-no-text`, `openai-upstream-error`, `openai-key-optional`, `assemblyai-abort`, `openai-abort`, `astra-l5-inventory`. |
| `openai-compatible asks for JSON always` and `openai-compatible names the file` | Optional language, JSON and filename. `openai-file-name`. |
| `review astra H1, H2, M1, M3 through the Worker` | `dictation-upstream-error`, `astra-h1-provider-text`, `astra-h1-success-key`, `astra-h1-selector`, `astra-h2-answer-limit`, `astra-m1-redirect`, `astra-m1-redirect-workerd` (formerly `astra-m1-redirect-celld`), `astra-m3-broken-answer`. |
| Log and body checks | Log controls include `astra-n1-redact-before-cut`, `astra-n1-no-raw-body` and `astra-n1-no-text-excerpt`. The historical `astra-h1-log-redacted` name has no current script entry. `astra-n2-cancel` checks cancellation. Node fetch and workerd can close connections on teardown even without cancellation. The original celld check distinguished the two. `review astra N2` now checks the stream directly. |
| `dictation off` | Browser tests cover AssemblyAI and off. Only `tests/dictation-off.spec.mjs` routes boot data and disables `LocalNetworkAccessChecks` to allow local sockets. This avoids a `CORE_TRANSCRIBER` restart, another switch or a second stack. `dictation-off-no-mic`. |

Manual checks covered an unset selector, a missing setting and a bypassed
gate, a real off stack (no mic, 404) and both client size guards. The 12
provider and recorder checks include the off-before-read and final-size paths.

#### Negative controls

`tests/negative-controls.sh` gives each control an empty native workerd store.
Resetting only near the **500 MiB** test limit would require a second threshold.
For resets use the [current local instructions](../README.md#local-tests).

On celld, store growth of ~16 MB per control accounted for 31 of 32 unclear
results. Two runs caught 138/141 and 139/142 mutations. Each missed one weak
check (`forward-owner-only` could get 4003 for missing `seen`; the test now
sends a valid `seen` and checks the refusal reason) and two stale patches
(`gate-filter` and `guest-edit-clears-forward`).

Five bridge controls run manually, outside those counts, and each failed as
expected without its guard: `bridge-thread-changed`, `shape-check`,
`change-kinds-closed`, `deleted-thread-pi-had` and `deleted-boolean`.

## Access boundaries and pi gate edges

Tests below use `tests/gate.spec.mjs` unless a different file is named. Manual checks cover bridge code outside `src/`.

| # | Decision | Why | Alternatives considered |
|---|---|---|---|
| X1 | **Close all comments and app sockets on every sharing change** via `Room.versionChanged()` (`4012`, RT5). Reconnect runs `access()` again. Revoked guests get `404`. | Sockets keep their initial identity. Before this guard, two guest writes reached storage after a page went private. Owner and pi also reconnect. The bridge replays above its cursor at least once. C10 handles unconfirmed writes.<br>**Checks.** `H1:` in `tests/access.spec.mjs`. Controls include `sharing-closes-comments`. | Only private currently narrows comment rights, but that can change. Checking every message costs a Platform call. Selective closing needs per-identity rules. |
| X2 | **Bind tool calls to the requesting `MessagePort` and consent to the requesting version.** Recheck the port after consent. Warn and drop stale results and Connect prompts. Release only that version’s waiting calls and close its dialog only while still shown. | Each frame gets a fresh port after `hello`. Previously v1’s held result (request 2) reached v2.<br>**Checks.** `H2: tool results` and `H2: a consent` in `tests/access.spec.mjs`. Controls include `tool-result-stale-dropped`, `tool-call-stale-not-started`, `consent-answer-own-version`, `consent-dialog-own-version`. | Version mismatch rejection would close the old-frame gap in X3 but changes every caller. A version registry duplicates port identity. SDK request-ID checks happen after receipt. Declining stale waits only frees a function. |
| X3 | **Three access gaps remain.** Until remount, an old frame can request and receive a tool result under the new manifest, pinned arguments and consent. Signing out leaves session sockets open. No route revokes a single guest’s grant. | The shell waits 500 ms before reconnecting, then rereads `/api/view`. Remount can take longer. Sign-out affects only the caller’s session. | Version checks (X2) or a session index for closing sockets. Any future grant revocation must also close that guest’s sockets (X1). |
| X4 | **Clear a guest’s forward on edit or pin move.** pi loses the item or entire root thread until the owner forwards the current version as fresh. Duplicate forwards fail. Owner edits and moves reach pi immediately on visible threads. | Approval covers only what the owner saw. The Forward button returns. pi gets no pause notice and may keep working on the approved text.<br>**Checks.** `H1:`. Controls include `guest-edit-clears-forward`, `reforward-after-clear`, `reply-reforward-after-clear`. | Holding a revision marked “edited, not sent to pi” adds state. Blocking edits conflicts with C10. |
| X5 | **Reject incompatible history frames.** Require `id`, `openedSeq`, `seq` and either `deleted: true` or the live fields in X11. Show the error in status and notify once per page until a valid frame arrives. Deliver nothing and keep the cursor. | Worker and bridge deploy separately. Stop following pi sessions before deployment and restart afterwards ([README](../README.md), “Publish from pi”, step 4). An old bridge could consume a deletion as a comment from `undefined`. Reload cannot undo that.<br>**Checks.** `H3:` compares `tests/fixtures/legacy-bridge/comments.js` and the current gate on the same log. Manual controls `shape-check` and `error-once`. | Version the wire format and maintain legacy responses on unversioned sockets. |
| X6 | **Reserve comment IDs across the whole log.** `peopleView()` excludes deleted threads and their deletion events from reconnect history. Connected people receive the deletion live. Storage retains the log. | Reusing an ID made a thread unreplyable. Earlier versions of live threads remain visible to room members and support edit confirmation and “edited” labels.<br>**Checks.** `M5 and M6:`. Controls include `id-unique-whole-log`, `people-view-no-deleted`, `people-view-drops-delete`. | Deleting rows loses ID history and pi tombstones. Human clients have no use for tombstones. |
| X7 | **Reset local test storage explicitly** with `scripts/down.sh local`, `docker rm` and `docker volume rm` for the named stack and its `-workerd` volume. Keep the same `CORE_*` values when resetting a stack. For a fresh store, choose a new `CORE_STACK_NAME` as in [local tests](../README.md#local-tests). | Rare destructive operations should name the container and volume. | Add `--wipe` to `scripts/down.sh` with Docker ownership labels on both objects. |
| X8 | **Keep one change per target** in `agentItems` at the latest `seq` for text, anchor and each reply. | Earlier entries repeat current values. The cursor tracks what pi saw. A stop for a thread skipped because it was already resolved is harmless and accepted.<br>**Checks.** `H1:` includes offline edits. Controls include `one-change-per-target`. | Bridge deduplication duplicates gate logic. Tracking work per thread adds state just to suppress an extra stop. |
| X9 | **Require `seen` on every forward**, including those paired with replies. Send the creation or latest text/pin edit sequence from the owner’s view. Compare with `lastChange` in the room and discard `seen` after checking. | X4 handles later edits. For an intervening edit, refuse with `4003` so the owner can inspect it and retry.<br>**Checks.** `review 4 H1:`. Controls include `forward-seen`. | Store approved revisions or add a server-side pending approval step. |
| X10 | **Retain `forwardSeq` after clearing a forward.** Deleting a thread pi once saw still sends a stop via its tombstone. | pi may still be working on approved text (X4). The log already records visibility.<br>**Checks.** `review 4 M3:`. Controls include `deleted-thread-pi-had`. | Tombstones for every deleted thread leak unseen IDs. |
| X11 | **Validate live fields and restrict change kinds.** Require text, sender, resolution flag, changes and replies. Check optional `resolvedSeq` and nullable numeric `version`. Reply IDs allow string or null. `forwarded` is boolean. An anchor is null or has a string path, optional string tag, label and quote, and optional region with finite `x0`, `y0`, `x1`, `y1` and `covers`. Extra keys are allowed. | The formatter understands `text`, `anchor` and `reply` changes. The last requires a string reply ID. Unknown kinds trigger X5.<br>**Checks.** `review 4 M4:` with manual control `change-kinds-closed`. | Generic formatting could deliver an empty request and advance the cursor. |
| X12 | **Send one stop per tombstone above the cursor**, including owner threads sent to pi. Require `deleted === true` or an absent flag. A paired forward settles only at `seq > reply.seq`. | Comparing with the latest forward misses offline reapproval followed by deletion. Extra stops on skipped threads are acceptable (X8). An earlier cleared forward cannot confirm a later save. Report a saved reply separately if forwarding fails.<br>**Checks.** `review 5 finding 1`, `review 5 finding 2` and `review 5 finding 3`. Manual controls `stop-without-cursor-check` and `deleted-boolean`. Controls include `forward-after-reply`. | Add `firstSeq` to the gate, send repeated stops per forward or change the protocol to carry submission IDs. |
| X13 | **Send both 200 MiB B1 uploads directly to workerd** with the test proxy’s Funnel headers (`Host`, `X-Forwarded-*`, `Tailscale-Funnel-Request: ?1`). Check owner sign-in gives 403 with the marker and 200 without. Pause 5 s after headers for a declared length or 9 MiB for chunked data. Test timeout is 180 s. | On celld, an early 413 could trigger EPIPE in Node’s proxy and yield 502. The initial estimate was 1 failure in 4. A separate run measured 2/20. Direct requests passed 20/20.<br>**Checks.** `B1 body cap` in `tests/review.spec.mjs`. Controls include `body-cap`. | Retrying or extending the pause to 60 s leaves the race. A raw TCP relay adds code if proxy coverage becomes necessary. |
| X14 | **Ask pi to handle one request at a time.** Check the current source before editing because people can revise comments. For changes, republish under the same name with `publish_artifact`. Reply by thread ID with `reply_comment` to explain the change or answer the question. | Fence each person’s text with a random token and prefix lines with `> `. Escape `<salon-place from="the page">` content as untrusted data. Use `Place:`, `Tag:`, `CSS path:`, `Quoted text:` and `Area:`, including `Place: the page background, not an element`.<br>**Checks.** `anchors-room.spec.mjs`, `threads.spec.mjs` and `gate.spec.mjs`. | Keep the earlier labels or send raw JSON, which is harder to read and adds little to existing escaping. |
