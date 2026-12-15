// Platform Durable Object ("main"): single SQLite source of truth for guests, passkeys, invites,
// sessions, artifacts, sharing, immutable versions/files, MCP connections, consents and events.
// Rooms live in Room DOs (room.js); Platform calls them only for seq, rollback and versionChanged.
// Called via RPC from the Worker after authentication (index.ts).
import { DurableObject } from "cloudflare:workers";
import { loadServers, gatewayFetch, seal, unseal, provider, callMcp, authorize, EgressDenied, type ServerConfig, type ConnState } from "./tools";
import {
  generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse,
} from "@simplewebauthn/server";

export type Sharing = "private" | "invited" | "link";
// Owner tools run with pinned manifest args; `server` names a configured MCP server, never a URL.
export type Tool = { name: string; server: string; binding: "owner" | "viewer"; access: "read"; args?: Record<string, unknown> };
export type Manifest = { title?: string; tools?: Tool[] };

const DAY = 86400_000;
const SESSION_TTL = 30 * DAY, INVITE_TTL = 14 * DAY, CHALLENGE_TTL = 5 * 60_000;
const MAX_CHALLENGES = 1000; // pending passkey prompts; oldest evicted at cap (R5, RT3)
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PATH_RE = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/; // relative, no "..", no leading dot
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8", json: "application/json", svg: "image/svg+xml", txt: "text/plain; charset=utf-8",
};

