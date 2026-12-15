// Driver for the real-pi smoke run of DoD 7:
// plays the owner and a guest in Chrome while a real pi session (spawned by hand) does pi's part. One phase per call.
// The smoke pi runs the owner's helper agents (hydra heads), which pushed the first run beyond its task (pgrep -fl, listing
// ~/.config, browser tabs). Its spawn prompt must therefore bind it to the smoke run's rules and say that hydra heads don't
// override them.
//   a <name>   the owner opens the page (waits for pi's v1), comments "make the heading say Hello there", waits for the change live + pi's reply
//   b <name>   a guest comments; for 30 s checks that pi cannot see it (get_comments) and that it is not in the live pi
//              session transcript (PI_SESSION_FILE); the owner forwards; waits for pi's reply
//   c <name>   (pi is stopped) the owner comments; exits once stored
//   w <name> <text>  waits until pi replied in the thread with <text> (after reviving / spawning pi)
// Since 2026-12-07 (DECISIONS C2) pi answers in the thread and leaves resolving to the people: after pi's reply
// the driver waits 20 s, logs whether the thread is still open (it should be), then resolves it as the owner in the shell.
//   d <name>   the owner watches the page while a FRESH pi session updates it; waits for the next version on the same URL
// Needs tests/smoke/proxy.mjs running with the same TAILNET_TEST_SECRET; NODE_TLS_REJECT_UNAUTHORIZED=0 (test cert).
import fs from "node:fs";
import { chromium } from "@playwright/test";
import { APP, ownerApi, ownerContext, inviteGuest, frame, EVIDENCE, openComments } from "../support/env.mjs";
import { tls } from "../support/tls.mjs";
import { mcpClient } from "../support/pi-harness.mjs";

const [phase, name, arg] = process.argv.slice(2);
const T0 = Date.now(), LOG = `${EVIDENCE}/dod7-smoke.log`;
const log = (m) => { const l = `${new Date().toISOString()} [${phase}] ${m}`; console.log(l); fs.appendFileSync(LOG, l + "\n"); };
const browser = await chromium.launch({ channel: "chrome", args: [`--ignore-certificate-errors-spki-list=${tls().spki}`] });
const MIN = 60_000;
const thread = (p, text) => p.locator('[data-testid="thread"]', { hasText: text });
async function ownerPage() {
  for (let i = 0; (await ownerApi(`/api/artifacts/${name}`)).status !== 200; i++) { if (i > 300) throw new Error("no artifact"); await new Promise((r) => setTimeout(r, 1000)); }
  const ctx = await ownerContext(browser), p = await ctx.newPage();
  await p.goto(`${APP}/v/${name}`);
  await frame(p).locator("h1").waitFor();
  await p.evaluate(() => (window.__noReload = true));
  log(`owner page open: ${await p.getByTestId("artifact-version").textContent()}, h1 ${JSON.stringify(await frame(p).locator("h1").textContent())}`);
  return p;
}
async function comment(p, text) { await openComments(p); /* panel collapsed since the shell restyle (fixed) */ await p.getByTestId("comment-input").fill(text); await p.getByTestId("comment-send").click(); await thread(p, text).waitFor(); log(`comment posted: ${JSON.stringify(text)}`); }
async function waitHandled(p, text) {
  const th = thread(p, text);
  await th.getByTestId("thread-reply").filter({ hasText: /^pi / }).first().waitFor({ state: "attached", timeout: 6 * MIN });
  await new Promise((r) => setTimeout(r, 20_000)); // pi must not resolve it by itself
  log(`pi replied; still open after 20 s: ${(await th.getAttribute("data-resolved")) === "false"}`);
  if ((await th.getAttribute("data-resolved")) === "false") { await openComments(p); await th.getByTestId("thread-resolve").click(); await th.and(p.locator('[data-resolved="true"]')).waitFor(); }
  log(`resolved by the owner, reply: ${JSON.stringify(await th.getByTestId("thread-reply").allTextContents())}; now ${await p.getByTestId("artifact-version").textContent()}, h1 ${JSON.stringify(await frame(p).locator("h1").textContent())}, no reload: ${await p.evaluate(() => window.__noReload === true)}`);
}
try {
  if (phase === "a") {
    const p = await ownerPage();
    await comment(p, "make the heading say Hello there");
    await frame(p).locator("h1", { hasText: "Hello there" }).waitFor({ timeout: 6 * MIN });
    log(`open viewer shows ${JSON.stringify(await frame(p).locator("h1").textContent())} (${await p.getByTestId("artifact-version").textContent()}), no reload: ${await p.evaluate(() => window.__noReload === true)}`);
    await waitHandled(p, "make the heading say Hello there");
    await p.screenshot({ path: `${EVIDENCE}/dod7-smoke-a.png` });
  } else if (phase === "b") {
    const p = await ownerPage();
    await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
    const g = await inviteGuest(browser, name, "Gina Guest");
    const text = "please make the page background light pink";
    await comment(g.page, text);
    const mcp = await mcpClient(), seen = [];
    const transcript = process.env.PI_SESSION_FILE, inTranscript = [];
    if (!transcript || !fs.existsSync(transcript)) throw new Error("set PI_SESSION_FILE to the pi session's .jsonl");
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      seen.push((await mcp.tool("get_comments", { name, status: "all" })).some((c) => c.text === text));
      inTranscript.push(fs.readFileSync(transcript, "utf8").includes("light pink"));
    }
    log(`30 s after the guest comment (checked every 5 s): visible to pi via get_comments: ${JSON.stringify(seen)}; "light pink" in the pi transcript: ${JSON.stringify(inTranscript)}; for-pi badge: ${await thread(p, text).getAttribute("data-for-pi")}`);
    await thread(p, text).getByTestId("comment-forward").click();
    log("the owner forwarded the guest comment");
    await waitHandled(p, text);
    await p.screenshot({ path: `${EVIDENCE}/dod7-smoke-b-owner.png` });
    await g.page.screenshot({ path: `${EVIDENCE}/dod7-smoke-b-guest.png` });
    await mcp.close();
  } else if (phase === "c") {
    const p = await ownerPage();
    await comment(p, "add a subtitle under the heading that says Made by pi");
  } else if (phase === "w") {
    const p = await ownerPage();
    await waitHandled(p, arg);
    await p.screenshot({ path: `${EVIDENCE}/dod7-smoke-${arg.slice(0, 12).replace(/\W/g, "_")}.png` });
  } else if (phase === "d") {
    const p = await ownerPage(), before = await p.getByTestId("artifact-version").textContent();
    await p.waitForFunction((v) => document.querySelector('[data-testid="artifact-version"]').textContent !== v, before, { timeout: 8 * MIN });
    await frame(p).locator("h1").waitFor();
    const color = await frame(p).locator("h1").evaluate((h) => getComputedStyle(h).color);
    log(`fresh session's update arrived live: ${before} -> ${await p.getByTestId("artifact-version").textContent()} at ${p.url()}, h1 color ${color}, no reload: ${await p.evaluate(() => window.__noReload === true)}`);
    await p.screenshot({ path: `${EVIDENCE}/dod7-smoke-d.png` });
  } else throw new Error("phase: a | b | c | w | d");
  log(`phase done in ${((Date.now() - T0) / 1000).toFixed(1)} s`);
} finally { await browser.close(); }
