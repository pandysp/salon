// Manual end-to-end driver for the authoring loop with a live pi session (one phase per call).
// Plays the owner and a guest in Chrome while pi uses the bridge extension and MCP tools.
//   a <name>         owner comments on v1; waits for live update and pi's reply
//   b <name>         guest comments; verifies pi does not see it for 30 s (get_comments + PI_SESSION_FILE), then owner forwards
//   c <name>         owner comments while pi is stopped
//   w <name> <text>  waits for pi's reply after restart/resume (checks thread stays open 20 s per DECISIONS C2, then owner resolves)
//   d <name>         watches for a live update from a fresh pi session on the same URL
// Requires tests/smoke/proxy.mjs with the same TAILNET_TEST_SECRET and NODE_TLS_REJECT_UNAUTHORIZED=0.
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
async function comment(p, text) { await openComments(p); await p.getByTestId("comment-input").fill(text); await p.getByTestId("comment-send").click(); await thread(p, text).waitFor(); log(`comment posted: ${JSON.stringify(text)}`); }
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
