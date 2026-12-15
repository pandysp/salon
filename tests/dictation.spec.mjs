// Dictation through AssemblyAI (DECISIONS C10): Chrome's fake
// microphone (playwright.config.mjs) plays a spoken clip, the shell records it with MediaRecorder and posts it to the Worker's dictate
// route, the Worker sends it to AssemblyAI, which here is the fake in tests/support/fake-transcription.mjs, the only mock. The review 3 H2,
// L1 and review 4 L1 tests moved here from threads.spec.mjs and now run on the same microphone and fake (no speech recognizer stub).
// TRANSCRIBER is required: without it the stack does not come up (shown by hand; not an npm test).
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { test, expect } from "@playwright/test";
import { roomHistory, rawSend } from "./support/comments-room.mjs";
import { MAX_TEXT } from "../src/worker/comments.js";
import { APP, ROOT, STACK_NAME, stackRunning, ownerSession, AGENT_TOKEN, UPSTREAM_PORT, funnelHeaders, tailnet, uniq, publish, ownerApi, ownerContext, inviteGuest, frame, openComments, EVIDENCE, CONFIG } from "./support/env.mjs";
import { startFakeTranscription } from "./support/fake-transcription.mjs";

let fake;
test.beforeAll(async () => { fake = await startFakeTranscription(); });
test.afterAll(async () => { await fake?.close(); });
test.beforeEach(() => fake.reset());

const thread = (page, id) => page.locator(`[data-testid="thread"][data-id="${id}"]`);
const RECORD_MS = 1200; // long enough for the fake microphone to have played some of its clip
// one dictation: press, record, press again (a test holds the fake's answer with fake.hold() to see "Transcribing…")
const record = async (page, mic) => { await mic.click(); await expect(mic).toHaveAttribute("aria-pressed", "true"); await page.waitForTimeout(RECORD_MS); await mic.click(); };
const dictateRoute = (name) => `${APP}/api/artifacts/${name}/dictate`;

