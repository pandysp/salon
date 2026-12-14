// Codex · 2026-12-14T17:30Z. Offline entry point only. Never bundle into, or bind a port for, the public service.
import { Platform as App, Room as Channel } from "./worker.js";

const tables = {
  Platform: ["artifacts", "connections", "consents", "credentials", "events", "files", "grants", "guests", "invites", "meta", "sessions", "versions"],
  Room: ["archive", "msgs"],
};

function encode(value) {
  if (value instanceof ArrayBuffer) return [new Uint8Array(value).toBase64()];
  if (value === null || typeof value === "string" || Number.isSafeInteger(value)) return value;
  throw Error("unsupported value");
}

const decode = value => Array.isArray(value) ? Uint8Array.fromBase64(value[0]).buffer : value;

// Reuse the application's constructors and bindings, including the deployed class and Worker names.
// A fresh store owns its schema. Only application rows cross between the two runtime formats.
function offline(Base, kind) {
  return class extends Base {
    transfer({ op, table, after, rows, seq }) {
      const storage = this.ctx.storage;
      const sql = (query, ...values) => storage.sql.exec(query, ...values);
      if (op === "catalog") {
        const names = sql("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").toArray()
          .map(({name}) => name).filter(n => !/^(?:_cf_|_litestream_|sqlite_)/.test(n) && n !== "challenges");
        if (names.join() !== tables[kind].join()) throw Error("unexpected application tables");
        return {
          id: this.ctx.id.toString(),
          schema: names.map(name => ({
            name, columns: sql("SELECT * FROM " + name + " LIMIT 0").columnNames,
            count: sql("SELECT COUNT(*) AS n FROM " + name).one().n,
          })),
          sequences: sql("SELECT name, seq FROM sqlite_sequence ORDER BY name").toArray().map(r => [r.name, encode(r.seq)]),
        };
      }
      if (!tables[kind].includes(table)) throw Error("unknown table");
      if (op === "read") {
        const limit = table === "files" || table === "connections" ? 1 : 32;
        const cursor = sql("SELECT rowid, * FROM " + table + " WHERE rowid > ? ORDER BY rowid LIMIT ?", after, limit);
        return Array.from(cursor.raw(), row => row.map(encode));
      }
      if (op === "insert") {
        const columns = sql("SELECT * FROM " + table + " LIMIT 0").columnNames;
        const statement = "INSERT INTO " + table + " (rowid," + columns.join(",") + ") VALUES (?" + ",?".repeat(columns.length) + ")";
        storage.transactionSync(() => {
          for (const row of rows) sql(statement, ...row.map(decode));
        });
        return true;
      }
      if (op === "sequence") {
        // A rollback can archive the newest messages. Never reuse their numbers, even when the room is empty.
        const existing = sql("SELECT seq FROM sqlite_sequence WHERE name=?", table).toArray()[0]?.seq;
        if (existing === seq) return true;
        if (!Number.isSafeInteger(seq) || seq <= (existing ?? 0)) throw Error("invalid sequence");
        storage.transactionSync(() => {
          if (table === "msgs") sql("INSERT INTO msgs VALUES (?,0,'','')", seq);
          else if (table === "events") sql("INSERT INTO events (id,ts,kind) VALUES (?,0,'')", seq);
          else throw Error("unknown sequence");
          sql("DELETE FROM " + table + " WHERE rowid=?", seq);
        });
        return true;
      }
      throw Error("unknown operation");
    }
  };
}
export class Platform extends offline(App, "Platform") {}
export class Room extends offline(Channel, "Room") {}

export default {
  async fetch(req, env) {
    if (req.method === "GET") return new Response(null, { status: 204 });
    const { room, ...command } = await req.json();
    const object = room == null ? env.PLATFORM.getByName("main") : env.ROOM.getByName(room);
    return Response.json(await object.transfer(command));
  },
};
