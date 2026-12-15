// Driver for the real-pi smoke run of element comments (spec test plan
// item 4): plays the owner in Chrome (real shell + SDK) while a real pi session (spawned by hand, with the bridge and the artifacts MCP
// tools) does pi's part. One phase per call; each waits for pi and records what happened.
//   vote <name>    the owner clicks the SECOND of two identical "Vote" buttons in comment mode and comments "make this button red"; waits
//                  for pi's new version and its reply; checks that only the second button turned red and that the thread stays open
//   edit <name>    the owner comments "make the heading red", then edits it to "make the heading blue": pi gets the thread-changed notice
//   delete <name>  two plan-first threads; A gets OK (the control), B gets OK and is deleted at once: Bye A appears, Bye B must not
//   range <name>   the owner selects one sentence of the long paragraph, presses the comment button and comments "shorten this sentence";
//                  waits for pi's new version and reply; checks that this sentence changed and the others did not, thread stays open
// Needs tests/smoke/proxy.mjs running with the same TAILNET_TEST_SECRET and the stack's CORE_* variables; NODE_TLS_REJECT_UNAUTHORIZED=0.
// Writes ${EVIDENCE}/anchors-smoke.log, anchors-smoke-<phase>.json and screenshots.
import fs from "node:fs";
import { chromium } from "@playwright/test";
import { APP, ownerApi, ownerContext, frame, EVIDENCE, openComments } from "../support/env.mjs";
import { tls } from "../support/tls.mjs";
import { roomHistory } from "../support/comments-room.mjs";

const [phase, name] = process.argv.slice(2);
const T0 = Date.now(), LOG = `${EVIDENCE}/anchors-smoke.log`, MIN = 60_000;
fs.mkdirSync(EVIDENCE, { recursive: true });
const log = (m) => { const l = `${new Date().toISOString()} [${phase}] ${m}`; console.log(l); fs.appendFileSync(LOG, l + "\n"); };
const browser = await chromium.launch({ channel: "chrome", args: [`--ignore-certificate-errors-spki-list=${tls().spki}`] });

async function ownerPage() {
  for (let i = 0; (await ownerApi(`/api/artifacts/${name}`)).status !== 200; i++) { if (i > 600) throw new Error("no artifact"); await new Promise((r) => setTimeout(r, 1000)); }
  const oc = await ownerContext(browser), p = await oc.newPage();
  await p.setViewportSize({ width: 1280, height: 800 });
  await p.goto(`${APP}/v/${name}`);
  await frame(p).locator("h1").waitFor();
  await p.evaluate(() => (window.__noReload = true));
  log(`owner page open: ${await p.getByTestId("artifact-version").textContent()}`);
  return p;
}
const version = async (p) => Number((await p.getByTestId("artifact-version").textContent()).slice(1));
// waits until pi answered in the thread (a reply from pi) and a newer version than `from` is shown; then 30 s more, to see pi leave it open
async function waitForPi(p, id, from) {
  const th = p.locator(`[data-testid="thread"][data-id="${id}"]`);
  await openComments(p);
  await th.getByTestId("thread-reply").filter({ hasText: /^pi / }).first().waitFor({ state: "attached", timeout: 10 * MIN });
  await p.waitForFunction((v) => Number(document.querySelector('[data-testid="artifact-version"]').textContent.slice(1)) > v, from, { timeout: 5 * MIN });
  log(`pi replied and republished: now v${await version(p)}; reply: ${JSON.stringify(await th.getByTestId("thread-reply").allTextContents())}`);
  await new Promise((r) => setTimeout(r, 30_000));
  const resolved = (await th.getAttribute("data-resolved")) === "true";
  log(`30 s after pi's reply the thread is ${resolved ? "RESOLVED (pi resolved it by itself)" : "still open (as required)"}`);
  return { resolved, noReload: await p.evaluate(() => window.__noReload === true) };
}
async function pinAndSend(p, text) {
  const pin = p.getByTestId("comment-pin");
  await pin.waitFor();
  const location = await pin.getByTestId("comment-pin-location").textContent().catch(() => null);
  const quote = await pin.getByTestId("comment-pin-quote").textContent().catch(() => null);
  await pin.getByTestId("comment-pin-input").fill(text);
  const agent = await pin.getByTestId("comment-pin-agent").isChecked();
  await p.screenshot({ path: `${EVIDENCE}/anchors-smoke-${phase}-composer.png` });
  await pin.getByTestId("comment-pin-send").click();
  const th = p.locator('[data-testid="thread"]', { hasText: text });
  await th.waitFor({ state: "attached" });
  const id = await th.getAttribute("data-id");
  log(`comment sent: ${JSON.stringify({ id, text, location, quote, sendToAgent: agent })}`);
  return id;
}
const thread = async (p, id) => (await roomHistory(p, name)).filter((m) => m.id === id || m.comment === id);

