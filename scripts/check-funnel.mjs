// Codex · 2026-12-14T17:58Z. Verify the configured host and root route without reapplying Funnel or disturbing other paths.
import { readFileSync } from "node:fs";

const [file, target] = process.argv.slice(2);
const app = target === "8080";
const key = app ? "APP_ORIGIN" : "CONTENT_ORIGIN";
const origin = readFileSync(file, "utf8").split(/\r?\n/).find(line => line.startsWith(key + "="))?.slice(key.length + 1);
const url = new URL(origin);
const host = url.hostname + ":443";
const config = JSON.parse(readFileSync(0, "utf8"));
const expected = app ? "http://127.0.0.1:8080" : target;
if (url.protocol !== "https:" || url.port || !config?.TCP?.["443"]?.HTTPS ||
    !config.AllowFunnel?.[host] || config.Web?.[host]?.Handlers?.["/"]?.Proxy !== expected) {
  throw Error("Funnel root does not match " + key + ". Check the node's existing Serve configuration.");
}