test("dictation through AssemblyAI: the microphone records, the Worker asks AssemblyAI, the cleaned-up text lands in the pin and the card's reply field; errors show; nothing is sent on its own; no MediaRecorder, no button", async ({ browser }) => {
  const name = uniq("dictation");
  await publish(name, "tests/fixtures/hello", "dictation v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const F = frame(owner), pin = owner.getByTestId("comment-pin"), input = pin.getByTestId("comment-pin-input");
  await expect(F.getByTestId("heading")).toHaveText("Hello World");
  await owner.getByTestId("comment-mode").click();
  await F.getByTestId("heading").click();
  const mic = pin.getByTestId("mic");
  // left of the send arrow (observed in Claude)
  const [mb, sb] = [await mic.boundingBox(), await pin.getByTestId("comment-pin-send").boundingBox()];
  expect(mb.x + mb.width <= sb.x + 1 && Math.abs(mb.y + mb.height / 2 - (sb.y + sb.height / 2)) <= 2, JSON.stringify({ mb, sb })).toBe(true);
  // record, stop: "Transcribing…" until AssemblyAI answers, then the cleaned-up text (llm_response)
  const release = fake.hold();
  await record(owner, mic);
  await expect(pin.getByTestId("mic-status")).toHaveText("Transcribing…");
  await expect(mic).toBeDisabled();
  await expect.poll(() => fake.calls.length).toBe(1);
  await owner.screenshot({ path: `${EVIDENCE}/dictation-transcribing.png` });
  release();
  await expect(input).toHaveValue("Make the heading blue.");
  await expect(pin.getByTestId("mic-status")).toHaveCount(0);
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  // what reached AssemblyAI: the EU path, the raw key, one part `audio` with the clip's own type, a real WebM recording (EBML magic)
  const [call] = fake.calls;
  expect({ ...call, audioBytes: call.audioBytes > 1000 }).toStrictEqual({ service: "assemblyai", method: "POST", path: "/v1/transcribe", authorization: CONFIG.ASSEMBLYAI_API_KEY,
    parts: ["audio"], audioType: "audio/webm;codecs=opus", audioBytes: true, audioHead: "1a45dfa3", fileName: "clip", problems: [] });
  // a second dictation is appended; without a cleanup (llm_response null) the verbatim text
  fake.answer = { status: 200, body: { text: "and red", llm_response: null, llm_error: "timeout" } };
  await record(owner, mic);
  await expect(input).toHaveValue("Make the heading blue. and red");
  // AssemblyAI's error reaches the field's error line, with its status and message; the field keeps its text
  fake.answer = { status: 401, body: { status: 401, title: "Unauthorized", detail: "Invalid API key" } };
  await record(owner, mic);
  await expect(pin.getByTestId("comment-pin-error")).toHaveText("Dictation: AssemblyAI answered 401"); // the provider's message stays in the server log (review astra H1)
  await expect(input).toHaveValue("Make the heading blue. and red");
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  expect((await roomHistory(owner, name)).filter((m) => m.type === "comment")).toHaveLength(0); // nothing sent on its own
  fake.answer = { status: 200, body: { text: "thanks", llm_response: "Thanks." } };
  await pin.getByTestId("comment-pin-send").click();
  await expect(owner.locator('[data-testid="thread"]', { hasText: "Make the heading blue. and red" })).toHaveCount(1);

  // the card's reply field: "Send to agent", the microphone and the arrow in one row inside the field's frame (as in Claude)
  await owner.getByTestId("comment-mode").click();
  await owner.getByTestId("comment-marker").click();
  const card = owner.getByTestId("thread-card"), box = card.locator(".reply-box");
  const inside = async (loc) => { const [b, f] = [await loc.boundingBox(), await box.boundingBox()]; return b.x >= f.x && b.y >= f.y && b.x + b.width <= f.x + f.width && b.y + b.height <= f.y + f.height; };
  for (const t of ["thread-reply-agent", "mic", "thread-reply-send"]) expect(await inside(card.getByTestId(t)), t).toBe(true);
  const ys = await Promise.all(["thread-reply-agent", "mic", "thread-reply-send"].map(async (t) => { const b = await card.getByTestId(t).boundingBox(); return Math.round(b.y + b.height / 2); }));
  expect(Math.max(...ys) - Math.min(...ys)).toBeLessThanOrEqual(3);
  await record(owner, card.getByTestId("mic"));
  await expect(card.getByTestId("thread-reply-input")).toHaveValue("Thanks.");
  await owner.screenshot({ path: `${EVIDENCE}/dictation-card.png` });
  expect((await roomHistory(owner, name)).filter((m) => m.type === "reply")).toHaveLength(0);

  // a browser without MediaRecorder: no button
  const plain = await ownerContext(browser);
  await plain.addInitScript(() => { delete window.MediaRecorder; });
  const p2 = await plain.newPage();
  await p2.goto(`${APP}/v/${name}`);
  await expect(frame(p2).getByTestId("heading")).toHaveText("Hello World");
  await p2.getByTestId("comment-mode").click();
  await frame(p2).getByTestId("heading").click();
  await expect(p2.getByTestId("comment-pin")).toBeVisible();
  await expect(p2.getByTestId("mic")).toHaveCount(0);
  await Promise.all([oc.close(), plain.close()]);
});

test("dictation: who may (an invited guest yes; a link visitor 403, also with link-write on; pi's agent token 403; no access 404) and the body cap (413)", async ({ browser }) => {
  const name = uniq("dictation-who");
  await publish(name, "tests/fixtures/hello", "dictation who v1");
  // an invited guest dictates through the shell like the owner
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const guest = await inviteGuest(browser, name, "Grace");
  await expect(frame(guest.page).getByTestId("heading")).toHaveText("Hello World");
  await guest.page.getByTestId("comment-mode").click();
  await frame(guest.page).getByTestId("heading").click();
  await record(guest.page, guest.page.getByTestId("comment-pin").getByTestId("mic"));
  await expect(guest.page.getByTestId("comment-pin-input")).toHaveValue("Make the heading blue.");
  expect(fake.calls).toHaveLength(1);
  // a link visitor (only the link token), with "link visitors may write to the room" on: refused before AssemblyAI is asked
  const k = new URL((await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "link" })).body.url).searchParams.get("k");
  expect((await ownerApi(`/api/artifacts/${name}/link-write`, { on: true })).status).toBe(200);
  const post = (url, body, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "audio/webm", ...headers }, body })
    .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  const clip = new Uint8Array(2000).fill(1);
  expect(await post(`${dictateRoute(name)}?k=${k}`, clip)).toStrictEqual({ status: 403, body: { error: "dictation is for people who may comment" } });
  expect((await post(dictateRoute(name), clip)).status).toBe(404); // no link token, no session: no access
  // pi's agent token (on the tailnet, where it works) may comment but not dictate: it has no microphone and would bill the owner's key
  expect(await post(dictateRoute(name), clip, { authorization: `Bearer ${AGENT_TOKEN}`, ...tailnet() })).toStrictEqual({ status: 403, body: { error: "dictation is for people who may comment" } });
  expect(fake.calls).toHaveLength(1);
  // the body cap: 2 MB, refused with 413 before AssemblyAI is asked (a chunked body: readBody's other branch, tested by B1 in review.spec).
  // Straight to workerd as the guest's Funnel request, like B1 (DECISIONS X13: the test proxy turns an early 413 into a 502 at times);
  // the body is sent only if no answer came within 5 s, so an uncapped Worker still gets it all; a 413 before any byte was sent is the
  // early refusal (review astra, "inbound cap")
  const guestCookie = await sessionCookie(guest.ctx);
  expect(await upload(name, guestCookie, new Uint8Array(2 * 1024 * 1024 + 1))).toStrictEqual({ status: 413, body: { error: `request body over ${2 * 1024 * 1024} bytes` }, bodySent: false });
  expect(await upload(name, guestCookie, new Uint8Array(2 * 1024 * 1024).fill(1))).toMatchObject({ status: 200, body: { text: "Make the heading blue." } }); // at the cap: accepted
  expect(fake.calls).toHaveLength(2);
  // only audio, refused before AssemblyAI is asked (review astra L3)
  for (const type of ["application/json", ""]) expect(await upload(name, guestCookie, clip, { type }), JSON.stringify(type)).toMatchObject({ status: 415, body: { error: "the clip must be audio (audio/webm, audio/mp4, …)" } });
  expect(fake.calls).toHaveLength(2);
  await guest.ctx.close();
});

