// moved here from dictation.spec.mjs the same day, so that only this
// test runs without Chrome's Local Network Access checks: Chrome treats a page answered through page.route as public and blocks its sockets
// to the local stack (ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS). Every other test keeps the real checks (the lead, 2026-12-11).
import { test, expect } from "@playwright/test";
import { rawSend } from "./support/comments-room.mjs";
import { tls } from "./support/tls.mjs";
import { APP, uniq, publish, ownerContext, frame, openComments } from "./support/env.mjs";

// this file's own browser: the config's certificate argument plus the one flag (launchOptions replace the config's, so both are named)
test.use({ launchOptions: { args: [`--ignore-certificate-errors-spki-list=${tls().spki}`, "--disable-features=LocalNetworkAccessChecks"] } });
const thread = (page, id) => page.locator(`[data-testid="thread"][data-id="${id}"]`);

// TRANSCRIBER=none (DECISIONS C10): the shell shows no microphone when the page's boot data says dictation is off. The boot data is answered
// "off" through page.route (a mock at the page boundary; the lead's brief: no restart, no knob); the Worker side ("none" = 404, the boot
// flag) is tested in Node (tests/transcribers.spec.mjs), and a stack with TRANSCRIBER=none by hand.
test("dictation off (TRANSCRIBER=none in the boot data): no microphone in the pin or the reply fields", async ({ browser }) => {
  const name = uniq("dictation-off");
  await publish(name, "tests/fixtures/hello", "dictation off v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  let rewritten = false;
  await owner.route(`${APP}/v/${name}`, async (route) => {
    const r = await route.fetch(), html = await r.text();
    rewritten = html.includes('"dictation":true');
    await route.fulfill({ response: r, body: html.replace('"dictation":true', '"dictation":false') });
  });
  await owner.goto(`${APP}/v/${name}`);
  expect(rewritten).toBe(true);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  expect((await rawSend(owner, name, { type: "comment", id: "t", text: "a note" })).stored).toBeTruthy();
  await owner.getByTestId("comment-mode").click();
  await frame(owner).getByTestId("label").click();
  await expect(owner.getByTestId("comment-pin-input")).toBeVisible();
  await openComments(owner);
  await thread(owner, "t").getByTestId("thread-replies-toggle").click();
  await expect(thread(owner, "t").getByTestId("thread-reply-input")).toBeVisible();
  await expect(owner.getByTestId("mic")).toHaveCount(0);
  await oc.close();
});
