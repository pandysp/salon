// Copied from the bake-off room; the protocol is unchanged, plus:
//  - `from`: the Worker authenticates the viewer and passes the id in the internal header x-room-from; the room keeps it in the
//    socket's session and stamps every stored message with it. A client-sent `from` is overwritten.
//    No x-room-from = a link visitor: the socket gets history and broadcasts, and any frame it sends closes it (4003 "view
//    only"; R10). The Worker also sends none for the app room of a version with viewer tools
//    (DoD 6) .
//  - `$`-types are reserved for the platform: clients cannot send them (the platform sends none since T16; D10).
//  - caps: 64 KiB per message, 100 messages per 10 s per socket (close 4008), 1 MiB per live room (close 4009 "room full";
//    review F4a). Every row is costed as it appears in the history frame, so the frame a
//    connecting viewer gets stays under the room cap; a rollback that would restore more is refused.
//  - `seq()` and `rollback(seq)` for versions: after rollback(s) the live room is exactly the messages with seq <= s, wherever
//    they were: later live messages move to the `archive` table, archived ones with seq <= s come back (so a rollback can be
//    undone by rolling forward). Nothing is ever deleted; seq numbers are never reused. Every open socket gets the new history.
// One Durable Object per room. SQLite stores every client message in arrival order.
// Protocol (JSON text frames):
//   client -> server: any JSON object whose `type` does not start with "$" (the room stores and rebroadcasts it)
//   server -> client on connect and after a rollback: { type: "history", messages: [<stored message>, ...] } (oldest first)
//   server -> all clients, per msg: <the client's object> + { seq, ts, from }   (all three server-stamped)
//   server closes every socket with 4012 "version changed" when the artifact gets a new version (versionChanged())
//   (Platform calls it on the app room for a new version, rollback, approval and the link-write switch, and on both rooms for a
//   sharing change, so each reconnecting socket is decided again; the comments room since review 2 H1)
//  - comments rooms: the Worker passes the kind in x-room-kind (kept in the socket
//    session). There every message must pass checkComment() (comments.js), and pi's socket (from "agent") never sees the
//    raw log: it gets { type: "history", messages: agentItems(...) } on connect and after every append (the gate). People's sockets
//    get the log without deleted threads (peopleView; review 3 M6).
import { DurableObject } from "cloudflare:workers";
import { UserError } from "./errors.ts"; // preserve room-full through both RPC hops, Codex 01a274f1 · 2026-12-14T17:27:03Z
import { checkComment, agentItems, peopleView } from "./comments.js";

const MAX_MESSAGE_BYTES = 64 * 1024;
const RATE_WINDOW_MS = 10_000, RATE_MAX = 100; // per socket
const MAX_ROOM_BYTES = 1024 * 1024; // the live room (= every history frame) stays under this; the archive is not counted
// a stored row's size in the history frame: its body, its from, and 64 bytes for `,"seq":…,"ts":…,"from":""` and separators
const COST = "length(CAST(body AS BLOB)) + length(CAST(from_id AS BLOB)) + 64";
const utf8 = (s) => new TextEncoder().encode(s).length;
const full = (msg) => new UserError(409, msg);

