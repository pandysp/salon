// DoD 1, local half: scripts/up.sh, down.sh, status.sh are idempotent and
// data survives down.sh && up.sh (local container stack). Runs last (project "ops"): it restarts the stack.
// 2026-12-14T17:37Z Codex 01a27488. Check migration guards and already-issued sessions and links.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, expect } from "@playwright/test";
import { APP, ROOT, STACK_NAME, storePath, uniq, publish, ownerApi, ownerContext, frame, note } from "./support/env.mjs";

const container = () => execFileSync("docker", ["inspect", "-f", "{{.Id}} {{.Created}} {{.State.StartedAt}} {{.State.Status}}", process.env.CORE_STACK_NAME ?? "artifacts-local-app"], { encoding: "utf8" }).trim();
const run = (script) => {
  const t0 = Date.now();
  try { return { code: 0, out: execFileSync(`${ROOT}/scripts/${script}`, ["local"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), ms: Date.now() - t0 }; }
  catch (e) { return { code: e.status, out: String(e.stdout) + String(e.stderr), ms: Date.now() - t0 }; }
};
test.setTimeout(300_000);

// Codex · 2026-12-14T18:00Z. Extra routes may exist, but each configured origin must still route to Salon.
test("Funnel checks both root proxies and preserves separate content handlers", async ({}, info) => {
  const env = info.outputPath("origins.env");
  fs.writeFileSync(env, "APP_ORIGIN=https://app.example\nCONTENT_ORIGIN=https://content.example\n");
  for (const [name, target, proxy] of [["app", "8080", "http://127.0.0.1:8080"],
                                      ["content", "http://artifacts-app:8080", "http://artifacts-app:8080"]]) {
    const host = name + ".example:443";
    const handlers = { "/": { Proxy: proxy }, "/extra/": { Proxy: "http://extra:8081" } };
    const config = { TCP: { 443: { HTTPS: true } }, AllowFunnel: { [host]: true }, Web: { [host]: { Handlers: handlers } } };
    const verify = () => spawnSync(process.execPath, ["scripts/check-funnel.mjs", env, target], {
      cwd: ROOT, input: JSON.stringify(config),
    }).status;
    expect(verify()).toBe(0);
    config.AllowFunnel[host] = false;
    expect(verify()).toBe(1);
    config.AllowFunnel[host] = true;
    handlers["/"].Proxy = "http://wrong:8080";
    expect(verify()).toBe(1);
    delete handlers["/"];
    expect(verify()).toBe(1);
  }
});

// Codex · 2026-12-14T18:00Z. Only the active service may opt into the host gateway.
test("local transcription can be the sole production gateway client", async ({}, info) => {
  const env = info.outputPath("origins.env"), mcp = info.outputPath("mcp.json"), out = info.outputPath("runtime.template");
  fs.writeFileSync(mcp, "{}");
  const gateway = service => {
    fs.writeFileSync(env, "TRANSCRIBER=" + service + "\nTRANSCRIBE_BASE_URL=http://host.docker.internal:9000/v1\n");
    return execFileSync(process.execPath, ["scripts/workerd-config.mjs", "prod", env, mcp, out], { cwd: ROOT, encoding: "utf8" }).trim();
  };
  expect(gateway("none")).toBe("");
  expect(gateway("openai-compatible")).toBe("host.docker.internal");
  expect(fs.readFileSync(out, "utf8")).toContain("HOST_GATEWAY_CIDR");
});

test("workerd refuses an unverified, empty or malformed replacement store", async ({}, info) => {
  const dir = info.outputPath("store"), ns = path.join(dir, "artifacts-platform-Platform");
  fs.mkdirSync(dir, { recursive: true });
  const check = (policy) => spawnSync("sh", [path.join(ROOT, "scripts/check-store.sh"), dir, policy], { encoding: "utf8" });
  expect(check("fresh").status).toBe(0);
  expect(check("resume").status).toBe(1);
  expect(check("migrated").stderr).toContain("legacy celld data");
  fs.mkdirSync(ns);
  fs.writeFileSync(path.join(ns, "metadata.sqlite"), "metadata only");
  expect(check("resume").stderr).toContain("unverified workerd volume");
  fs.writeFileSync(path.join(dir, ".salon-migrated"), "");
  expect(check("migrated").status).toBe(1);
  fs.writeFileSync(path.join(ns, "abc.sqlite"), "SQLite format 3\0");
  expect(check("migrated").status).toBe(1);
  expect(check("fresh").status).toBe(1); // even an explicit fresh launch respects an existing migration marker
  // Codex · 2026-12-14T17:58Z. A different valid-looking ID would open an empty Platform.main.
  fs.unlinkSync(path.join(ns, "abc.sqlite"));
  const file = Buffer.alloc(4096);
  file.write("SQLite format 3\0");
  fs.writeFileSync(path.join(ns, "a".repeat(64) + ".sqlite"), file);
  fs.writeFileSync(path.join(dir, ".salon-migrated"), JSON.stringify({ platform: "b".repeat(64) }));
  expect(check("migrated").status).toBe(1);
  execFileSync("docker", ["exec", STACK_NAME, "sh", "/check-store.sh", storePath(true), "resume"]);
});

// Codex · 2026-12-14T18:08Z. A new key would make existing OAuth connections unreadable.
test("a missing token key cannot replace a running local installation", async ({}, info) => {
  const absent = info.outputPath("missing-key");
  const original = container();
  const attempt = spawnSync("bash", ["scripts/up.sh", "local"], {
    cwd: ROOT, env: { ...process.env, CORE_TOKEN_KEY_FILE: absent }, encoding: "utf8",
  });
  expect(attempt.status).toBe(1);
  expect(attempt.stderr).toContain("missing token key");
  expect(fs.existsSync(absent)).toBe(false);
  expect(container()).toBe(original);
});

test("DoD 1 (local): up/down/status idempotent, data survives down && up", async ({ browser }) => {
  const log = {};
  const name = uniq("ops");
  await publish(name, "artifacts/shared-list", "ops v1");
  const link = (await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "link" })).body.url;
  const oc = await ownerContext(browser), p = await oc.newPage();
  await p.goto(`${APP}/v/${name}`);
  await frame(p).getByTestId("new-item-input").fill("survives restarts");
  await frame(p).getByTestId("new-item-input").press("Enter");
  await expect(frame(p).getByTestId("item-title")).toHaveText(["survives restarts"]);
  const oldContentUrl = await p.getByTestId("artifact-frame").getAttribute("src");
  await p.close(); // keep the browser's cookie, close the room socket before draining the server

  log.up1 = run("up.sh"); log.c1 = container();
  log.up2 = run("up.sh"); log.c2 = container();             // up twice: both succeed, each re-creates the container
  log.status = run("status.sh");
  log.down1 = run("down.sh"); log.down2 = run("down.sh");   // down twice: both succeed
  log.statusDown = run("status.sh");
  log.unreachableWhileDown = await fetch(APP + "/api/me").then((r) => r.status, (e) => "error: " + e.message);
  log.up3 = run("up.sh"); log.c3 = container();
  for (const k of ["up1", "up2", "status", "down1", "down2", "statusDown", "up3"]) expect(log[k].code, `${k}: ${log[k].out}`).toBe(0);
  expect(log.status.out).toContain("running");
  expect(log.status.out).toContain('platform /api/me -> {"kind":"public"');
  expect(log.statusDown.out).toContain("exited");
  const ids = [log.c1, log.c2, log.c3].map((c) => c.split(" ")[0]);
  expect(new Set(ids).size).toBe(3);                         // a new container each time (volumes keep the data)
  for (const c of [log.c1, log.c2, log.c3]) expect(c.endsWith(" running")).toBe(true);
  expect(log.unreachableWhileDown).not.toBe(200);

  const p2 = await oc.newPage();
  await p2.goto(`${APP}/v/${name}`);
  expect(await p2.evaluate(() => fetch("/api/me").then(r => r.json()).then(me => me.kind))).toBe("owner");
  expect((await fetch(oldContentUrl, { headers: { "sec-fetch-dest": "iframe" } })).status).toBe(200);
  await expect(frame(p2).getByTestId("app-version")).toHaveText("ops v1");
  await expect(frame(p2).getByTestId("item-title")).toHaveText(["survives restarts"]);
  log.artifactAfter = (await ownerApi(`/api/artifacts/${name}`)).body.current_version;
  expect(log.artifactAfter).toBe(1);
  await oc.close();
  const visitor = await browser.newPage();
  await visitor.goto(link);
  await expect(frame(visitor).getByTestId("item-title")).toHaveText(["survives restarts"]);
  await visitor.close();
  note("dod1-ops-local.json", log);
});