// a dictation upload straight to workerd as a Funnel request (DECISIONS X13: the test proxy turns an early 413 into a 502 at times). Without
// `meanwhile`, the headers go first and the body only if no answer came within 5 s (bodySent says whether it went); with it, half the body,
// then `meanwhile()`, then the rest (review astra M2: something changes while the clip is coming in).
const sessionCookie = async (ctx) => (await ctx.cookies()).filter((c) => c.name === "__Host-session").map((c) => `${c.name}=${c.value}`).join("; ");
const upload = (name, cookie, bytes, { type = "audio/webm", meanwhile } = {}) => new Promise((resolve, reject) => {
  let bodySent = false;
  const req = http.request({ host: "127.0.0.1", port: UPSTREAM_PORT, method: "POST", path: `/api/artifacts/${name}/dictate`, headers: {
    ...funnelHeaders(), origin: APP, cookie, ...(type ? { "content-type": type } : {}), "content-length": bytes.length } }, (res) => {
    let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(b), bodySent }));
  });
  req.on("error", reject);
  let answered = false;
  req.on("response", () => (answered = true));
  if (meanwhile) {
    req.write(bytes.subarray(0, bytes.length >> 1));
    setTimeout(async () => { await meanwhile(); bodySent = true; req.end(bytes.subarray(bytes.length >> 1)); }, 500);
    return;
  }
  req.flushHeaders();
  setTimeout(() => { if (!answered) { bodySent = true; req.end(bytes); } }, 5000).unref();
});

// The client pauses halfway through the clip. This exercises the second access check after the upload finishes.
test("review astra M2: a guest whose page goes private while the clip is coming in does not get it transcribed", async ({ browser }) => {
  const name = uniq("astra-m2");
  await publish(name, "tests/fixtures/hello", "astra m2 v1");
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const guest = await inviteGuest(browser, name, "Gwen");
  const cookie = await sessionCookie(guest.ctx), clip = new Uint8Array(1536 * 1024).fill(1);
  // the control: the same upload with nothing changing is transcribed
  expect(await upload(name, cookie, clip, { meanwhile: async () => {} })).toMatchObject({ status: 200, body: { text: "Make the heading blue." } });
  expect(fake.calls).toHaveLength(1);
  // the page goes private while the clip is half in: asked again after the upload, no access, AssemblyAI not asked
  const r = await upload(name, cookie, clip, { meanwhile: async () => expect((await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "private" })).status).toBe(200) });
  expect(r).toMatchObject({ status: 404, body: { error: "no access" } });
  expect(fake.calls).toHaveLength(1);
  await guest.ctx.close();
});

