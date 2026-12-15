// The pi bridge and direct publishers use the same { manifest, files } payload.
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { solidPlugin } from "./solid-esbuild.mjs";

// Pages can live outside the repo, so resolve Solid dependencies here.
const REPO_MODULES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../node_modules");

// Static pages supply their own SDK script tag. Only the Solid build generates one.
export async function bundleArtifact(dir, { label = "v?" } = {}) {
  const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
  const manifest = JSON.parse(read("manifest.json"));
  if (fs.existsSync(path.join(dir, "index.html")))
    return { manifest, files: Object.fromEntries(fs.readdirSync(dir).filter((f) => f !== "manifest.json").map((f) => [f, read(f)])) };
  const js = await build({
    entryPoints: [path.join(dir, "main.jsx")], bundle: true, format: "esm", platform: "browser", minify: true, write: false,
    conditions: ["browser", "import"], logLevel: "error", plugins: [solidPlugin()], nodePaths: [REPO_MODULES], define: { __LABEL__: JSON.stringify(label) },
  });
  const files = {
    "index.html": `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>${escapeHtml(manifest.title ?? "artifact")}</title>` +
      (fs.existsSync(path.join(dir, "style.css")) ? `<link rel="stylesheet" href="style.css">` : "") +
      `<script src="/_sdk/artifact-sdk.js"></script><script type="module" src="app.js"></script></head><body><div id="root"></div></body></html>`,
    "app.js": js.outputFiles[0].text,
  };
  if (fs.existsSync(path.join(dir, "style.css"))) files["style.css"] = read("style.css");
  return { manifest, files };
}
const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
