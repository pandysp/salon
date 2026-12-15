// Start the local stack separately. The test proxy handles TLS and Tailscale identity.
import { defineConfig } from "@playwright/test";
import { tls } from "./tests/support/tls.mjs";
// Chrome uses a prerecorded clip and grants microphone access without a prompt (C10).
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
    { name: "core", testMatch: /(identity|isolation|room|versions|loop|review|tools|pins|anchors-room|threads|access|gate|dictation|dictation-off|transcribers)\.spec\.mjs/ },
    // NO_STACK=1 skips the global stack check for standalone anchor tests.
    { name: "anchors", testMatch: /anchors(-ranges)?\.spec\.mjs/ },
    { name: "ops", testMatch: /ops\.spec\.mjs/, dependencies: ["core"] }, // Run last because these tests restart the stack.
  ],
});