test("review astra H1, H2, M1, M3 through the Worker (workerd fetch): status only, no key, 256 KB, no redirect, a broken answer", async () => {
  const name = uniq("astra-route");
  await publish(name, "tests/fixtures/hello", "astra route v1");
  const key = CONFIG.ASSEMBLYAI_API_KEY; // the configured key: a non-secret test value, so a sentinel
  const dictate = () => fetch(dictateRoute(name), { method: "POST", headers: { cookie: ownerCookie, origin: APP, ...tailnet(), "content-type": "audio/webm" }, body: new Uint8Array(2000).fill(1) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
  const ownerCookie = await ownerSession();
  const second = { calls: 0 };
  const srv = http.createServer((req, res) => { second.calls++; req.resume(); res.end("{}"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const cases = [
    [{ status: 401, body: { status: 401, title: "Unauthorized", detail: `bad key ${key}` } }, "AssemblyAI answered 401"],
    [{ status: 500, raw: `<html>${key}</html>` }, "AssemblyAI answered 500"],
    [{ status: 200, raw: `<html>${key}</html>` }, "AssemblyAI answered without text"],
    [{ status: 200, body: { text: key, llm_response: key } }, "AssemblyAI's answer contained its key; not shown"],
    [{ status: 200, body: { text: "x".repeat(300 * 1024) }, chunked: true }, "AssemblyAI's answer was over 256 KB"],
    [{ status: 200, body: { text: "x".repeat(300 * 1024) } }, "AssemblyAI's answer was over 256 KB"],
    [{ status: 307, body: {}, headers: { location: `http://assemblyai.localtest.me:${srv.address().port}/steal` } }, "AssemblyAI could not be reached, or its answer broke off"],
    [{ status: 200, body: { text: "x" }, then: "close" }, "AssemblyAI could not be reached, or its answer broke off"],
    [{ status: 200, declared: 10 * 1024 * 1024 }, "AssemblyAI's answer was over 256 KB"], // refused by its declared size, its body let go (re-check N2)
  ];
  const seen = [];
  try {
    for (const [answer] of cases) { fake.answer = answer; seen.push((await dictate())); }
  } finally { srv.close(); }
  expect(second.calls).toBe(0); // a followed redirect would have reached this second origin
  expect(seen).toStrictEqual(cases.map(([, error]) => ({ status: 502, body: { error } })));
  expect(fake.calls).toHaveLength(cases.length);
  // Check that workerd releases an oversized response, independently of the Node transcriber tests.
  await expect.poll(() => fake.calls.at(-1).cancelled, { timeout: 3000 }).toBe(true);
  // Native and Docker workerd must both redact provider secrets. Codex 01a274f1 · 2026-12-14T17:36:13Z
  const logs = stackRunning() ? execFileSync("sh", ["-c", 'docker logs "$1" 2>&1', "sh", STACK_NAME], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }) : fs.readFileSync(path.join(ROOT, ".run/workerd.log"), "utf8");
  expect(logs).toMatch(/dictation: AssemblyAI: 401, \d+ bytes: bad key \[key\]/); // the structured message only (re-check N1)
  expect(logs).not.toContain(`<html>${key}`.slice(0, 12)); // never a raw body
  expect(logs).not.toContain(key);
});

test("review astra L2: a reply without text adds nothing to the field and says so", async ({ browser }) => {
  const name = uniq("astra-l2");
  await publish(name, "tests/fixtures/hello", "astra l2 v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  // a proxy's HTML in place of the Worker's JSON, then a JSON reply without text (the page boundary: page.route on the dictate request)
  const replies = [{ contentType: "text/html", body: "<html>proxy</html>" }, { contentType: "application/json", body: "{}" }, { contentType: "application/json", body: '{"text":null}' }];
  await owner.route(`${APP}/api/artifacts/${name}/dictate`, (route) => route.fulfill({ status: 200, ...replies.shift() }));
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  await owner.getByTestId("comment-mode").click();
  await frame(owner).getByTestId("heading").click();
  const pin = owner.getByTestId("comment-pin"), input = pin.getByTestId("comment-pin-input");
  await input.fill("my words");
  for (let i = 0; i < 3; i++) {
    await record(owner, pin.getByTestId("mic"));
    await expect(pin.getByTestId("comment-pin-error")).toHaveText("Dictation: the server's reply had no text");
    await expect(input).toHaveValue("my words");
  }
  await oc.close();
});

test("review astra M4: a denied microphone ends cleanly: error shown, button off, nothing sent", async ({ browser }) => {
  const name = uniq("astra-m4");
  await publish(name, "tests/fixtures/hello", "astra m4 v1");
  // denied: getUserMedia refuses as the browser does when the person says no (the browser boundary). The suite's fake media flags grant
  // the microphone; Chrome's own "denied" for this context (CDP Browser.setPermission with its browserContextId) still let it through in
  // this suite when tried, 2026-12-11
  const denied = await ownerContext(browser);
  await denied.addInitScript(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("Permission denied", "NotAllowedError"); }; });
  const d = await denied.newPage();
  const pinOn = async (p) => {
    await p.goto(`${APP}/v/${name}`);
    await expect(frame(p).getByTestId("heading")).toHaveText("Hello World");
    await p.getByTestId("comment-mode").click();
    await frame(p).getByTestId("heading").click();
    return p.getByTestId("comment-pin");
  };
  let pin = await pinOn(d);
  await pin.getByTestId("mic").click();
  await expect(pin.getByTestId("comment-pin-error")).toHaveText("Dictation: Permission denied");
  await expect(pin.getByTestId("mic")).toHaveAttribute("aria-pressed", "false");
  await denied.close();
  expect(fake.calls).toHaveLength(0);
});

// M4 with the recorder itself failing (the lead, 2026-12-11): MediaRecorder replaced in the page (the browser boundary) by the real one that
// throws in its constructor, throws in start(), or fires "error" while recording. Each time: the error shows, the button resets, the
// microphone's tracks end, nothing is uploaded.
test("review astra M4: a recorder that throws on construction or start, or fails while recording, ends cleanly", async ({ browser }) => {
  const name = uniq("astra-m4-rec");
  await publish(name, "tests/fixtures/hello", "astra m4 rec v1");
  for (const [how, expected] of [["constructor", "Dictation: no encoder"], ["start", "Dictation: cannot start"], ["error", "Dictation: the recording failed"]]) {
    const oc = await ownerContext(browser);
    await oc.addInitScript(keepStreams);
    await oc.addInitScript((how) => {
      const Real = window.MediaRecorder;
      window.MediaRecorder = class extends Real {
        constructor(...a) { if (how === "constructor") throw new DOMException("no encoder", "NotSupportedError"); super(...a); }
        start(...a) {
          if (how === "start") throw new DOMException("cannot start", "InvalidStateError");
          super.start(...a);
          if (how === "error") setTimeout(() => this.dispatchEvent(new Event("error")), 800);
        }
      };
    }, how);
    const p = await oc.newPage();
    const posts = [];
    p.on("request", (r) => { if (r.url().endsWith("/dictate")) posts.push(r.url()); });
    await p.goto(`${APP}/v/${name}`);
    await expect(frame(p).getByTestId("heading")).toHaveText("Hello World");
    await p.getByTestId("comment-mode").click();
    await frame(p).getByTestId("heading").click();
    const pin = p.getByTestId("comment-pin"), mic = pin.getByTestId("mic");
    await mic.click();
    await expect(pin.getByTestId("comment-pin-error"), how).toHaveText(expected);
    await expect(mic, how).toHaveAttribute("aria-pressed", "false");
    await expect(pin.getByTestId("mic-status"), how).toHaveCount(0);
    await expect.poll(() => micOff(p), how).toStrictEqual([true]); // the microphone is off
    await p.waitForTimeout(1500);
    expect(posts, how).toStrictEqual([]);
    await oc.close();
  }
  expect(fake.calls).toHaveLength(0);
});

test("review astra M5: while a comment waits for the room's acknowledgement, its microphone is off and nothing is added", async ({ browser }) => {
  const name = uniq("astra-m5");
  await publish(name, "tests/fixtures/hello", "astra m5 v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  // the room's echo of the comment is held at the socket (the transport, as review 2's tests do)
  let release;
  const held = new Promise((r) => (release = r));
  await owner.routeWebSocket(/\/comments$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage(async (m) => { if (JSON.parse(m).type === "comment") await held; ws.send(m); });
  });
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  await owner.getByTestId("comment-mode").click();
  await frame(owner).getByTestId("heading").click();
  const pin = owner.getByTestId("comment-pin"), input = pin.getByTestId("comment-pin-input"), mic = pin.getByTestId("mic");
  await input.fill("sent words");
  await pin.getByTestId("comment-pin-send").click();
  await expect(input).toHaveJSProperty("readOnly", true); // waiting for the echo
  await expect(mic).toBeDisabled();
  await mic.click({ force: true }); // a press anyway does nothing
  await owner.waitForTimeout(1500);
  expect(fake.calls).toHaveLength(0);
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  release();
  await expect(pin).toHaveCount(0); // sent, the composer closed
  await oc.close();
});

// Review 3 and 4: a dictation is
// bound to its field. Ended while recording, nothing reaches AssemblyAI; ended while transcribing, the request was made and its answer
// is dropped.
// the real microphone streams the shell opened, kept so the test can see each one end (an observer, not a stub)
const keepStreams = () => {
  const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  window.__streams = [];
  navigator.mediaDevices.getUserMedia = async (c) => { const s = await get(c); window.__streams.push(s); return s; };
};
const micOff = (page) => page.evaluate(() => window.__streams.map((s) => s.getTracks().every((t) => t.readyState === "ended")));
const scrollFrame = (page, y) => frame(page).getByTestId("heading").evaluate((h, y) => { document.body.style.minHeight = "400vh"; window.scrollTo(0, y === "down" ? innerHeight : 0); }, y);

test("review 3 H2: a dictation ends when its field is sent, closed or hidden, and its late results are dropped", async ({ browser }) => {
  const name = uniq("r3-h2");
  await publish(name, "tests/fixtures/hello", "r3 h2 v1");
  const oc = await ownerContext(browser);
  await oc.addInitScript(keepStreams);
  const owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const F = frame(owner), pin = owner.getByTestId("comment-pin"), card = owner.getByTestId("thread-card");
  await expect(F.getByTestId("heading")).toHaveText("Hello World");
  // the pin, closed with Escape while recording (the microphone is never pressed again): nothing is sent to AssemblyAI
  await owner.getByTestId("comment-mode").click();
  await F.getByTestId("heading").click();
  await pin.getByTestId("mic").click();
  await owner.waitForTimeout(RECORD_MS);
  await owner.keyboard.press("Escape");
  await expect(pin).toHaveCount(0);
  await expect.poll(() => micOff(owner)).toStrictEqual([true]); // the microphone is off
  // the pin, sent while transcribing: the answer goes nowhere (not into the next composer)
  await F.getByTestId("heading").click();
  let release = fake.hold();
  await record(owner, pin.getByTestId("mic"));
  await expect.poll(() => fake.calls.length).toBe(1);
  await pin.getByTestId("comment-pin-input").fill("make it red");
  await pin.getByTestId("comment-pin-send").click();
  await expect(pin).toHaveCount(0);
  release();
  const a = await owner.locator('[data-testid="thread"]', { hasText: "make it red" }).getAttribute("data-id");
  await owner.getByTestId("comment-mode").click(); // sending left comment mode
  await F.getByTestId("label").click(); // a new pick (the heading has the new thread's marker now)
  await owner.waitForTimeout(500);
  await expect(pin.getByTestId("comment-pin-input")).toHaveValue("");
  await expect(pin.getByTestId("comment-pin-error")).toHaveCount(0);
  await owner.keyboard.press("Escape");
  // the card, closed with × while recording
  const marker = owner.locator(`[data-testid="comment-marker"][data-id="${a}"]`);
  await marker.click();
  await card.getByTestId("mic").click();
  await owner.waitForTimeout(RECORD_MS);
  await card.getByTestId("thread-card-close").click();
  await expect(card).toHaveCount(0);
  await expect.poll(() => micOff(owner)).toStrictEqual([true, true, true]);
  // the card, hidden when its marker scrolls out of view while transcribing; the answer does not land in the hidden field
  await marker.click();
  release = fake.hold();
  await record(owner, card.getByTestId("mic"));
  await expect.poll(() => fake.calls.length).toBe(2);
  await scrollFrame(owner, "down");
  await expect(card).toBeHidden();
  await expect(card.getByTestId("mic-status")).toHaveCount(0); // the transcription ended with the hide
  release();
  await owner.waitForTimeout(500);
  await scrollFrame(owner, "up");
  await expect(card).toBeVisible();
  await expect(card.getByTestId("thread-reply-input")).toHaveValue("");
  await expect(card.getByTestId("mic")).toHaveAttribute("aria-pressed", "false");
  // the panel row's reply field, hidden when the panel closes while recording
  await openComments(owner);
  await thread(owner, a).getByTestId("thread-replies-toggle").click();
  await thread(owner, a).getByTestId("mic").click();
  await owner.waitForTimeout(RECORD_MS);
  await owner.getByTestId("comments-toggle").click();
  await expect(owner.getByTestId("comments")).toBeHidden();
  await expect.poll(() => micOff(owner)).toStrictEqual([true, true, true, true, true]);
  await openComments(owner);
  await expect(thread(owner, a).getByTestId("thread-reply-input")).toHaveValue("");
  await expect(thread(owner, a).getByTestId("mic")).toHaveAttribute("aria-pressed", "false");
  expect(fake.calls).toHaveLength(2); // the three recordings ended while recording never reached AssemblyAI
  expect((await roomHistory(owner, name)).filter((m) => m.type !== "comment")).toHaveLength(0); // nothing else was sent
  await oc.close();
});

test("review 3 L1: dictated text keeps to the text limit and says what did not fit", async ({ browser }) => {
  const name = uniq("r3-l1");
  await publish(name, "tests/fixtures/hello", "r3 l1 v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const pin = owner.getByTestId("comment-pin"), input = pin.getByTestId("comment-pin-input"), mic = pin.getByTestId("mic");
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  await owner.getByTestId("comment-mode").click();
  await frame(owner).getByTestId("heading").click();
  await input.fill("a".repeat(MAX_TEXT - 10));
  fake.answer = { status: 200, body: { text: "", llm_response: "one two three four five" } };
  await record(owner, mic);
  // 9 characters are left after the space: "one two" fits whole, the rest is named
  await expect(pin.getByTestId("comment-pin-error")).toHaveText(`Dictation: the field is full (${MAX_TEXT} characters); not added: "three four five"`);
  expect(await input.inputValue()).toBe(`${"a".repeat(MAX_TEXT - 10)} one two`);
  // a full field takes nothing more
  await input.fill("x".repeat(MAX_TEXT - 1));
  fake.answer = { status: 200, body: { text: "", llm_response: "y".repeat(10) } };
  await record(owner, mic);
  await expect(pin.getByTestId("comment-pin-error")).toHaveText(`Dictation: the field is full (${MAX_TEXT} characters); not added: "yyyyyyyyyy"`);
  expect((await input.inputValue()).length).toBeLessThanOrEqual(MAX_TEXT);
  await oc.close();
});

test("review 4 L1: a stopped dictation's text lands only while its field is unsent; a send ends it", async ({ browser }) => {
  const name = uniq("r4-l1");
  await publish(name, "tests/fixtures/hello", "r4 l1 v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  expect((await rawSend(owner, name, { type: "comment", id: "t", text: "a note" })).stored).toBeTruthy();
  await openComments(owner);
  const t = thread(owner, "t"), input = t.getByTestId("thread-reply-input"), mic = t.getByTestId("mic");
  await t.getByTestId("thread-replies-toggle").click();
  // stopped, still transcribing: the text lands while the draft is open
  fake.answer = { status: 200, body: { text: "first", llm_response: "First." } };
  let release = fake.hold();
  await record(owner, mic);
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(t.getByTestId("mic-status")).toHaveText("Transcribing…");
  release();
  await expect(input).toHaveValue("First.");
  // stopped again, and the reply sent while it transcribes: the answer is dropped
  fake.answer = { status: 200, body: { text: "late", llm_response: "Late." } };
  release = fake.hold();
  await record(owner, mic);
  await expect.poll(() => fake.calls.length).toBe(2);
  await t.getByTestId("thread-reply-send").click();
  await expect(input).toHaveValue(""); // sent
  release();
  await owner.waitForTimeout(500);
  await expect(input).toHaveValue("");
  await expect(t.getByTestId("mic-status")).toHaveCount(0); // the transcription ended with the send
  await expect(t.getByTestId("thread-reply-error")).toHaveCount(0);
  expect((await roomHistory(owner, name)).filter((m) => m.type === "reply").map((m) => m.text)).toStrictEqual(["First."]);
  await oc.close();
});
