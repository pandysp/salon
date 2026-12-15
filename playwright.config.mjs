// npm test = build + this suite against the running local stack
// (scripts/up.sh, or native workerd on 127.0.0.1:8341). The test proxy on :8340 stands in for tailscale (tests/support).
// Updated for workerd by Codex 01a274f1 · 2026-12-14T17:31:25Z.
import { defineConfig } from "@playwright/test";
import { tls } from "./tests/support/tls.mjs";
// every test browser has a fake microphone that plays a short spoken clip, granted without a prompt
// (dictation, DECISIONS C10)
const FAKE_MIC = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  `--use-file-for-fake-audio-capture=${new URL("./tests/fixtures/dictation/speech.wav", import.meta.url).pathname}`];
export default defineConfig({
  testDir: "tests",
  timeout: 90_000,
  workers: 1,
  reporter: "list",
  globalSetup: "./tests/support/global-setup.mjs",
  use: { browserName: "chromium", channel: "chrome", viewport: { width: 1280, height: 800 }, ignoreHTTPSErrors: true,
    launchOptions: { args: [`--ignore-certificate-errors-spki-list=${tls().spki}`, ...FAKE_MIC] } },
  projects: [
    { name: "core", testMatch: /(identity|isolation|room|versions|loop|review|tools|pins|anchors-room|threads|access|gate|dictation|dictation-off|transcribers)\.spec\.mjs/ }, // dictation, dictation-off, transcribers:; access, gate:; threads:; tools: chunk 3
    // comment anchors (src/sdk/anchor.js) on plain pages against the capture vectors; uses no stack itself (ec-impl)
    { name: "anchors", testMatch: /anchors(-ranges)?\.spec\.mjs/ }, // + text ranges and regions (chunk 3)
    { name: "ops", testMatch: /ops\.spec\.mjs/, dependencies: ["core"] }, // restarts the stack: runs last
  ],
});
