// Codex · 2026-12-14T17:46:00Z. Run node tests/migration.mjs after scripts/migrate.sh prepare OLD_IMAGE NEW_IMAGE.
// Only the freshly created, networkless test containers run this independent fixture Worker.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const fixture = `
import { Platform as App, Room as Channel } from "./worker.js";
export class Platform extends App {
  inspect(stage) {
    const sql = query => this.ctx.storage.sql.exec(query);
    if (stage === "seed") {
      sql("INSERT INTO artifacts VALUES ('demo','link','sample',1,1,1)");
      sql("INSERT INTO versions VALUES ('demo',1,'{}',0,NULL,1,2)");
      sql("INSERT INTO files VALUES ('demo',1,'bytes','application/octet-stream',X'00FF80FE00')");
      sql("INSERT INTO connections VALUES ('owner','test',X'FF0081',NULL,3)");
      sql("INSERT INTO meta VALUES ('test','Café 🎵')");
      sql("INSERT INTO guests VALUES ('guest','Test',1)");
      sql("INSERT INTO credentials VALUES ('passkey','guest','sample',7,NULL,1)");
      sql("INSERT INTO grants VALUES ('demo','guest',1)");
      sql("INSERT INTO invites VALUES ('invite','demo','Test',1,2100000000000,NULL,NULL)");
      sql("INSERT INTO sessions VALUES ('example','g:guest',1,2100000000000)");
      sql("INSERT INTO consents VALUES ('g:guest','demo',1,2)");
      for (let i = 0; i < 33; i++) sql("INSERT INTO events (ts,kind) VALUES (2,'open')"); // cross the 32-row page
    }
    const row = query => Array.from(sql(query).raw())[0];
    return [
      row("SELECT link_token, link_write, restored_from, v FROM artifacts, versions, meta WHERE meta.k='test'"),
      row("SELECT typeof(body), hex(body), typeof(data), hex(data), state_hash FROM files, connections"),
      row("SELECT guests.name, grants.artifact FROM guests JOIN grants ON guests.id=grants.guest_id"),
      row("SELECT counter, sessions.expires_at, invites.used_at, consents.version FROM credentials, sessions, invites, consents"),
      row("SELECT count(*), max(id) FROM events")
    ];
  }
}
export class Room extends Channel {
  inspect(stage, kind) {
    const sql = query => this.ctx.storage.sql.exec(query);
    if (stage === "seed") {
      sql("INSERT INTO msgs VALUES (41,1,'owner','{}')");
      if (kind === "app") this.rollback(0, "test");
    }
    if (stage === "write" && kind === "app") sql("INSERT INTO msgs(ts,from_id,body) VALUES (2,'owner','{}')");
    return [Array.from(sql("SELECT seq,reason FROM archive").raw()), Array.from(sql("SELECT seq,body FROM msgs").raw())];
  }
}
export default { async fetch(req, env) {
  if (req.method === "GET") return new Response(null, {status:204});
  const stage = await req.text();
  const room = kind => env.ROOM.getByName(kind + ":demo").inspect(stage, kind);
  return Response.json([await env.PLATFORM.getByName("main").inspect(stage), await room("app"), await room("comments")]);
} };
`;

async function exercise(runtime, stage) {
  assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
  assert.equal(process.cwd(), "/app");
  if (stage !== "seed") {
    const marker = JSON.parse(readFileSync("/app/." + runtime + "/.salon-migrated", "utf8"));
    assert.equal(marker.objects, 3);
    assert.equal(marker.source, runtime === "workerd" ? "celld" : "workerd");
  }
  writeFileSync("transfer.js", fixture); // disposable container layer, never the prepared image
  const url = "http://127.0.0.1:8080";
  const child = spawn(runtime, runtime === "celld"
    ? ["dev", "/app", "--host", "127.0.0.1", "--port", "8080", "--no-watch"]
    : ["serve", "/app", "--socket-addr", "http=127.0.0.1:8080", "--data-dir", "/app/.workerd"], { stdio: "inherit" });
  const exited = once(child, "exit");
  try {
    for (let i = 0; ; i++) {
      try { assert.equal((await fetch(url, { signal: AbortSignal.timeout(3000) })).status, 204); break; }
      catch (e) { if (i >= 200 || child.exitCode !== null || e.cause?.code !== "ECONNREFUSED") throw e; }
      await pause(50);
    }
    const r = await fetch(url, { method: "POST", body: stage, signal: AbortSignal.timeout(10000) });
    assert.equal(r.status, 200);
    const [platform, app, comments] = await r.json();
    assert.deepEqual(platform, [
      ["sample", 1, null, "Café 🎵"], ["blob", "00FF80FE00", "blob", "FF0081", null],
      ["Test", "demo"], [7, 2100000000000, null, 1], [33, 33],
    ]);
    assert.deepEqual(comments, [[], [[41, "{}"]]]);
    // Nothing live remained after rollback. SQLite must allocate 42 itself and preserve it on the cold reverse read.
    assert.deepEqual(app, [[[41, "test"]], stage === "seed" ? [] : [[42, "{}"]]]);
  } finally {
    child.kill("SIGTERM");
    const [code, signal] = await exited;
    assert(code === 0 || signal === "SIGTERM");
  }
}

if (process.argv[1] === "-") {
  await exercise(...process.argv.slice(2));
} else {
  const image = process.env.SALON_MIGRATOR || "artifacts-platform:migrator";
  const prefix = "salon-migration-test-" + randomUUID();
  const [old, next, back] = ["old", "new", "restored"].map(s => prefix + "-" + s);
  const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
  const volumes = () => docker("volume", "ls", "-q", "--filter", "name=^" + prefix).split("\n").filter(Boolean);
  const run = (runtime, stage, volume) => execFileSync("docker", [
    "run", "--rm", "--network", "none", "--init", "-i", "-v", volume + ":/app/." + runtime,
    "--entrypoint", "node", image, "--input-type=module", "-", runtime, stage,
  ], { input: readFileSync(new URL(import.meta.url)), stdio: ["pipe", "ignore", "inherit"] });
  function migrate(direction, source, target, refusal) {
    const r = spawnSync(fileURLToPath(new URL("../scripts/migrate.sh", import.meta.url)), [direction, source, target], { encoding: "utf8" });
    if (r.error) throw r.error;
    assert.equal(r.status, refusal ? 1 : 0, r.stderr);
    if (refusal) assert.match(r.stderr, refusal);
    else console.log(r.stdout.trim());
  }
  docker("image", "inspect", "--format", "{{.Id}}", image); // require the prepared local image before any docker run
  assert.deepEqual(volumes(), []);
  try {
    docker("volume", "create", old);
    run("celld", "seed", old);
    const holder = docker("run", "-d", "--rm", "--network", "none", "-v", old + ":/held:ro", "--entrypoint", "sleep", image, "60");
    try { migrate("forward", old, next, /source volume is in use/); }
    finally { docker("stop", holder); }
    migrate("forward", old, next);
    run("workerd", "write", next);
    migrate("forward", old, next, /destination already exists/);
    migrate("reverse", next, back);
    run("celld", "verify", back);
    assert.deepEqual(volumes().sort(), [old, next, back].sort());
  } finally {
    for (const volume of volumes()) if ([old, next, back].includes(volume)) docker("volume", "rm", volume);
  }
  assert.deepEqual(volumes(), []);
  console.log("Verified both refusals, archived sequence, binary data and a new workerd write through reverse migration.");
}