try {
  if (phase === "vote") {
    const p = await ownerPage(), F = frame(p), v0 = await version(p);
    const bg = () => F.locator(".vote").evaluateAll((bs) => bs.map((b) => getComputedStyle(b).backgroundColor));
    const before = await bg();
    await p.screenshot({ path: `${EVIDENCE}/anchors-smoke-vote-before.png` });
    await p.getByTestId("comment-mode").click();
    await F.locator(".vote").nth(1).click();
    const id = await pinAndSend(p, "make this button red");
    const r = await waitForPi(p, id, v0);
    const after = await bg();
    log(`button backgrounds before ${JSON.stringify(before)} after ${JSON.stringify(after)}: first unchanged ${after[0] === before[0]}, second changed ${after[1] !== before[1]}`);
    await p.getByTestId("comments-toggle").click();
    await p.screenshot({ path: `${EVIDENCE}/anchors-smoke-vote-after.png` });
    fs.writeFileSync(`${EVIDENCE}/anchors-smoke-vote.json`, JSON.stringify({ artifact: name, before, after, ...r, thread: await thread(p, id) }, null, 2) + "\n");
  } else if (phase === "range") {
    const p = await ownerPage(), F = frame(p), v0 = await version(p);
    const sentence = "Each option has a short description and a button to vote for it.";
    const text = () => F.locator("p.about").textContent();
    const before = await text();
    if (!before.includes(sentence)) throw new Error(`the paragraph lacks the sentence: ${before}`);
    await F.locator("p.about").evaluate((el, s) => { const t = el.firstChild, i = t.data.indexOf(s), r = document.createRange(); r.setStart(t, i); r.setEnd(t, i + s.length); getSelection().removeAllRanges(); getSelection().addRange(r); }, sentence);
    await p.screenshot({ path: `${EVIDENCE}/anchors-smoke-range-before.png` });
    await p.getByTestId("comment-mode").click(); // comment mode on + comment.pickSelection
    const id = await pinAndSend(p, "shorten this sentence");
    const r = await waitForPi(p, id, v0);
    const after = await text();
    const others = before.split(/(?<=\.) /).filter((s) => s !== sentence);
    log(`paragraph before ${JSON.stringify(before)} after ${JSON.stringify(after)}: sentence gone ${!after.includes(sentence)}, other sentences kept ${others.every((s) => after.includes(s))}, shorter ${after.length < before.length}`);
    await p.getByTestId("comments-toggle").click();
    await p.screenshot({ path: `${EVIDENCE}/anchors-smoke-range-after.png` });
    fs.writeFileSync(`${EVIDENCE}/anchors-smoke-range.json`, JSON.stringify({ artifact: name, sentence, before, after, othersKept: others.every((s) => after.includes(s)), ...r, thread: await thread(p, id) }, null, 2) + "\n");
  } else if (phase === "edit") {
    // the thread menu's Edit reaches pi as a "thread changed" notice (2026-12-08): red first, then the comment edited to blue
    const p = await ownerPage(), F = frame(p), v0 = await version(p);
    const color = () => F.locator("h1").evaluate((h) => getComputedStyle(h).color);
    await p.screenshot({ path: `${EVIDENCE}/anchors-smoke-edit-before.png` });
    await p.getByTestId("comment-mode").click();
    await F.locator("h1").click();
    const id = await pinAndSend(p, "make the heading red");
    await waitForPi(p, id, v0);
    log(`heading color after the first request: ${await color()}`);
    const v1 = await version(p), th = p.locator(`[data-testid="thread"][data-id="${id}"]`);
    await th.getByTestId("thread-card-menu").click();
    await th.getByTestId("thread-menu-edit").click();
    await th.getByTestId("thread-edit-input").fill("make the heading blue");
    await th.getByTestId("thread-edit-save").click();
    log("comment edited to: make the heading blue");
    await p.waitForFunction((v) => Number(document.querySelector('[data-testid="artifact-version"]').textContent.slice(1)) > v, v1, { timeout: 8 * MIN });
    await p.waitForTimeout(1500);
    log(`after the edit: v${await version(p)}, heading color ${await color()}, replies ${JSON.stringify(await th.getByTestId("thread-reply").allTextContents())}`);
    await openComments(p); // open, not toggled: the 2026-12-08 run's toggle closed the panel, so its screenshot shows only the page
    await p.screenshot({ path: `${EVIDENCE}/anchors-smoke-edit-after.png` });
    fs.writeFileSync(`${EVIDENCE}/anchors-smoke-edit.json`, JSON.stringify({ artifact: name, color: await color(), version: await version(p), thread: await thread(p, id) }, null, 2) + "\n");
  } else if (phase === "delete") {
    // Delete with a control: two threads that ask pi for a plan and to wait; A gets "OK, go" (the control: Bye A appears); B gets
    // "OK, go" and is deleted right after, while pi is busy with A, so both reach pi together: Bye B must not appear within 60 s
    const p = await ownerPage(), F = frame(p);
    const ask = (x) => `add a footer line that says Bye ${x}, but first reply here with your plan and wait for my OK`;
    const comment = async (text) => {
      await openComments(p);
      await p.getByTestId("comment-input").fill(text);
      await p.getByTestId("comment-send").click();
      const th = p.locator('[data-testid="thread"]', { hasText: text });
      await th.waitFor({ state: "attached" });
      return th.getAttribute("data-id");
    };
    const a = await comment(ask("A")), b = await comment(ask("B"));
    log(`threads A=${a} B=${b}`);
    const piReplied = (id) => p.locator(`[data-testid="thread"][data-id="${id}"]`).getByTestId("thread-reply").filter({ hasText: /^pi / }).first().waitFor({ state: "attached", timeout: 8 * MIN });
    await Promise.all([piReplied(a), piReplied(b)]);
    log(`both plan replies are in: A ${JSON.stringify(await p.locator(`[data-testid="thread"][data-id="${a}"]`).getByTestId("thread-reply").allTextContents())}; B ${JSON.stringify(await p.locator(`[data-testid="thread"][data-id="${b}"]`).getByTestId("thread-reply").allTextContents())}`);
    const page = () => F.locator("body").textContent();
    const send = (msgs) => p.evaluate(async ([n, ms]) => {
      const ws = new WebSocket(`wss://${location.host}/api/rooms/${n}/comments`);
      await new Promise((r) => (ws.onmessage = r));
      for (const m of ms) ws.send(JSON.stringify(m));
      await new Promise((r) => setTimeout(r, 500)); ws.close();
    }, [name, msgs]);
    await send([{ type: "reply", comment: a, id: crypto.randomUUID(), text: "OK, go" }]);
    log("A: OK, go");
    await p.waitForTimeout(4000); // pi starts on A; B's OK and its deletion then queue up together
    await send([{ type: "reply", comment: b, id: crypto.randomUUID(), text: "OK, go" }, { type: "delete", comment: b }]);
    log("B: OK, go, then deleted right after");
    await F.locator("body", { hasText: "Bye A" }).waitFor({ timeout: 8 * MIN });
    log(`Bye A appeared (v${await version(p)})`);
    const t = Date.now();
    let byeB = false;
    while (Date.now() - t < 60_000) { if ((await page()).includes("Bye B")) { byeB = true; break; } await p.waitForTimeout(2000); }
    log(`60 s after Bye A: Bye B ${byeB ? "APPEARED (fail)" : "absent (as required)"}; page: ${JSON.stringify((await page()).replace(/\s+/g, " ").trim())}`);
    await p.screenshot({ path: `${EVIDENCE}/anchors-smoke-delete-after.png` });
    fs.writeFileSync(`${EVIDENCE}/anchors-smoke-delete.json`, JSON.stringify({ artifact: name, a, b, byeB, page: await page(), threadA: await thread(p, a), threadB: await thread(p, b) }, null, 2) + "\n");
  } else throw new Error("phase: vote | range | edit | delete");
  log(`phase done in ${((Date.now() - T0) / 1000).toFixed(1)} s`);
} finally { await browser.close(); }
