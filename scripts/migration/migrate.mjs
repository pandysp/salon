// Codex · 2026-12-14T17:31Z. Run only through scripts/migrate.sh in a networkless, disposable container.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, createReadStream, lstatSync, readdirSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { networkInterfaces } from "node:os";
import { setTimeout as pause } from "node:timers/promises";

function requireThat(test, reason) {
  if (!test) throw Error(reason);
}

const reverse = process.argv[2] === "reverse";
const source = reverse ? "workerd" : "celld";
const target = reverse ? "celld" : "workerd";
const dir = runtime => "/app/." + runtime;

// A stopped app could be restarted during the copy. Compare the source with the unopened
// snapshot before declaring success. Only the logical digest is ever printed.
async function fingerprint(root) {
  const hash = createHash("sha256");
  for (const path of readdirSync(root, { recursive: true }).sort()) {
    const entry = lstatSync(root + "/" + path);
    if (entry.isDirectory()) continue;
    requireThat(entry.isFile(), "unexpected non-file in the store");
    const file = createHash("sha256");
    for await (const chunk of createReadStream(root + "/" + path)) file.update(chunk);
    hash.update(JSON.stringify(path)).update(file.digest());
  }
  return hash.digest("hex");
}

// Check coverage against the original directory listing BEFORE opening any object. Do not copy
// SQLite databases between engines. In particular celld may serve a newer copy from its object store.
function inventory(runtime, root) {
  const entries = readdirSync(root);
  if (runtime === "celld") {
    requireThat(entries.includes("dev"), "expected a celld dev volume");
    return new Set(readdirSync(root + "/dev/runtime").filter(n => n.includes(":")));
  }
  const objects = new Set();
  for (const namespace of entries.filter(n => n.startsWith("artifacts-platform-"))) {
    const kind = namespace.slice("artifacts-platform-".length);
    for (const file of readdirSync(root + "/" + namespace)) {
      if (file.endsWith(".sqlite") && file !== "metadata.sqlite") objects.add(kind + ":" + file.slice(0, -7));
    }
  }
  return objects;
}

async function start(runtime) {
  const port = runtime === "celld" ? 8081 : 8082;
  const url = "http://127.0.0.1:" + port;
  const args = runtime === "celld"
    ? ["dev", "/app", "--host", "127.0.0.1", "--port", String(port), "--no-watch"]
    : ["serve", "/app", "--socket-addr", "http=127.0.0.1:" + port, "--data-dir", dir(runtime)];
  // Keep runtime error bodies, traces and potentially sensitive bindings out of host logs.
  const child = spawn(runtime, args, { stdio: "ignore" });
  const exited = once(child, "exit");
  async function stop() {
    requireThat(child.kill("SIGTERM"), runtime + " stopped unexpectedly");
    const [code, signal] = await exited;
    requireThat(code === 0 || signal === "SIGTERM", runtime + " did not shut down cleanly");
  }
  for (let n = 0; n < 200; n++) {
    requireThat(child.exitCode === null && !child.signalCode, runtime + " failed to start");
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(3000) })).status === 204) {
        return {
          stop,
          async request(room, command) {
            const response = await fetch(url, {
              method: "POST", body: JSON.stringify({ room, ...command }), signal: AbortSignal.timeout(30000),
            });
            requireThat(response.ok, [runtime, command.op, command.table ?? (room ? "Room" : "Platform"), response.status].join(" "));
            return await response.json();
          },
        };
      }
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
    }
    await pause(50);
  }
  throw Error(runtime + " did not become ready");
}

async function walk(reader, remaining, writer) {
  const hash = createHash("sha256");
  const include = item => hash.update(JSON.stringify(item) + "\n");
  const totals = {};
  const objects = [null]; // Platform.main, then the two named rooms for each artifact
  for (const room of objects) {
    const { id, schema, sequences } = await reader.request(room, { op: "catalog" });
    const existed = remaining.delete((room === null ? "Platform:" : "Room:") + id);
    if (room === null) requireThat(existed, "Platform.main is missing or has the wrong namespace");
    include([room, schema, sequences]);
    if (writer) {
      const blank = await writer.request(room, { op: "catalog" });
      requireThat(!blank.sequences.length && blank.schema.every(t => !t.count), "target is not empty");
    }
    for (const { name: table, columns, count } of schema) {
      totals[table] = (totals[table] ?? 0) + count;
      let after = -1, seen = 0;
      while (seen < count) {
        const rows = await reader.request(room, { op: "read", table, after });
        requireThat(rows.length > 0, "missing rows in " + table);
        for (const row of rows) {
          requireThat(row.length === columns.length + 1 && row[0] > after, "invalid row in " + table);
          after = row[0];
          if (table === "artifacts") {
            const name = row[columns.indexOf("name") + 1];
            objects.push("app:" + name, "comments:" + name);
          }
          include(row);
        }
        seen += rows.length;
        if (writer) await writer.request(room, { op: "insert", table, rows });
      }
      requireThat(seen === count, "inconsistent count in " + table);
    }
    if (writer) {
      for (const [table, seq] of sequences) await writer.request(room, { op: "sequence", table, seq });
    }
  }
  requireThat(!remaining.size, remaining.size + " unaccounted source objects");
  return { sha256: hash.digest("hex"), objects: objects.length, rows: totals };
}

async function main() {
  process.umask(0o077);
  requireThat(Object.keys(networkInterfaces()).join() === "lo", "network isolation required");
  requireThat(readdirSync(dir(target)).length === 0, "non-empty destination");
  const original = inventory(source, "/source");
  requireThat(original.size > 0, "no source objects");
  console.log("Inspecting", original.size, "stored objects from", source);
  cpSync("/source", dir(source), { recursive: true, verbatimSymlinks: true });
  const snapshot = await fingerprint(dir(source));
  const reader = await start(source);
  const writer = await start(target);
  const before = await walk(reader, original, writer);
  await Promise.all([reader.stop(), writer.stop()]);
  console.log("Transferred", JSON.stringify(before));
  // Force a cold reopen, including the legacy object store when rolling back.
  const reopened = await start(target);
  const after = await walk(reopened, inventory(target, dir(target)));
  await reopened.stop();
  requireThat(after.sha256 === before.sha256, "data mismatch after restart");
  requireThat(await fingerprint("/source") === snapshot, "source changed during transfer");
  writeFileSync(dir(target) + "/.salon-migrated", JSON.stringify({ source, ...after }) + "\n", { flag: "wx" });
  console.log("Verified", target, "after restart", after.sha256);
}

main().catch(error => {
  console.error("Migration stopped:", error.message, error.cause?.code ?? "");
  process.exit(1); // The disposable container also stops any remaining children.
});
