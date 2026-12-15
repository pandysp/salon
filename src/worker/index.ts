// App host: sessions, agent bearer tokens and per-page link access (R10/R11).
// Only POST /api/signin/owner trusts Tailscale-User-Login. It requires the app Origin.
// Funnel traffic cannot use owner or agent credentials.
// Check every WebSocket upgrade and every method except GET and HEAD. If present,
// Origin must match APP_ORIGIN and Sec-Fetch-Site must be same-origin or none.
// Content host: the public SDK and signed page files. Identity is ignored.
import { UserError, b64u, rand, ownerName, type Manifest } from "./platform";
import { mcp } from "./mcp";
import { readJson, readBody } from "./body";
import { MAX_DICTATION_BYTES } from "./dictation.js";
import { transcriber, dictationOn, audioType, type Transcriber } from "./transcribers";
export { Platform } from "./platform";
export { Room } from "./room.js";

declare const __SHELL_JS__: string, __SHELL_CSS__: string, __SDK_JS__: string;

type Env = { APP_ORIGIN: string; CONTENT_ORIGIN: string; OWNER_LOGINS: string; OWNER_NAME?: string; AGENT_TOKEN: string; MCP_SERVERS: string; TOKEN_KEY: string;
  TRANSCRIBER: string; PLATFORM: any; ROOM: any; [setting: string]: any };
export type Viewer =
  | { kind: "owner"; id: "owner"; name: string }
  | { kind: "agent"; id: "agent"; name: "pi" }
  | { kind: "guest"; id: string; name: string; guestId: string }
  | { kind: "public"; id: null; name: null };

const P = (env: Env) => env.PLATFORM.getByName("main");
const COMMON = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { ...COMMON, "content-type": "application/json", "cache-control": "no-store", ...headers } });
// Match "; " with at most one ASCII space so a parent-domain cookie like "<U+00A0>__Host-session"
// cannot shadow __Host-session (R9).
const cookieOf = (req: Request, name: string) =>
  new RegExp(`(?:^|; ?)${name.replace(/[$]/g, "\\$")}=([^;]+)`).exec(req.headers.get("cookie") ?? "")?.[1] ?? null;
const setCookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`; // host-only (no Domain)

// Tailscale Serve strips client-sent copies of both headers and adds the Funnel marker on public traffic.
function tailnetOwner(req: Request, env: Env) {
  const login = req.headers.get("tailscale-user-login");
  const owners = env.OWNER_LOGINS.split(",").map((s) => s.trim()).filter(Boolean);
  return !!login && !req.headers.has("tailscale-funnel-request") && owners.includes(login);
}
const sha = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
async function sameSecret(a: string, b: string) { // compare SHA-256 digests for fixed-length timing
  const [x, y] = [await sha(a), await sha(b)];
  return x.every((v, i) => v === y[i]);
}

// Single identity boundary: on Funnel traffic, agent tokens are refused and owner sessions count as
// signed out (PUBLIC) so link tokens still work off-tailnet (R1).
async function identify(req: Request, env: Env): Promise<Viewer> {
  const funnel = req.headers.has("tailscale-funnel-request");
  const auth = req.headers.get("authorization");
  if (auth !== null) {
    const m = /^Bearer (.+)$/.exec(auth);
    if (!m || !env.AGENT_TOKEN || !(await sameSecret(m[1], env.AGENT_TOKEN))) throw new UserError(401, "invalid bearer token");
    if (funnel) throw new UserError(403, "the agent token works only from the tailnet");
    return { kind: "agent", id: "agent", name: "pi" };
  }
  const sid = cookieOf(req, "__Host-session");
  if (sid) {
    const s = await P(env).session(sid);
    if (s?.subject === "owner") return funnel ? PUBLIC : { kind: "owner", id: "owner", name: ownerName(env) };
    if (s) return { kind: "guest", id: s.subject, name: s.name!, guestId: s.subject.slice(2) };
  }
  return PUBLIC;
}
const PUBLIC: Viewer = { kind: "public", id: null, name: null };

// Allow clients such as pi to omit Origin. Owner sign-in separately requires the app origin.
function foreignOrigin(req: Request, env: Env) {
  const origin = req.headers.get("origin"), site = req.headers.get("sec-fetch-site");
  if (origin !== null && origin !== env.APP_ORIGIN) return `origin ${origin}`;
  if (site !== null && site !== "same-origin" && site !== "none") return `sec-fetch-site ${site}`;
  return null;
}

const CONTENT_CSP = (env: Env) =>
  `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; ` +
  `frame-ancestors ${env.APP_ORIGIN}; form-action 'none'; base-uri 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; manifest-src 'none'`;
const APP_CSP = (env: Env) =>
  `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; ` +
  `frame-src ${env.CONTENT_ORIGIN}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    // Validate TRANSCRIBER on every request so misconfiguration fails readiness checks (/api/me -> 500).
    const t = transcriber(env);
    if ("problems" in t) return json({ error: `transcription is misconfigured: ${t.problems.join("; ")} (see README)` }, 500);
    try {
      // Compare hosts, not full origins: Tailscale Serve terminates TLS and proxies plain HTTP with Host preserved.
      if (url.host === new URL(env.CONTENT_ORIGIN).host) return await content(req, env, url);
      if (url.host === new URL(env.APP_ORIGIN).host) return await app(req, env, url, t);
      return new Response(`unknown host ${url.host}`, { status: 421, headers: COMMON });
    } catch (e: any) {
      const status = UserError.statusOf(e);
      if (status !== undefined) return json({ error: e.message }, status);
      console.log(`error ${req.method} ${url.pathname}: ${e?.stack ?? e}`);
      return json({ error: "internal error" }, 500);
    }
  },
};

