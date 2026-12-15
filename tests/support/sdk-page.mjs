// moved here from tests/anchors.spec.mjs so the range and region tests
// (tests/anchors-ranges.spec.mjs) share it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// The SDK (src/sdk/artifact-sdk.js with anchor.js, loaded as modules; the shipped bundle is covered by pins.spec) on a top-level
// page that plays the shell: it hands the SDK a port, records every message the SDK sends (window.fromSdk) and can send to it
// (window.toSdk).
export async function openSdk(page, html) {
  await page.route("http://anchors.test/**", (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p.startsWith("/sdk/")) { const f = path.join(ROOT, "src/sdk", p.slice(5)); return route.fulfill(fs.existsSync(f) ? { body: fs.readFileSync(f), contentType: "text/javascript" } : { status: 404, body: "" }); }
    return route.fulfill({ body: html, contentType: "text/html" });
  });
  await page.goto("http://anchors.test/page.html");
  await page.addScriptTag({ type: "module", url: "/sdk/artifact-sdk.js" });
  await page.addScriptTag({ type: "module", content: `import * as api from "/sdk/anchor.js"; window.__anchors = api;` }); // the SDK's own module instance
  await page.waitForFunction(() => window.artifact && window.__anchors);
  await page.evaluate(() => {
    const ch = new MessageChannel();
    window.fromSdk = [];
    ch.port1.onmessage = ({ data }) => window.fromSdk.push(data);
    window.toSdk = (m) => ch.port1.postMessage(m);
    window.postMessage({ sdk: "init", viewer: { id: "owner", kind: "owner", name: "Ada" } }, "*", [ch.port2]);
    return window.artifact.ready;
  });
}
export const sent = (page, kind) => page.evaluate((k) => window.fromSdk.filter((m) => m.kind === k), kind);