export class Room extends DurableObject {
  // Codex 01a274f1 · 2026-12-14T17:34:31Z. With workerd 1.20261211.1, a hibernatable socket can leave
  // Node waiting for TCP close until the room idles. That delays reauthorization and bridge replay.
  // Normal accept() keeps a connected room awake and finishes the handshake promptly.
  #peers = new Map(); // WebSocket -> { from, kind, rate? }. No user state survives a disconnect here.
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS msgs (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, from_id TEXT NOT NULL, body TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS archive (seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, from_id TEXT NOT NULL, body TEXT NOT NULL, archived_at INTEGER NOT NULL, reason TEXT NOT NULL)");
  }
  history() {
    return this.ctx.storage.sql.exec("SELECT seq, ts, from_id, body FROM msgs ORDER BY seq").toArray()
      .map((r) => ({ ...JSON.parse(r.body), seq: r.seq, ts: r.ts, from: r.from_id }));
  }
  async fetch(req) {
    const from = req.headers.get("x-room-from"); // null = view only
    const kind = req.headers.get("x-room-kind") ?? "app";
    const [client, ws] = Object.values(new WebSocketPair());
    const history = this.#historyFor({ from, kind });
    ws.accept();
    ws.addEventListener("message", (e) => this.#message(ws, e.data));
    ws.addEventListener("close", (e) => this.#close(ws, e.code, e.reason));
    ws.addEventListener("error", () => this.#peers.delete(ws));
    ws.send(history);
    this.#peers.set(ws, { from, kind });
    return new Response(null, { status: 101, webSocket: client });
  }
  #close(ws, code, reason) {
    // Drop permissions and rate state before closing. A queued frame cannot write after revocation.
    this.#peers.delete(ws);
    if (ws.readyState === WebSocket.CLOSED) return;
    if (code === 1000 || (code >= 3000 && code <= 4999)) ws.close(code, reason);
    else ws.close(); // missing code (1005), abnormal disconnect (1006) etc. cannot be echoed
  }
  #message(ws, message) {
    const session = this.#peers.get(ws);
    if (!session || ws.readyState !== WebSocket.OPEN) return;
    if (session.from === null) { this.#close(ws, 4003, "view only"); return; }
    let msg;
    try {
      if (typeof message !== "string") throw new Error("binary frame");
      // Reject obviously oversized frames before allocating their UTF-8 bytes. Codex 01a274f1 · 2026-12-14T17:46:06Z
      if (message.length > MAX_MESSAGE_BYTES || utf8(message) > MAX_MESSAGE_BYTES) throw new Error("message too large");
      const now = Date.now(), r = session.rate;
      if (!r || now - r.start > RATE_WINDOW_MS) session.rate = { start: now, n: 1 };
      else if (++r.n > RATE_MAX) { this.#close(ws, 4008, "rate limit"); return; }
      msg = JSON.parse(message);
      if (msg === null || typeof msg !== "object" || Array.isArray(msg)) throw new Error("not a JSON object");
      if (typeof msg.type === "string" && msg.type.startsWith("$")) throw new Error("$-types are reserved for the platform");
      const { kind, from } = session;
      if (kind === "comments") msg = checkComment(from, msg, this.history());
      if (msg === null) return; // a no-op (a repeat resolve): nothing stored, the socket stays open
    } catch (e) {
      // The WebSocket close reason limit counts UTF-8 bytes, including text from a rejected frame.
      const reason = "invalid message: " + e.message;
      const { read } = new TextEncoder().encodeInto(reason, new Uint8Array(120));
      this.#close(ws, 4003, reason.slice(0, read));
      return;
    }
    try { this.#append(session, msg); }
    catch (e) { if (UserError.statusOf(e) !== 409) throw e; this.#close(ws, 4009, "room full"); }
  }
  #size(where = "", ...args) {
    return this.ctx.storage.sql.exec(`SELECT COALESCE(SUM(${COST}), 0) AS b FROM msgs ${where}`, ...args).one().b;
  }
  #append({ from, kind }, msg) {
    const ts = Date.now(), body = JSON.stringify(msg);
    if (this.#size() + utf8(body) + utf8(from) + 64 > MAX_ROOM_BYTES)
      throw full(`room full (${MAX_ROOM_BYTES} bytes); only a rollback frees space`);
    const seq = this.ctx.storage.sql.exec("INSERT INTO msgs (ts, from_id, body) VALUES (?, ?, ?) RETURNING seq", ts, from, body).one().seq;
    const stored = { ...msg, seq, ts, from };
    if (kind !== "comments") { this.#broadcast(JSON.stringify(stored)); return stored; }
    const agentFrame = this.#historyFor({ from: "agent", kind });
    for (const [peer, session] of this.#peers) {
      if (peer.readyState === WebSocket.OPEN) peer.send(session.from === "agent" ? agentFrame : JSON.stringify(stored));
    }
    return stored;
  }
  // the one place that decides what a socket's history frame holds: pi (from "agent") in a comments room gets only its gated view
  #historyFor({ from, kind }) {
    const all = this.history();
    // comments rooms: pi gets its gate, people the log without deleted threads (review 3 M6)
    return JSON.stringify({ type: "history", messages: kind !== "comments" ? all : from === "agent" ? agentItems(all) : peopleView(all) });
  }
  #broadcast(text) { for (const peer of this.#peers.keys()) if (peer.readyState === WebSocket.OPEN) peer.send(text); }

  // ---- platform RPC (called by the Worker / Platform object, never reachable by clients) ----
  seq() { return this.ctx.storage.sql.exec("SELECT COALESCE(MAX(seq), 0) AS s FROM msgs").one().s; }
  // comments rooms only: pi's MCP tools (reply_comment, resolve_comment, get_comments) go through the same rules and gate
  postComment(from, msg) { const m = checkComment(from, msg, this.history()); return m === null ? null : this.#append({ from, kind: "comments" }, m); } // null: a no-op
  agentView() { return agentItems(this.history()); }
  // the Worker decides each reconnecting socket's `from` again for the version its viewer now sees (DoD 6, T16)
  versionChanged() { for (const ws of this.#peers.keys()) this.#close(ws, 4012, "version changed"); }
  rollback(toSeq, reason) {
    const sql = this.ctx.storage.sql, now = Date.now();
    const after = this.#size("WHERE seq <= ?", toSeq) + sql.exec(`SELECT COALESCE(SUM(${COST}), 0) AS b FROM archive WHERE seq <= ?`, toSeq).one().b;
    if (after > MAX_ROOM_BYTES) throw full(`rollback would put ${after} bytes in the room (cap ${MAX_ROOM_BYTES})`);
    sql.exec("INSERT INTO archive (seq, ts, from_id, body, archived_at, reason) SELECT seq, ts, from_id, body, ?, ? FROM msgs WHERE seq > ?", now, reason, toSeq);
    const archived = sql.exec("DELETE FROM msgs WHERE seq > ? RETURNING seq", toSeq).toArray().length;
    sql.exec("INSERT INTO msgs (seq, ts, from_id, body) SELECT seq, ts, from_id, body FROM archive WHERE seq <= ?", toSeq);
    const restored = sql.exec("DELETE FROM archive WHERE seq <= ? RETURNING seq", toSeq).toArray().length;
    this.#broadcast(JSON.stringify({ type: "history", messages: this.history() }));
    return { archived, restored };
  }
  archived() {
    return this.ctx.storage.sql.exec("SELECT seq, ts, from_id, body, archived_at, reason FROM archive ORDER BY seq").toArray()
      .map((r) => ({ ...JSON.parse(r.body), seq: r.seq, ts: r.ts, from: r.from_id, archived_at: r.archived_at, reason: r.reason }));
  }
}