// ---------------- content host: artifact files only ----------------
// Document types are restricted to their safe fetch destination so top-level navigation cannot run
// HTML or SVG scripts outside the sandbox and shell frame-src (R7).
const DOCUMENT_DEST: Record<string, string> = { "text/html": "iframe", "image/svg+xml": "image" };
async function content(req: Request, env: Env, url: URL) {
  const headers = { ...COMMON, "content-security-policy": CONTENT_CSP(env) };
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405, headers });
  if (url.pathname === "/_sdk/artifact-sdk.js")
    return new Response(__SDK_JS__, { headers: { ...headers, "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
  const m = /^\/c\/([^/]+)\/(.+)$/.exec(url.pathname);
  if (!m) return new Response("not found", { status: 404, headers });
  const f = await P(env).readContent(decodeURIComponent(m[1]), decodeURIComponent(m[2]));
  if (!f) return new Response("not found or link expired", { status: 404, headers });
  const dest = DOCUMENT_DEST[f.contentType.split(";")[0]];
  if (dest && req.headers.get("sec-fetch-dest") !== dest) return new Response("Open this page through its viewer link.", { status: 403, headers });
  return new Response(f.body, { headers: { ...headers, "content-type": f.contentType, "cache-control": "private, max-age=3600" } });
}

// ---------------- app host ----------------
async function app(req: Request, env: Env, url: URL, dictation: { entry: Transcriber; settings: Record<string, string> }): Promise<Response> {
  const path = url.pathname, method = req.method;
  const isWs = req.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (method !== "GET" && method !== "HEAD" || isWs) {
    const bad = foreignOrigin(req, env);
    if (bad) {
      console.log(`refused cross-origin ${method} ${path}: ${bad}`);
      return json({ error: "cross-origin request refused" }, 403);
    }
  }
  if (path === "/assets/shell.js") return new Response(__SHELL_JS__, { headers: { ...COMMON, "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
  if (path === "/assets/shell.css") return new Response(__SHELL_CSS__, { headers: { ...COMMON, "content-type": "text/css; charset=utf-8", "cache-control": "no-cache" } });
  if (path === "/favicon.ico") return new Response(null, { status: 204, headers: COMMON });

  const viewer = await identify(req, env);
  const platform = P(env);
  const k = url.searchParams.get("k");
  const need = (...kinds: string[]) => { if (!kinds.includes(viewer.kind)) throw new UserError(403, `${kinds.join(" or ")} only`); };
  const body = () => readJson(req);
  let seg = path.split("/").slice(1).map(decodeURIComponent);

  // ---- shell pages (server checks access and injects JSON boot data) ----
  if (method === "GET" && !path.startsWith("/api/")) {
    if (path === "/") return page(env, { page: "home", viewer: pub(viewer) });
    if (path === "/signin") return page(env, { page: "signin", viewer: pub(viewer) });
    if (seg[0] === "invite" && seg[1]) return page(env, { page: "invite", viewer: pub(viewer), token: seg[1] });
    if (seg[0] === "v" && seg[1]) {
      const acc = await platform.access(seg[1], viewer, k);
      if (!acc) return page(env, { page: "noaccess", viewer: pub(viewer), artifact: seg[1] }, 404);
      return page(env, { // shell fetches version and content URL from /api/view for both initial load and live swaps
        page: "viewer", viewer: pub(viewer), artifact: acc.name, sharing: acc.sharing, title: acc.manifest.title ?? acc.name,
        canComment: acc.comment, canWrite: acc.write, contentOrigin: env.CONTENT_ORIGIN,
        dictation: dictationOn(env),
      }, 200, visitorCookie(req, acc));
    }
    return page(env, { page: "notfound", viewer: pub(viewer) }, 404);
  }

  // ---- API ----
  if (seg[0] !== "api") return json({ error: "not found" }, 404);
  seg = seg.slice(1);
  const r = `${method} /${seg[0] ?? ""}`;

  if (r === "GET /me") return json(pub(viewer));


  // Owner sign-in: the only route that honors Tailscale-User-Login; requires exact APP_ORIGIN (D6, D20).
  if (r === "POST /signin" && seg[1] === "owner") {
    if (req.headers.get("origin") !== env.APP_ORIGIN) throw new UserError(403, "owner sign-in needs the app origin");
    if (!tailnetOwner(req, env)) throw new UserError(403, `Owner sign-in works only from ${ownerName(env)}'s tailnet.`);
    const s = await platform.ownerSession();
    return json({ ok: true }, 200, { "set-cookie": setCookie("__Host-session", s.token, s.maxAge) });
  }

  // passkeys + invites
  if (seg[0] === "invites" && seg[1]) {
    const token = seg[1];
    if (method === "GET" && seg.length === 2) return json(await platform.inviteInfo(token));
    if (method === "POST" && seg[2] === "options") return json(await platform.registerOptions(token));
    if (method === "POST" && seg[2] === "verify") {
      const b = await body();
      const res = await platform.registerVerify(token, b.flow, b.response, b.name);
      return json({ artifact: res.artifact }, 200, { "set-cookie": setCookie("__Host-session", res.session.token, res.session.maxAge) });
    }
    if (method === "POST" && seg[2] === "accept") {
      if (viewer.kind !== "guest") throw new UserError(401, "sign in first");
      return json(await platform.acceptInvite(token, viewer.guestId));
    }
  }
  if (r === "POST /signin" && seg[1] === "options") return json(await platform.signinOptions());
  if (r === "POST /signin" && seg[1] === "verify") {
    const b = await body();
    const res = await platform.signinVerify(b.flow, b.response);
    return json({ ok: true }, 200, { "set-cookie": setCookie("__Host-session", res.session.token, res.session.maxAge) });
  }
  if (r === "POST /signout") {
    const sid = cookieOf(req, "__Host-session");
    if (sid) await platform.endSession(sid);
    return json({ ok: true }, 200, { "set-cookie": setCookie("__Host-session", "", 0) });
  }

  // pi authoring MCP endpoint: agent bearer on tailnet only
  if (seg[0] === "mcp" && seg.length === 1) { need("agent"); return mcp(req, env); }

  // artifacts
  if (seg[0] === "artifacts") {
    const name = seg[1], action = seg[2];
    if (method === "GET" && !name) return json(await platform.listFor(viewer));
    // Dictation (C10): signed-in people who can comment only (never link visitors or agent tokens).
    if (method === "POST" && name && action === "dictate" && !seg[3]) {
      const may = async (v: Viewer) => {
        const acc = await platform.access(name, v, k);
        if (!acc) return json({ error: "no access" }, 404);
        if (!acc.comment || v.kind === "agent") return json({ error: "dictation is for people who may comment" }, 403);
        return null;
      };
      const refused = await may(viewer);
      if (refused) return refused;
      // Check before reading the upload so disabled dictation returns 404 instead of 413.
      if (!dictationOn(env)) return json({ error: "dictation is off" }, 404);
      const type = audioType(req.headers.get("content-type"));
      if (!type) return json({ error: "the clip must be audio (audio/webm, audio/mp4, …)" }, 415);
      const audio = await readBody(req, MAX_DICTATION_BYTES, type);
      // Re-check access after upload completes so a revocation mid-upload cannot bill the provider.
      const stillRefused = await may(await identify(req, env));
      if (stillRefused) return stillRefused;
      const { entry, settings } = dictation;
      return json(await entry.transcribe({ audio, type, settings, signal: AbortSignal.timeout(90_000) }));
    }
    need("owner", "agent");
    if (method === "GET" && name && !action) {
      const d = await platform.details(name);
      // Return the live link URL only to an owner session without rotating it; pi never sees it (R2).
      return json(viewer.kind === "owner" ? { ...d, link: linkUrl(env, name, await platform.link(name)) } : d);
    }
    if (method === "POST" && action === "versions" && !seg[3]) { const b = await body(); return json(await platform.publish(name, b.manifest, b.files, viewer.id!)); }
    need("owner");
    // the approval gate: owner approves a waiting version before guests see it (T6)
    if (method === "POST" && action === "versions" && seg[3] && seg[4] === "approve") return json(await platform.approve(name, Number(seg[3])));
    if (method === "POST" && action === "link-write") { const b = await body(); return json(await platform.setLinkWrite(name, b.on)); }
    if (method === "POST" && action === "rollback") { const b = await body(); return json(await platform.rollback(name, b.version)); }
    if (method === "POST" && action === "sharing") {
      const b = await body(), s = await platform.setSharing(name, b.mode);
      return json({ sharing: s.sharing, warning: s.warning, link_write: s.link_write, ...(s.link_token ? { url: linkUrl(env, name, s.link_token) } : {}) });
    }
    if (method === "POST" && action === "invites") {
      const b = await body();
      const { token } = await platform.createInvite(name, b.label);
      return json({ url: `${env.APP_ORIGIN}/invite/${token}` });
    }
    if (method === "GET" && action === "archive") return json(await env.ROOM.getByName("app:" + name).archived());
  }

  // rooms: /api/rooms/<artifact>/app|comments (WebSocket)
  if (r === "GET /rooms" && seg[1] && (seg[2] === "app" || seg[2] === "comments")) {
    if (!isWs) return json({ error: "WebSocket expected" }, 426);
    const acc = await platform.access(seg[1], viewer, k);
    if (!acc || (seg[2] === "comments" && !acc.comment)) return json({ error: "no access" }, 404);
    const headers = new Headers(req.headers);
    // Strip any client-supplied x-room-from; omitting it makes the socket read-only (R10).
    headers.delete("x-room-from");
    // Personal versions (viewer tools) disable app-room writes for everyone (T16); comments require `write`.
    const writes = seg[2] === "app" ? acc.roomWrite && !personal(acc.manifest) : acc.write;
    if (writes) headers.set("x-room-from", acc.write ? viewer.id! : await visitorFrom(req));
    headers.set("x-room-kind", seg[2]);
    return env.ROOM.getByName(`${seg[2]}:${acc.name}`).fetch(new Request(req.url, { headers }));
  }

  // Current version and content URL for this viewer (re-read by the shell on every room reconnect).
  if (r === "GET /view" && seg[1]) {
    const acc = await platform.access(seg[1], viewer, k);
    if (!acc) return json({ error: "no access" }, 404);
    const cap = await platform.contentCap(acc.name, acc.version);
    const vt = ((acc.manifest as Manifest).tools ?? []).filter((t) => t.binding === "viewer");
    return json({
      version: acc.version, src: `${env.CONTENT_ORIGIN}/c/${encodeURIComponent(cap)}/index.html`,
      roomWrite: acc.roomWrite && !personal(acc.manifest),
      consent: acc.write && vt.length ? { needed: !(await platform.hasConsent(viewer.id, acc.name, acc.version)), tools: vt.map((t) => ({ name: t.name, server: t.server })) } : null,
      ...(viewer.kind === "owner" ? { approval: await platform.approval(acc.name) } : {}),
      ...(acc.comment ? { people: await platform.guestNames(acc.name) } : {}),
    });
  }

  // Viewer-tool consent for one version (declines are kept only in shell memory, T5).
  if (r === "POST /consent" && seg[1]) {
    if (viewer.kind !== "owner" && viewer.kind !== "guest") throw new UserError(401, "sign in first");
    const acc = await platform.access(seg[1], viewer, null);
    if (!acc || !acc.write) return json({ error: "no access" }, 404);
    const b = await body();
    if (b.version !== acc.version) throw new UserError(409, "the page changed; reload and decide again");
    return json(await platform.consent(viewer.id, acc.name, acc.version));
  }

  // MCP OAuth flow: POST to start; top-level GET callback bound to the initiating subject (T4).
  if (r === "POST /connect" && seg[1] && seg[2] === "start") {
    if (viewer.kind !== "owner" && viewer.kind !== "guest") throw new UserError(401, "sign in first");
    const b = await body(), back = typeof b.return === "string" && b.return.startsWith("/") && !b.return.startsWith("//") ? b.return : "/";
    return json(await platform.connectStart(viewer.id, seg[1], back));
  }
  if (r === "GET /connect" && seg[1] === "callback") {
    if (viewer.kind !== "owner" && viewer.kind !== "guest") throw new UserError(401, "sign in first");
    const state = url.searchParams.get("state"), code = url.searchParams.get("code");
    if (!state || !code) throw new UserError(400, `authorization was not granted (${url.searchParams.get("error") ?? "no code"})`);
    const { returnTo } = await platform.connectFinish(viewer.id, state, code);
    return new Response(null, { status: 303, headers: { ...COMMON, location: returnTo, "cache-control": "no-store" } });
  }

  // Tool calls from the shell: enforces access, manifest, binding, pinned args and consent before MCP.
  if (method === "POST" && seg[0] === "tools" && seg[1] && seg[2]) {
    const acc = await platform.access(seg[1], viewer, k);
    if (!acc) return json({ ok: false, error: "no access" }, 404);
    const tool = (acc.manifest as Manifest).tools?.find((t) => t.name === seg[2]);
    if (!acc.write) return json({ ok: false, error: "view_only", message: "link visitors view only" }, 403);
    if (!tool) {
      await platform.event("tool-denied", acc.name, viewer.id, { tool: seg[2], reason: "not in manifest" });
      return json({ ok: false, error: "not_declared", message: `tool "${seg[2]}" is not declared in this artifact's manifest` }, 403);
    }
    const args = await body();
    if (args === null || typeof args !== "object" || Array.isArray(args)) return json({ ok: false, error: "bad_args", message: "arguments must be a JSON object" }, 400);
    if (tool.binding === "owner" && Object.keys(args ?? {}).length > 0) {
      await platform.event("tool-denied", acc.name, viewer.id, { tool: tool.name, reason: "client args for an owner tool" });
      return json({ ok: false, error: "args_pinned", message: "owner tools take no arguments from the page" }, 403);
    }
    if (tool.binding === "viewer" && !(await platform.hasConsent(viewer.id, acc.name, acc.version)))
      return json({ ok: false, error: "consent_required", message: "the viewer has not agreed to this page's tools yet" }, 403);
    const res = tool.binding === "owner"
      ? await platform.callTool(acc.name, tool, tool.args ?? {}, "owner", viewer.id!)
      : await platform.callTool(acc.name, tool, args, viewer.id, viewer.id);
    return json(res, res.ok ? 200 : TOOL_STATUS[res.error] ?? 502);
  }

  if (r === "GET /events") { need("owner"); return json(await platform.events(url.searchParams.get("artifact") ?? undefined)); }

  return json({ error: "not found" }, 404);
}

const pub = (v: Viewer) => ({ kind: v.kind, id: v.id, name: v.name });
// Versions declaring viewer tools show personal data and keep the app room read-only (T16).
const personal = (m: Manifest) => (m.tools ?? []).some((t) => t.binding === "viewer");
// Writable link visitors (R11): hash __Host-visitor into `v:<hash>` so other viewers who see `from`
// cannot copy the cookie and impersonate them. Falls back to a per-socket random id without a cookie.
const VISITOR_RE = /^[A-Za-z0-9_-]{43}$/, VISITOR_TTL = 400 * 86400;
const visitorCookie = (req: Request, acc: { write: boolean; roomWrite: boolean }): Record<string, string> =>
  !acc.write && acc.roomWrite && !VISITOR_RE.test(cookieOf(req, "__Host-visitor") ?? "")
    ? { "set-cookie": setCookie("__Host-visitor", rand(32), VISITOR_TTL) } : {};
async function visitorFrom(req: Request) {
  const c = cookieOf(req, "__Host-visitor");
  const id = c && VISITOR_RE.test(c) ? b64u(await sha(c)).slice(0, 22) : rand(16);
  return "v:" + id;
}
const linkUrl = (env: Env, name: string, token: string | null) => (token ? `${env.APP_ORIGIN}/v/${encodeURIComponent(name)}?k=${token}` : null);
const TOOL_STATUS: Record<string, number> = { not_connected: 409, owner_not_connected: 409, unknown_tool: 403, not_read_only: 403, egress_denied: 502, upstream_error: 502 };

function page(env: Env, boot: Record<string, unknown>, status = 200, extra: Record<string, string> = {}) {
  const data = JSON.stringify({ appOrigin: env.APP_ORIGIN, ownerName: ownerName(env), ...boot }).replace(/</g, "\\u003c");
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Artifacts</title><link rel="stylesheet" href="/assets/shell.css"><script type="application/json" id="boot">${data}</script>
<script type="module" src="/assets/shell.js"></script></head><body><div id="root"></div></body></html>`,
    { status, headers: { ...COMMON, ...extra, "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": APP_CSP(env) } });
}