const enc = new TextEncoder();
export const b64u = (buf: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const rand = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s: string) => b64u(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const fromB64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

import { UserError } from "./errors";
export { UserError };
export const ownerName = (env: { OWNER_NAME?: string }) => env.OWNER_NAME?.trim() || "Owner";

export class Platform extends DurableObject<any> {
  #key: Promise<CryptoKey> | null = null;
  constructor(ctx: DurableObjectState, env: any) {
    super(ctx, env);
    const s = ctx.storage.sql;
    for (const ddl of [
      "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS guests (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, guest_id TEXT NOT NULL, public_key TEXT NOT NULL, counter INTEGER NOT NULL, transports TEXT, created_at INTEGER NOT NULL)",
      // Stored in SQLite so pending passkey prompts survive idle eviction (RT3).
      "CREATE TABLE IF NOT EXISTS challenges (flow TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, challenge TEXT NOT NULL, invite TEXT, user_id TEXT, expires_at INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS invites (token_hash TEXT PRIMARY KEY, artifact TEXT NOT NULL, label TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_by TEXT, used_at INTEGER)",
      // subject: "owner" or "g:<guest id>"
      "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, subject TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS artifacts (name TEXT PRIMARY KEY, sharing TEXT NOT NULL, link_token TEXT, current_version INTEGER NOT NULL, created_at INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS grants (artifact TEXT NOT NULL, guest_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (artifact, guest_id))",
      // approved_at is NULL while waiting for owner approval (viewer tools or changed owner queries, T6).
      "CREATE TABLE IF NOT EXISTS versions (artifact TEXT NOT NULL, version INTEGER NOT NULL, manifest TEXT NOT NULL, room_seq INTEGER NOT NULL, restored_from INTEGER, created_at INTEGER NOT NULL, approved_at INTEGER, PRIMARY KEY (artifact, version))",
      "CREATE TABLE IF NOT EXISTS files (artifact TEXT NOT NULL, version INTEGER NOT NULL, path TEXT NOT NULL, content_type TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY (artifact, version, path))",
      "CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL, artifact TEXT, viewer TEXT, detail TEXT)",
      // data: AES-GCM sealed ConnState (T3); state_hash locates the row during OAuth callback (T4).
      "CREATE TABLE IF NOT EXISTS connections (subject TEXT NOT NULL, server TEXT NOT NULL, data BLOB NOT NULL, state_hash TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (subject, server))",
      "CREATE TABLE IF NOT EXISTS consents (subject TEXT NOT NULL, artifact TEXT NOT NULL, version INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (subject, artifact, version))",
    ]) s.exec(ddl);
    // Schema migration for databases created before per-page link writes (R11).
    if (!s.exec("SELECT 1 FROM pragma_table_info('artifacts') WHERE name = 'link_write'").toArray().length)
      s.exec("ALTER TABLE artifacts ADD COLUMN link_write INTEGER NOT NULL DEFAULT 0");
  }
  #sql(q: string, ...a: any[]) { return this.ctx.storage.sql.exec(q, ...a).toArray() as any[]; }
  #one(q: string, ...a: any[]) { return this.#sql(q, ...a)[0] ?? null; }

  // ---- content capability signing (HMAC-SHA256, key generated once in SQLite) ----
  #hmac() {
    return (this.#key ??= (async () => {
      let raw = this.#one("SELECT v FROM meta WHERE k = 'hmac'")?.v;
      if (!raw) { raw = rand(32); this.#sql("INSERT INTO meta (k, v) VALUES ('hmac', ?)", raw); }
      return crypto.subtle.importKey("raw", fromB64u(raw), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    })());
  }
  async #sign(v: string) { return b64u(await crypto.subtle.sign("HMAC", await this.#hmac(), enc.encode(v))); }
  // `bind` is authenticated without being carried in `signed` (caller supplies it on verification).
  async #verify(signed: string, bind: string): Promise<string | null> {
    const i = signed.lastIndexOf(".");
    if (i < 0) return null;
    const v = signed.slice(0, i), sig = signed.slice(i + 1);
    // Enforce canonical base64url so non-zero padding bits cannot create alternate valid spellings.
    try { if (b64u(fromB64u(sig)) !== sig) return null; } catch { return null; }
    try { return (await crypto.subtle.verify("HMAC", await this.#hmac(), fromB64u(sig), enc.encode(`${v}~${bind}`))) ? v : null; } catch { return null; }
  }

  // Bind capabilities to link_token (rotated on every setSharing, R2) without putting the token in the URL.
  #capKey(a: { link_token: string | null }) { return a.link_token ?? ""; }
  async contentCap(artifact: string, version: number, ttlMs = 12 * 3600_000) {
    const v = `${artifact}~${version}~${Date.now() + ttlMs}`;
    return `${v}.${await this.#sign(`${v}~${this.#capKey(this.#artifact(artifact))}`)}`;
  }
  async readContent(cap: string, path: string) {
    const a = this.#one("SELECT current_version, link_token FROM artifacts WHERE name = ?", cap.split("~")[0]);
    if (!a) return null;
    const v = await this.#verify(cap, this.#capKey(a));
    if (!v) return null;
    const [artifact, version, exp] = v.split("~");
    if (Number(exp) < Date.now()) return null;
    if (a.current_version !== Number(version) && this.#approvedVersion(artifact) !== Number(version)) return null;
    const f = this.#one("SELECT content_type, body FROM files WHERE artifact = ? AND version = ? AND path = ?", artifact, Number(version), path);
    return f ? { contentType: f.content_type as string, body: f.body as ArrayBuffer } : null;
  }


  // ---- sessions ----
  async session(token: string): Promise<{ subject: string; name: string | null } | null> {
    const s = this.#one("SELECT subject FROM sessions WHERE token_hash = ? AND expires_at > ?", await sha256(token), Date.now());
    if (!s) return null;
    if (s.subject === "owner") return { subject: "owner", name: null };
    const g = this.#one("SELECT name FROM guests WHERE id = ?", s.subject.slice(2));
    return g ? { subject: s.subject, name: g.name } : null;
  }
  async ownerSession() { this.event("owner-signin", null, "owner", null); return this.#newSession("owner"); }
  async #newSession(subject: string) {
    const token = rand(32), now = Date.now();
    this.#sql("INSERT INTO sessions (token_hash, subject, created_at, expires_at) VALUES (?, ?, ?, ?)", await sha256(token), subject, now, now + SESSION_TTL);
    return { token, maxAge: SESSION_TTL / 1000 };
  }

  async endSession(token: string) { this.#sql("DELETE FROM sessions WHERE token_hash = ?", await sha256(token)); }

  // ---- invites (single-use) ----
  async createInvite(artifact: string, label: string) {
    this.#artifact(artifact);
    label = String(label ?? "").trim().slice(0, 80);
    if (!label) throw new UserError(400, "an invite needs a label (who it is for)");
    const token = rand(24), now = Date.now();
    this.#sql("INSERT INTO invites (token_hash, artifact, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)", await sha256(token), artifact, label, now, now + INVITE_TTL);
    this.event("invite-created", artifact, "owner", { label });
    return { token };
  }
  async #invite(token: string) {
    const i = this.#one("SELECT * FROM invites WHERE token_hash = ?", await sha256(String(token)));
    if (!i) throw new UserError(404, "This invite link is not valid.");
    if (i.used_by) throw new UserError(410, "This invite link has already been used.");
    if (i.expires_at < Date.now()) throw new UserError(410, "This invite link has expired.");
    return i;
  }
  async inviteInfo(token: string) { const i = await this.#invite(token); return { artifact: i.artifact, label: i.label }; }
  async acceptInvite(token: string, guestId: string) {
    const i = await this.#invite(token);
    this.#useInvite(i, guestId);
    return { artifact: i.artifact as string };
  }
  // Atomic claim guards against two concurrent registrations passing #invite() before awaiting (R8).
  #useInvite(i: any, guestId: string) {
    if (!this.#sql("UPDATE invites SET used_by = ?, used_at = ? WHERE token_hash = ? AND used_by IS NULL RETURNING token_hash", guestId, Date.now(), i.token_hash).length)
      throw new UserError(410, "This invite link has already been used.");
    this.#sql("INSERT OR IGNORE INTO grants (artifact, guest_id, created_at) VALUES (?, ?, ?)", i.artifact, guestId, Date.now());
    this.event("invite-used", i.artifact, "g:" + guestId, { label: i.label });
  }

  // ---- passkeys (WebAuthn, RP = app host) ----
  #rp() { const u = new URL(this.env.APP_ORIGIN); return { rpID: u.hostname, origin: u.origin }; }
  async registerOptions(token: string) {
    const i = await this.#invite(token);
    const userId = rand(16);
    const options = await generateRegistrationOptions({
      rpName: "Artifacts", rpID: this.#rp().rpID, userName: i.label, userID: fromB64u(userId), attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    });
    return { flow: this.#newChallenge("register", options.challenge, i.token_hash, userId), options };
  }
  // Purge expired rows first, then evict by insertion order (rowid) so ties stay deterministic (RT3, R5).
  #newChallenge(kind: "register" | "signin", challenge: string, invite: string | null = null, userId: string | null = null) {
    const flow = rand(16), now = Date.now();
    this.#sql("DELETE FROM challenges WHERE expires_at <= ?", now);
    this.#sql("DELETE FROM challenges WHERE rowid IN (SELECT rowid FROM challenges ORDER BY rowid DESC LIMIT -1 OFFSET ?)", MAX_CHALLENGES - 1);
    this.#sql("INSERT INTO challenges (flow, kind, challenge, invite, user_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)", flow, kind, challenge, invite, userId, now + CHALLENGE_TTL);
    return flow;
  }
  #takeChallenge(flow: string, kind: string) { // atomic single use, consumed even if verification fails
    const c = this.#one("DELETE FROM challenges WHERE flow = ? RETURNING *", String(flow));
    if (c?.kind !== kind || c.expires_at <= Date.now()) throw new UserError(400, "sign-in attempt expired, try again");
    return c;
  }
  async registerVerify(token: string, flow: string, response: any, name: string) {
    const i = await this.#invite(token);
    const c = this.#takeChallenge(flow, "register");
    if (c.invite !== i.token_hash) throw new UserError(400, "flow does not belong to this invite");
    const v = await verifyRegistrationResponse({ response, expectedChallenge: c.challenge, expectedOrigin: this.#rp().origin, expectedRPID: this.#rp().rpID });
    if (!v.verified || !v.registrationInfo) throw new UserError(400, "passkey could not be verified");
    const cred = v.registrationInfo.credential, guestId = c.user_id as string;
    this.#useInvite(i, guestId); // claim before inserting guest/credential so a losing race leaves no orphan rows
    this.#sql("INSERT INTO guests (id, name, created_at) VALUES (?, ?, ?)", guestId, String(name ?? "").trim().slice(0, 80) || i.label, Date.now());
    this.#sql("INSERT INTO credentials (id, guest_id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      cred.id, guestId, b64u(cred.publicKey), cred.counter, JSON.stringify(cred.transports ?? []), Date.now());
    return { artifact: i.artifact as string, session: await this.#newSession("g:" + guestId) };
  }
  async signinOptions() {
    const options = await generateAuthenticationOptions({ rpID: this.#rp().rpID, userVerification: "preferred" });
    return { flow: this.#newChallenge("signin", options.challenge), options };
  }
  async signinVerify(flow: string, response: any) {
    const c = this.#takeChallenge(flow, "signin");
    const cred = this.#one("SELECT * FROM credentials WHERE id = ?", String(response?.id));
    if (!cred) throw new UserError(401, "unknown passkey");
    const v = await verifyAuthenticationResponse({
      response, expectedChallenge: c.challenge, expectedOrigin: this.#rp().origin, expectedRPID: this.#rp().rpID,
      credential: { id: cred.id, publicKey: fromB64u(cred.public_key), counter: cred.counter, transports: JSON.parse(cred.transports) },
    });
    if (!v.verified) throw new UserError(401, "passkey could not be verified");
    this.#sql("UPDATE credentials SET counter = ? WHERE id = ?", v.authenticationInfo.newCounter, cred.id);
    this.event("signin", null, "g:" + cred.guest_id, null);
    return { session: await this.#newSession("g:" + cred.guest_id) };
  }

  // ---- artifacts, sharing, access ----
  #artifact(name: string) {
    const a = this.#one("SELECT * FROM artifacts WHERE name = ?", name);
    if (!a) throw new UserError(404, "no such artifact");
    return a;
  }
  guestNames(name: string): Record<string, string> {
    return Object.fromEntries(this.#sql("SELECT g.id, g.name FROM grants r JOIN guests g ON g.id = r.guest_id WHERE r.artifact = ?", name).map((g) => [`g:${g.id}`, g.name]));
  }
  // Central access decision; returns null when denied (Worker responds 404 to hide existence).
  access(name: string, viewer: { kind: string; guestId?: string }, k?: string | null) {
    const a = this.#one("SELECT * FROM artifacts WHERE name = ?", name);
    if (!a) return null;
    const granted = viewer.kind === "guest" && !!this.#one("SELECT 1 AS x FROM grants WHERE artifact = ? AND guest_id = ?", name, viewer.guestId);
    const owner = viewer.kind === "owner" || viewer.kind === "agent";
    const linkOk = a.sharing === "link" && !!a.link_token && k === a.link_token;
    const view = owner || (a.sharing !== "private" && granted) || linkOk;
    if (!view) return null;
    // Owner and pi see current_version; guests and link visitors see only the latest approved version (T6).
    const version = owner ? a.current_version as number : this.#approvedVersion(name);
    const write = owner || (granted && a.sharing !== "private");
    if (version === null) return null;
    const v = this.#one("SELECT manifest FROM versions WHERE artifact = ? AND version = ?", name, version);
    return {
      name, sharing: a.sharing as Sharing, version, manifest: JSON.parse(v.manifest) as Manifest,
      comment: viewer.kind === "owner" || viewer.kind === "agent" || (granted && a.sharing !== "private"),
      write, // Owner, pi and guests with a grant on a shared page (R10).
      roomWrite: write || (linkOk && a.link_write === 1), // R11 adds link visitors for the app room only. T16 can still block all app writes.
    };
  }
  async setLinkWrite(name: string, on: boolean) {
    if (typeof on !== "boolean") throw new UserError(400, "on must be true or false");
    const a = this.#artifact(name);
    if (on && a.sharing !== "link") throw new UserError(409, "link visitors can write only while sharing is 'anyone with the link'");
    this.#sql("UPDATE artifacts SET link_write = ? WHERE name = ?", on ? 1 : 0, name);
    this.event("link-write", name, "owner", { from: a.link_write === 1, to: on });
    await this.env.ROOM.getByName("app:" + name).versionChanged();
    return { link_write: on };
  }
  async setSharing(name: string, mode: Sharing) {
    if (!["private", "invited", "link"].includes(mode)) throw new UserError(400, "sharing must be private | invited | link");
    const a = this.#artifact(name);
    // Rotate link_token on every change so revoked links and old content capabilities expire immediately (R2).
    const link = rand(24);
    const linkWrite = mode === "link" && a.link_write === 1; // leaving link mode resets link_write to off (R11)
    this.#sql("UPDATE artifacts SET sharing = ?, link_token = ?, link_write = ? WHERE name = ?", mode, link, linkWrite ? 1 : 0, name);
    const ownerTools = ((JSON.parse(this.#one("SELECT manifest FROM versions WHERE artifact = ? AND version = ?", name, a.current_version).manifest) as Manifest).tools ?? [])
      .filter((t) => t.binding === "owner").map((t) => `${t.server}/${t.name}`);
    const warning = mode !== "private" && ownerTools.length > 0
      ? `This page runs queries with YOUR accounts (${ownerTools.join(", ")}). Your invited guests see their results; link visitors don't.` : null;
    this.event("sharing", name, "owner", { mode, ...(warning ? { warning } : {}), ...(a.link_write === 1 && !linkWrite ? { link_write: { from: true, to: false } } : {}) });
    // Close app sockets so revoked visitors lose updates and re-evaluate write right (R11).
    await this.env.ROOM.getByName("app:" + name).versionChanged();
    // Close comments sockets too so a guest revoked by going private cannot keep reading or writing (X1).
    await this.env.ROOM.getByName("comments:" + name).versionChanged();
    return { sharing: mode, link_token: mode === "link" ? link : null, warning, link_write: linkWrite };
  }
  listFor(viewer: { kind: string; guestId?: string }) {
    if (viewer.kind === "owner" || viewer.kind === "agent") return this.#sql("SELECT name, sharing, current_version AS version FROM artifacts ORDER BY created_at DESC");
    if (viewer.kind === "guest") return this.#sql("SELECT a.name, a.sharing, a.current_version AS version FROM artifacts a JOIN grants g ON g.artifact = a.name WHERE g.guest_id = ? AND a.sharing != 'private' ORDER BY a.created_at DESC", viewer.guestId);
    return [];
  }
  link(name: string): string | null { const a = this.#artifact(name); return a.sharing === "link" ? a.link_token : null; }
  // Intentionally omits link_token so pi cannot read or redistribute shared links (R2).
  details(name: string) {
    const a = this.#artifact(name);
    return {
      name: a.name, sharing: a.sharing, current_version: a.current_version, created_at: a.created_at, link_write: a.link_write === 1,
      versions: this.#sql("SELECT version, room_seq, restored_from, created_at, approved_at, manifest FROM versions WHERE artifact = ? ORDER BY version", name)
        .map((v) => ({ ...v, manifest: JSON.parse(v.manifest) })),
    };
  }

  // ---- publish (immutable versions) and rollback ----
  async publish(name: string, manifest: Manifest, files: Record<string, string>, by: string) {
    if (!NAME_RE.test(String(name))) throw new UserError(400, "artifact name: lowercase letters, digits, dashes (max 63)");
    const m = validateManifest(manifest, this.#servers());
    const rows = Object.entries(files ?? {}).map(([path, f]) => {
      if (!PATH_RE.test(path)) throw new UserError(400, `bad file path: ${path}`);
      const ext = path.split(".").pop()!.toLowerCase();
      if (!TYPES[ext]) throw new UserError(400, `unsupported file type: ${path}`);
      if (typeof f !== "string") throw new UserError(400, `file ${path}: text expected`);
      const body = enc.encode(f);
      return { path, type: TYPES[ext], body };
    });
    if (!rows.some((r) => r.path === "index.html")) throw new UserError(400, "a bundle needs index.html");
    const room = this.env.ROOM.getByName("app:" + name);
    const seq: number = await room.seq();
    const approved = !this.#needsApproval(name, m);
    const version = this.#insertVersion(name, m, seq, null, approved, (v) => {
      for (const r of rows) this.#sql("INSERT INTO files (artifact, version, path, content_type, body) VALUES (?, ?, ?, ?, ?)", name, v, r.path, r.type, r.body);
    });
    await room.versionChanged();
    this.event("publish", name, by, { version, room_seq: seq, files: rows.length, approved });
    return { version, room_seq: seq, approved };
  }
  #insertVersion(name: string, m: Manifest, seq: number, restoredFrom: number | null, approved: boolean, copyFiles: (v: number) => void) {
    const a = this.#one("SELECT current_version FROM artifacts WHERE name = ?", name);
    const version = (this.#one("SELECT COALESCE(MAX(version), 0) AS v FROM versions WHERE artifact = ?", name).v as number) + 1;
    const now = Date.now();
    this.#sql("INSERT INTO versions (artifact, version, manifest, room_seq, restored_from, created_at, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?)", name, version, JSON.stringify(m), seq, restoredFrom, now, approved ? now : null);
    copyFiles(version);
    if (a) this.#sql("UPDATE artifacts SET current_version = ? WHERE name = ?", version, name);
    else this.#sql("INSERT INTO artifacts (name, sharing, current_version, created_at) VALUES (?, 'private', ?, ?)", name, version, Date.now());
    return version;
  }
  // Rollback creates a new version from `to` and rewinds the app room to `to`'s room_seq (D1, D13).
  async rollback(name: string, to: number) {
    this.#artifact(name);
    const old = this.#one("SELECT * FROM versions WHERE artifact = ? AND version = ?", name, Number(to));
    if (!old) throw new UserError(404, `no version ${to}`);
    const room = this.env.ROOM.getByName("app:" + name);
    const { archived, restored } = await room.rollback(old.room_seq, `rollback to v${old.version}`);
    // Owner-initiated rollback counts as approval (T6).
    const version = this.#insertVersion(name, JSON.parse(old.manifest), old.room_seq, old.version, true, (v) =>
      this.#sql("INSERT INTO files (artifact, version, path, content_type, body) SELECT artifact, ?, path, content_type, body FROM files WHERE artifact = ? AND version = ?", v, name, old.version));
    await room.versionChanged();
    this.event("rollback", name, "owner", { to: old.version, version, room_seq: old.room_seq, archived, restored });
    return { version, restored_from: old.version, room_seq: old.room_seq, archived, restored };
  }

  // ---- approval gate (T6): viewer tools or changed owner queries require owner approval ----
  #approvedVersion(name: string): number | null {
    return this.#one("SELECT MAX(version) AS v FROM versions WHERE artifact = ? AND approved_at IS NOT NULL", name)?.v ?? null;
  }
  #needsApproval(name: string, m: Manifest) {
    if ((m.tools ?? []).some((t) => t.binding === "viewer")) return true;
    const ov = this.#approvedVersion(name);
    const before = ov === null ? { tools: [] } : JSON.parse(this.#one("SELECT manifest FROM versions WHERE artifact = ? AND version = ?", name, ov).manifest);
    return ownerQueries(before) !== ownerQueries(m);
  }
  async approve(name: string, version: number) {
    this.#artifact(name);
    const v = this.#one("SELECT version, approved_at FROM versions WHERE artifact = ? AND version = ?", name, Number(version));
    if (!v) throw new UserError(404, `no version ${version}`);
    if (v.approved_at === null) this.#sql("UPDATE versions SET approved_at = ? WHERE artifact = ? AND version = ?", Date.now(), name, v.version);
    await this.env.ROOM.getByName("app:" + name).versionChanged();
    this.event("approve", name, "owner", { version: v.version });
    return { version: v.version, approved: true };
  }
  approval(name: string) {
    const a = this.#artifact(name), guests = this.#approvedVersion(name);
    const cur = this.#one("SELECT version, approved_at, manifest FROM versions WHERE artifact = ? AND version = ?", name, a.current_version);
    return {
      guestsSee: guests,
      waiting: cur.approved_at === null ? { version: cur.version, tools: (JSON.parse(cur.manifest) as Manifest).tools ?? [] } : null,
    };
  }

  // ---- MCP servers and OAuth connections ----
  #srv: Map<string, ServerConfig> | null = null;
  #servers() { return (this.#srv ??= loadServers(this.env.MCP_SERVERS)); }
  #server(name: string) {
    const s = this.#servers().get(name);
    if (!s) throw new UserError(404, `no MCP server "${name}" in the platform's config`);
    return s;
  }
  #fetch(s: ServerConfig) { return gatewayFetch(s, (origin) => { console.log(`egress denied for MCP server ${s.name}: ${origin}`); this.event("egress-denied", null, null, { server: s.name, origin }); }); }
  #redirectUrl() { return `${this.env.APP_ORIGIN}/api/connect/callback`; }
  #locks = new Map<string, Promise<unknown>>();
  // Serialize access per (subject, server) so concurrent refresh-token rotations cannot collide (T1).
  async #withConn<T>(subject: string, server: string, fn: (st: ConnState, save: () => Promise<void>) => Promise<T>): Promise<T> {
    const key = `${subject}|${server}`, prev = this.#locks.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(async () => { // swallow prior rejection on the queue chain only
      const aad = `${subject}|${server}`, row = this.#one("SELECT data FROM connections WHERE subject = ? AND server = ?", subject, server);
      const st: ConnState = row ? await unseal(this.env, row.data, aad) : {};
      const save = async () => {
        const data = await seal(this.env, st, aad);
        this.#sql("INSERT INTO connections (subject, server, data, state_hash, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (subject, server) DO UPDATE SET data = excluded.data, state_hash = excluded.state_hash, updated_at = excluded.updated_at",
          subject, server, data, st.state ? await sha256(st.state) : null, Date.now());
      };
      return fn(st, save);
    });
    this.#locks.set(key, run);
    try { return await run; } finally { if (this.#locks.get(key) === run) this.#locks.delete(key); }
  }
  async connectStart(subject: string, serverName: string, returnTo: string) {
    const server = this.#server(serverName);
    if (server.auth !== "oauth") throw new UserError(400, `server "${server.name}" needs no connection`);
    return this.#withConn(subject, server.name, async (st, save) => {
      delete st.tokens; // force a fresh authorization instead of refreshing existing tokens
      st.state = rand(24); st.returnTo = returnTo; st.stateExp = Date.now() + 10 * 60_000;
      await save();
      let to: URL | null = null;
      const r = await authorize(provider(this.#redirectUrl(), server, st, save, (u) => (to = u)), server, this.#fetch(server)).catch(upstream(server));
      if (r !== "REDIRECT" || !to) throw new UserError(502, `server "${server.name}" did not ask for authorization`);
      const url: URL = to;
      // Validate the browser redirect target against the configured server origins too.
      if (!server.origins.includes(url.origin)) throw new UserError(502, `authorization endpoint ${url.origin} is not configured for "${server.name}"`);
      this.event("connect-start", null, subject, { server: server.name });
      return { authorize_url: url.href };
    });
  }
  async connectFinish(subject: string, state: string, code: string) {
    const row = this.#one("SELECT subject, server FROM connections WHERE state_hash = ?", await sha256(String(state)));
    if (!row) throw new UserError(400, "unknown or already used connection attempt; start again from the page");
    if (row.subject !== subject) throw new UserError(403, "this connection was started by someone else");
    const server = this.#server(row.server);
    return this.#withConn(subject, server.name, async (st, save) => {
      if (st.state !== state || !st.stateExp || st.stateExp < Date.now()) throw new UserError(400, "connection attempt expired; start again");
      const returnTo = st.returnTo ?? "/";
      delete st.state; delete st.returnTo; delete st.stateExp;
      await save();
      const r = await authorize(provider(this.#redirectUrl(), server, st, save, () => {}), server, this.#fetch(server), String(code)).catch(upstream(server));
      delete st.verifier; await save();
      if (r !== "AUTHORIZED" || !st.tokens) throw new UserError(502, `server "${server.name}" did not issue tokens`);
      this.event("connect", null, subject, { server: server.name });
      return { returnTo };
    });
  }
  // ---- consent (per viewer, artifact and version) ----
  hasConsent(subject: string, artifact: string, version: number) {
    return !!this.#one("SELECT 1 AS x FROM consents WHERE subject = ? AND artifact = ? AND version = ?", subject, artifact, version);
  }
  consent(subject: string, artifact: string, version: number) {
    this.#sql("INSERT OR IGNORE INTO consents (subject, artifact, version, created_at) VALUES (?, ?, ?, ?)", subject, artifact, version, Date.now());
    this.event("consent", artifact, subject, { version });
    return { ok: true };
  }

  // ---- tool calls (Worker already checked access, manifest, pinned args and consent) ----
  async callTool(artifact: string, tool: Tool, args: Record<string, unknown>, subject: string, viewer: string) {
    const server = this.#server(tool.server), account = `${subject} via ${server.name}`, t0 = Date.now();
    const res: any = await this.#withConn(subject, server.name, async (st, save) => {
      // A guest cannot fix a missing owner connection (connecting would link the guest's own account).
      if (server.auth === "oauth" && !st.tokens) return subject === "owner" && viewer !== "owner"
        ? { ok: false, error: "owner_not_connected", message: `${ownerName(this.env)} has not connected "${server.name}" yet` }
        : { ok: false, error: "not_connected", server: server.name };
      let lostAuth = false;
      const auth = server.auth === "oauth" ? provider(this.#redirectUrl(), server, st, save, () => (lostAuth = true)) : undefined;
      try {
        return await callMcp(server, this.#fetch(server), auth, tool.name, args);
      } catch (e: any) {
        if (e instanceof EgressDenied) return { ok: false, error: "egress_denied", message: e.message };
        if (lostAuth || e?.name === "UnauthorizedError") { delete st.tokens; await save(); return { ok: false, error: "not_connected", server: server.name }; }
        console.log(`mcp ${server.name}/${tool.name} for ${subject}: ${e?.stack ?? e}`);
        return { ok: false, error: "upstream_error", message: String(e?.message ?? e).slice(0, 300) };
      }
    });
    this.event("tool-call", artifact, viewer, { tool: tool.name, server: server.name, binding: tool.binding, account, ok: res.ok, ...(res.ok ? {} : { error: res.error }), ms: Date.now() - t0 });
    return res;
  }

  // ---- event log ----
  event(kind: string, artifact: string | null, viewer: string | null, detail: unknown) {
    this.#sql("INSERT INTO events (ts, kind, artifact, viewer, detail) VALUES (?, ?, ?, ?, ?)", Date.now(), kind, artifact, viewer, detail == null ? null : JSON.stringify(detail));
  }
  events(artifact?: string) {
    return (artifact ? this.#sql("SELECT * FROM events WHERE artifact = ? ORDER BY id", artifact) : this.#sql("SELECT * FROM events ORDER BY id DESC LIMIT 500"))
      .map((e) => ({ ...e, detail: e.detail ? JSON.parse(e.detail) : null }));
  }
}

export function validateManifest(m: any, servers: Map<string, ServerConfig>): Manifest {
  if (m == null || typeof m !== "object" || Array.isArray(m)) throw new UserError(400, "manifest must be an object");
  const out: Manifest = {};
  if (m.title != null) out.title = String(m.title).slice(0, 200);
  const tools = m.tools ?? [];
  if (!Array.isArray(tools)) throw new UserError(400, "manifest.tools must be an array");
  out.tools = tools.map((t: any) => {
    if (!t || typeof t.name !== "string" || !t.name) throw new UserError(400, "each tool needs a name");
    if (t.binding !== "owner" && t.binding !== "viewer") throw new UserError(400, `tool ${t.name}: binding must be owner | viewer`);
    if (t.access !== undefined && t.access !== "read") throw new UserError(400, `tool ${t.name}: v1 allows only access: "read"`);
    if (typeof t.server !== "string" || !servers.has(t.server)) throw new UserError(400, `tool ${t.name}: server must name an MCP server in the platform's config (${[...servers.keys()].join(", ")})`);
    if (t.args !== undefined && (t.args === null || typeof t.args !== "object" || Array.isArray(t.args))) throw new UserError(400, `tool ${t.name}: args must be an object`);
    if (t.binding === "viewer" && t.args !== undefined) throw new UserError(400, `tool ${t.name}: only owner tools have pinned args`);
    return { name: t.name, server: t.server, binding: t.binding, access: "read",
      ...(t.binding === "owner" ? { args: t.args ?? {} } : {}) };
  });
  return out;
}

const upstream = (server: ServerConfig) => (e: any): never => {
  console.log(`oauth ${server.name}: ${e?.stack ?? e}`);
  throw e instanceof UserError ? e : new UserError(502, e instanceof EgressDenied ? e.message : `MCP server "${server.name}": ${String(e?.message ?? e).slice(0, 300)}`);
};

// Fingerprint of owner queries for the approval gate; reordered arg keys trigger an extra approval rather than a missed one.
const ownerQueries = (m: Manifest) =>
  JSON.stringify((m.tools ?? []).filter((t) => t.binding === "owner").map((t) => JSON.stringify([t.server, t.name, t.args ?? {}])).sort());
