// Comments like Claude's, shell side: people (owner and invited guests)
// reply, resolve and "Resolve all", live on each other's screens; the room refuses link visitors, unknown threads and a second resolve;
// a guest's reply never reaches pi. Markers: in comment mode the shell asks the frame where each open anchored thread is
// (comment.locate) and draws an avatar at every point it answers (comment.located); here a stub page answers in place of the SDK.
import fs from "node:fs";
import path from "node:path";
import { test, expect } from "@playwright/test";
import { rawSend, roomHistory, forwardOf } from "./support/comments-room.mjs";
import { MAX_TEXT } from "../src/worker/comments.js";
import { APP, ROOT, OWNER_NAME, uniq, publish, ownerApi, ownerContext, inviteGuest, frame, openComments, note, EVIDENCE } from "./support/env.mjs";
import { mcpClient, startBridge } from "./support/pi-harness.mjs";

const thread = (page, id) => page.locator(`[data-testid="thread"][data-id="${id}"]`);
const comment = async (page, text) => {
  await openComments(page);
  await page.getByTestId("comment-input").fill(text);
  await page.getByTestId("comment-send").click();
  const th = page.locator('[data-testid="thread"]', { hasText: text });
  await expect(th).toHaveCount(1);
  return th.getAttribute("data-id");
};
// one raw socket sends a batch, then listens 1 s: { closed: null | code, stored: [every broadcast it got] }
const rawBatch = (page, name, msgs) => page.evaluate(async ([n, ms]) => {
  const ws = new WebSocket(`wss://${location.host}/api/rooms/${n}/comments`);
  await new Promise((r) => (ws.onmessage = r)); // history first
  const stored = []; let closed = null;
  ws.onmessage = (e) => stored.push(JSON.parse(e.data));
  ws.onclose = (e) => (closed = e.code);
  for (const m of ms) ws.send(JSON.stringify(m));
  await new Promise((r) => setTimeout(r, 1000));
  ws.close();
  return { closed, stored };
}, [name, msgs]);
const replyIn = async (page, id, text) => {
  const th = thread(page, id);
  if ((await th.getByTestId("thread-replies-toggle").getAttribute("aria-expanded")) !== "true") await th.getByTestId("thread-replies-toggle").click();
  await th.getByTestId("thread-reply-input").fill(text);
  await th.getByTestId("thread-reply-send").click();
};

test("people reply and resolve: owner and guest live, Resolve all, the room's refusals, guest replies stay away from pi", async ({ browser }) => {
  const name = uniq("threads");
  await publish(name, "tests/fixtures/hello", "threads v1");
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  const guest = await inviteGuest(browser, name, "Gina Guest"), G = guest.page;
  await expect(frame(G).getByTestId("heading")).toHaveText("Hello World");

  // three threads: The owner's (for pi), two of the guest's
  const a = await comment(owner, "OWNER: tighten the intro");
  const g1 = await comment(G, "GUEST: bigger font please");
  const g2 = await comment(G, "GUEST: and a footer");
  await openComments(owner);
  for (const id of [a, g1, g2]) await expect(thread(owner, id)).toBeVisible();

  // like Claude: author and age, the @pi chip only on what pi has, no version label, replies collapsed
  await expect(thread(owner, a).getByTestId("thread-author")).toHaveText(OWNER_NAME);
  await expect(thread(owner, a).getByTestId("thread-age")).toHaveText("now");
  await expect(thread(owner, a).getByTestId("comment")).toHaveText("@pi OWNER: tighten the intro");
  await expect(thread(owner, g1).getByTestId("thread-agent-chip")).toHaveCount(0);
  // authors by name: the guest's own; the owner's page loaded before the invite, so it asked /api/view again when her comment came
  await expect(thread(G, g1).getByTestId("thread-author")).toHaveText("Gina Guest");
  await expect(thread(owner, g1).getByTestId("thread-author")).toHaveText("Gina Guest");
  await expect(thread(G, a).getByTestId("thread-author")).toHaveText(OWNER_NAME);
  for (const id of [a, g1, g2]) await expect(thread(owner, id)).not.toContainText(/\bv1\b/);
  await expect(thread(owner, a).getByTestId("thread-replies-toggle")).toHaveText("Reply");

  // the guest replies on the owner's thread, the owner on the guest's: both see it live, collapsed behind "1 reply"
  await replyIn(G, a, "guest: agreed, shorter");
  await replyIn(owner, g1, "owner: will do");
  await expect(thread(owner, a).getByTestId("thread-replies-toggle")).toHaveText("1 reply");
  await expect(thread(owner, a).getByTestId("thread-replies")).toBeHidden();
  await thread(owner, a).getByTestId("thread-replies-toggle").click();
  await expect(thread(owner, a).getByTestId("thread-reply")).toBeVisible();
  await expect(thread(G, g1).getByTestId("thread-replies-toggle")).toHaveText("1 reply");
  await expect(thread(G, g1).getByTestId("thread-reply")).toHaveText(`${OWNER_NAME} owner: will do`);
  await expect(thread(owner, a).getByTestId("thread-reply")).toHaveText("Gina Guest guest: agreed, shorter");
  // a reply draft survives other people's messages (rows are keyed by thread)
  await thread(owner, g2).getByTestId("thread-replies-toggle").click();
  await thread(owner, g2).getByTestId("thread-reply-input").fill("half-typed draft");
  await replyIn(G, g2, "guest: one more thing");
  await expect(thread(owner, g2).getByTestId("thread-replies-toggle")).toHaveText("1 reply");
  await expect(thread(owner, g2).getByTestId("thread-reply-input")).toHaveValue("half-typed draft");
  await thread(owner, g2).getByTestId("thread-reply-input").fill("");
  await owner.screenshot({ path: `${EVIDENCE}/threads-replies.png` });

  // the gate holds for replies: pi sees the owner's thread with the owner's/pi's replies only, never a guest's words
  const mcp = await mcpClient();
  await replyIn(owner, a, "owner: and keep the tone");
  await expect(thread(G, a).getByTestId("thread-replies-toggle")).toHaveText("2 replies");
  const piView = await mcp.tool("get_comments", { name, status: "all" });
  expect(piView.map((t) => [t.id, t.replies.map((r) => [r.from, r.text])])).toStrictEqual([[a, [["owner", "owner: and keep the tone"]]]]);
  expect(JSON.stringify(piView)).not.toContain("GUEST");
  expect(JSON.stringify(piView)).not.toContain("guest:");

  // the guest resolves the owner's thread; the owner sees it resolved live (folded away)
  await thread(G, a).getByTestId("thread-resolve").click();
  await expect(thread(owner, a)).toHaveAttribute("data-resolved", "true");
  await expect(thread(owner, a)).toBeHidden();
  await expect(owner.getByTestId("comments-show-resolved")).toHaveText("Show resolved (1)");
  expect((await mcp.tool("get_comments", { name, status: "resolved" })).map((t) => t.id)).toStrictEqual([a]); // pi sees it resolved

  // the owner and the guest press Resolve all at the same moment (one resolve per open thread each): every thread resolved once, a
  // repeat resolve is a no-op (nothing stored, socket kept), so neither batch loses the rest
  await owner.screenshot({ path: `${EVIDENCE}/threads-before-resolve-all.png` });
  await Promise.all([owner, G].map((p) => p.getByTestId("comments-resolve-all").evaluate((el) => el.click()))); // DOM clicks: both at once (two concurrent Playwright clicks stalled)
  for (const id of [g1, g2]) { await expect(thread(G, id)).toHaveAttribute("data-resolved", "true"); await expect(thread(owner, id)).toHaveAttribute("data-resolved", "true"); }
  await expect(owner.getByTestId("comments-resolve-all")).toBeDisabled();
  await expect(G.getByTestId("comments-resolve-all")).toBeDisabled();
  const stored = await roomHistory(owner, name);
  expect(stored.filter((m) => m.type === "resolve").map((m) => m.comment)).toStrictEqual([a, g1, g2]); // once each, whoever was first
  expect(stored.filter((m) => m.type === "resolve")[0].from).toMatch(/^g:/);
  expect(stored.filter((m) => m.type === "reply").map((m) => m.comment)).toStrictEqual([a, g1, g2, a]);
  await owner.getByTestId("comments-filter").click();
  await owner.getByTestId("comments-show-resolved").click();
  await owner.keyboard.press("Escape");
  await owner.screenshot({ path: `${EVIDENCE}/threads-all-resolved.png` });

  // the room's refusals (raw sockets, the shell is only a UI): unknown thread; replies need text
  const refusals = {
    ownerRepliesUnknown: await rawSend(owner, name, { type: "reply", comment: "nope", id: "r-nope", text: "x" }),
    guestResolvesUnknown: await rawSend(G, name, { type: "resolve", comment: "nope" }),
    guestRepliesEmpty: await rawSend(G, name, { type: "reply", comment: g1, id: "r-empty", text: "  " }),
  };
  expect(Object.fromEntries(Object.entries(refusals).map(([k, r]) => [k, [r.closed, r.reason]]))).toStrictEqual({
    ownerRepliesUnknown: [4003, "invalid message: comments: no comment nope"],
    guestResolvesUnknown: [4003, "invalid message: comments: no comment nope"],
    guestRepliesEmpty: [4003, "invalid message: comments: text must be 1-4000 chars"],
  });
  // two raw sockets resolve the same (already resolved) threads at once, then each sends a reply: nothing closed, only the replies stored
  const [ob, gb] = await Promise.all([
    rawBatch(owner, name, [{ type: "resolve", comment: g1 }, { type: "resolve", comment: g2 }, { type: "resolve", comment: a }, { type: "reply", comment: a, id: "r-after-o", text: "owner still here" }]),
    rawBatch(G, name, [{ type: "resolve", comment: a }, { type: "resolve", comment: g2 }, { type: "resolve", comment: g1 }, { type: "reply", comment: a, id: "r-after-g", text: "guest still here" }]),
  ]);
  expect([ob.closed, gb.closed]).toStrictEqual([null, null]);
  // each socket's own reply after its no-op resolves was stored and broadcast to it; no resolve was stored
  expect(ob.stored.filter((m) => m.type !== "reply")).toStrictEqual([]);
  expect(gb.stored.filter((m) => m.type !== "reply")).toStrictEqual([]);
  expect(ob.stored.map((m) => m.text)).toContain("owner still here");
  expect(gb.stored.map((m) => m.text)).toContain("guest still here");
  expect(await mcp.tool("resolve_comment", { name, comment: a })).toStrictEqual({ type: "resolve", comment: a, already: true }); // pi too: a no-op
  // a reply on a resolved thread is fine (the thread stays resolved)
  expect((await rawSend(G, name, { type: "reply", comment: g1, id: "r-thanks", text: "thanks!" })).stored).toMatchObject({ type: "reply", comment: g1 });
  expect((await roomHistory(owner, name)).filter((m) => m.type === "resolve")).toHaveLength(3); // still one per thread

  // link visitors can't comment, reply or resolve: no comments socket at all, no panel
  const url = (await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "link" })).body.url;
  const vc = await browser.newContext(), visitor = await vc.newPage();
  await visitor.goto(url);
  await expect(frame(visitor).getByTestId("heading")).toHaveText("Hello World");
  await expect(visitor.getByTestId("comments-toggle")).toHaveCount(0);
  const k = new URL(url).searchParams.get("k");
  const tryComments = (page) => page.evaluate(([n, key]) => new Promise((r) => {
    const ws = new WebSocket(`wss://${location.host}/api/rooms/${n}/comments?k=${key}`);
    ws.onmessage = () => { ws.close(); r("got a frame"); };
    ws.onclose = (e) => r(`closed ${e.code}`);
  }), [name, k]);
  const visitorSocket = await tryComments(visitor);
  expect(visitorSocket).toBe("closed 1006"); // the handshake is refused (404 before the upgrade)
  expect(await tryComments(owner)).toBe("got a frame"); // control: the same code works for the owner

  note("threads.json", { artifact: name, refusals, visitorSocket, piView });
  await mcp.close(); await Promise.all([oc.close(), guest.ctx.close(), vc.close()]);
});

// Markers against the real SDK (ec-impl's re-anchoring and comment.located, merged from element-comments; the protocol: ARCHITECTURE
// "Comment pins" / BRIEF-chunk2). A spy on the shell's MessagePort counts the comment.locate requests it sends.
test("markers with the real SDK: at the clicked spot, asked only in comment mode, marker and thread open each other, follow the element, gone with it", async ({ browser }) => {
  const name = uniq("sdkmarkers"), dir = path.join("test-results", "sdk-markers-work", name);
  const version = (label, before = "", heading = true) => {
    fs.mkdirSync(path.join(ROOT, dir), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "tests/fixtures/hello/manifest.json"), path.join(ROOT, dir, "manifest.json"));
    fs.writeFileSync(path.join(ROOT, dir, "main.jsx"), `import { render } from "@solidjs/web";\nrender(() => (\n  <main style="font-family: system-ui, sans-serif; padding: 24px">\n` +
      `    ${before}\n    ${heading ? `<h1 data-testid="heading"${heading === "hidden" ? ' style="display: none"' : ""}>Hello World</h1>` : ""}\n    <p data-testid="label">{__LABEL__}</p>\n  </main>\n), document.getElementById("root"));\n`);
    return publish(name, dir, label);
  };
  await version("sdk v1");
  const oc = await ownerContext(browser);
  await oc.addInitScript(() => { // top page only: count what the shell sends the frame
    if (window.top !== window) return;
    const post = MessagePort.prototype.postMessage;
    window.__sent = [];
    MessagePort.prototype.postMessage = function (d, ...rest) { if (typeof d?.kind === "string" && d.kind.startsWith("comment.")) window.__sent.push(d.kind); return post.call(this, d, ...rest); };
  });
  const owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const F = frame(owner), markers = owner.getByTestId("comment-marker"), marker = (id) => owner.locator(`[data-testid="comment-marker"][data-id="${id}"]`);
  await expect(F.getByTestId("heading")).toHaveText("Hello World");
  await owner.evaluate(() => (window.__noReload = true));
  const locates = () => owner.evaluate(() => window.__sent.filter((k) => k === "comment.locate").length);
  const rel = async (loc) => { const [b, f] = [await loc.boundingBox(), await owner.getByTestId("artifact-frame").boundingBox()]; return { x: b.x - f.x, y: b.y - f.y, w: b.width, h: b.height }; };
  const point = async (id) => { const [m, f] = [await marker(id).boundingBox(), await owner.getByTestId("artifact-frame").boundingBox()]; return { x: m.x - f.x, y: m.y + m.height - f.y }; };
  const near = (p, q) => expect(Math.abs(p.x - q.x) <= 2 && Math.abs(p.y - q.y) <= 2, `${JSON.stringify(p)} ~ ${JSON.stringify(q)}`).toBe(true);
  const pin = async (loc, position, text) => {
    await owner.getByTestId("comment-mode").click();
    await loc.click({ position });
    await owner.getByTestId("comment-pin-input").fill(text);
    await owner.getByTestId("comment-pin-send").click();
    const th = owner.locator('[data-testid="thread"]', { hasText: text });
    await expect(th).toHaveCount(1);
    await expect(owner.getByTestId("comment-mode")).toHaveAttribute("aria-pressed", "false"); // sending leaves comment mode
    return th.getAttribute("data-id");
  };

  // comment mode off: nothing asked; a new thread while it is off asks nothing either
  await owner.waitForTimeout(300);
  expect(await locates()).toBe(0);
  const a = await pin(F.getByTestId("heading"), { x: 30, y: 10 }, "make it red");
  const asked = await locates(); // the mode-on request while pinning
  for (let i = 0; i < 8; i++) expect((await rawSend(owner, name, { type: "comment", id: `filler-${i}`, text: `filler ${i}` })).stored).toBeTruthy(); // below the panel fold
  const b = await pin(F.getByTestId("label"), { x: 5, y: 5 }, "smaller label");
  await owner.waitForTimeout(300);
  expect(await locates()).toBe(asked + 1); // only B's own mode-on request
  await owner.getByTestId("comments-toggle").click(); // sending opened the panel; closed, the frame has the width it had at the clicks
  await expect(owner.getByTestId("comments")).toBeHidden();

  // on: a marker at each clicked spot
  await owner.getByTestId("comment-mode").click();
  await expect(markers).toHaveCount(2);
  const [h1, lb] = [await rel(F.getByTestId("heading")), await rel(F.getByTestId("label"))];
  near(await point(a), { x: h1.x + 30, y: h1.y + 10 });
  near(await point(b), { x: lb.x + 5, y: lb.y + 5 });
  await owner.screenshot({ path: `${EVIDENCE}/markers-sdk-v1.png` });
  // a reply changes nothing on the page: no new request
  const before = await locates();
  expect((await rawSend(owner, name, { type: "reply", comment: a, id: "r-a", text: "a reply" })).stored).toBeTruthy();
  await owner.waitForTimeout(300);
  expect(await locates()).toBe(before);

  // a marker click opens its thread as a card at the marker (as in Claude, 2026-12-08): header with the element's label, the comment,
  // its replies, the reply field; the panel stays closed. × closes it, and so does Escape
  const card = owner.getByTestId("thread-card");
  await marker(b).click();
  await expect(card).toHaveAttribute("data-id", b);
  await expect(card.getByTestId("thread-card-header")).toHaveText((await roomHistory(owner, name)).find((m) => m.id === b).anchor.label);
  await expect(card.getByTestId("comment")).toContainText("smaller label");
  await expect(card.getByTestId("thread-reply-input")).toBeVisible();
  await expect(owner.getByTestId("comments")).toBeHidden();
  await expect(marker(b)).toHaveAttribute("data-highlight", "");
  const [cb, mb] = [await owner.locator("div.thread-card").boundingBox(), await marker(b).boundingBox()];
  expect(Math.abs(cb.x - (mb.x + 32)) <= 2 || Math.abs(cb.x + cb.width - (mb.x - 8)) <= 2, JSON.stringify({ cb, mb })).toBe(true); // right next to the marker
  await owner.screenshot({ path: `${EVIDENCE}/markers-sdk-marker-opens-thread.png` });
  await card.getByTestId("thread-card-close").click();
  await expect(card).toHaveCount(0);
  await marker(b).click();
  await expect(card).toHaveAttribute("data-id", b);
  await owner.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  await expect(marker(b)).toBeVisible();

  // the card works like the panel row: reply and resolve from it
  await marker(a).click();
  await expect(card).toHaveAttribute("data-id", a);
  await card.getByTestId("thread-reply-input").fill("answered from the card");
  await card.getByTestId("thread-reply-send").click();
  await expect(card.getByTestId("thread-reply").last()).toHaveText(`${OWNER_NAME} answered from the card`);
  await expect(card.getByTestId("thread-reply-input")).toHaveValue("");
  expect((await roomHistory(owner, name)).filter((m) => m.type === "reply" && m.comment === a).map((m) => m.text)).toContain("answered from the card");
  await owner.screenshot({ path: `${EVIDENCE}/markers-sdk-card-reply.png` });
  await owner.keyboard.press("Escape");

  // the card's "…" menu holds only actions Salon has: for the owner, Forward to pi on a thread pi doesn't have yet
  const aAnchor = (await roomHistory(owner, name)).find((m) => m.id === a).anchor; // reused further right on the heading (pin 0.6), so the markers don't overlap
  expect((await rawSend(owner, name, { type: "comment", id: "held-note", text: "a note to self", forPi: false, anchor: { ...aAnchor, pin: { x: 0.6, y: 0.5 } } })).stored).toBeTruthy();
  await expect(marker("held-note")).toHaveCount(1);
  await marker(a).click();
  await card.getByTestId("thread-card-menu").click();
  await expect(card.getByTestId("thread-card-forward")).toHaveCount(0); // pi has it: no Forward to pi (Edit, Move pin, Delete stay)
  await card.getByTestId("thread-card-menu").click();
  await owner.keyboard.press("Escape");
  await marker("held-note").click();
  await expect(card).toHaveAttribute("data-id", "held-note");
  await card.getByTestId("thread-card-menu").click();
  await card.getByTestId("thread-card-forward").click();
  await expect(card).toHaveAttribute("data-for-pi", "true");
  await card.getByTestId("thread-card-menu").click();
  await expect(card.getByTestId("thread-card-forward")).toHaveCount(0); // pi has it now
  await card.getByTestId("thread-card-menu").click();
  await card.getByTestId("thread-resolve").click(); // done with it
  await expect(marker("held-note")).toHaveCount(0);

  // the panel narrows the frame: the page reflows, the marker keeps its place on the element (the pin is a fraction of its box)
  await openComments(owner);
  const { pin: pa } = (await roomHistory(owner, name)).find((m) => m.id === a).anchor;
  await expect.poll(async () => (await rel(F.getByTestId("heading"))).w).toBeLessThan(h1.w);
  const h1n = await rel(F.getByTestId("heading"));
  expect(h1n.w).toBeLessThan(h1.w);
  await expect.poll(async () => Math.abs(Math.round((await point(a)).x - h1n.x - pa.x * h1n.w))).toBe(0);
  near(await point(a), { x: h1n.x + pa.x * h1n.w, y: h1n.y + pa.y * h1n.h });

  // comment mode off: no markers, no card; a thread clicked in the panel turns it on and opens the same card at its marker
  await owner.getByTestId("comment-mode").click();
  await expect(markers).toHaveCount(0);
  await thread(owner, a).getByTestId("comment").click();
  await expect(owner.getByTestId("comment-mode")).toHaveAttribute("aria-pressed", "true");
  await expect(marker(a)).toHaveAttribute("data-highlight", "");
  await expect(card).toHaveAttribute("data-id", a);
  await expect(owner.getByTestId("comments")).toBeVisible(); // the panel stays the list
  await owner.waitForTimeout(300);
  await owner.screenshot({ path: `${EVIDENCE}/markers-sdk-thread-click.png` });

  // resolving from the card: the thread is resolved, its marker and the card go
  await marker(b).click();
  await expect(card).toHaveAttribute("data-id", b);
  await card.getByTestId("thread-resolve").click();
  await expect(thread(owner, b)).toHaveAttribute("data-resolved", "true");
  await expect(marker(b)).toHaveCount(0);
  await expect(card).toHaveCount(0);
  await expect(markers).toHaveCount(1);
  await owner.getByTestId("comments-toggle").click();

  // v2 puts 120 px above the heading: the open page switches live and the marker moves with the element
  await version("sdk v2", '<div style="height: 120px" />');
  await expect(owner.getByTestId("artifact-version")).toHaveText("v2");
  await expect(F.getByTestId("label")).toHaveText("sdk v2");
  const h2 = await rel(F.getByTestId("heading"));
  expect(Math.round(h2.y - h1.y)).toBe(120);
  await expect.poll(async () => { const p = await point(a).catch(() => null); return p && Math.round(p.y - h2.y); }).toBe(10);
  near(await point(a), { x: h2.x + 30, y: h2.y + 10 });
  await owner.screenshot({ path: `${EVIDENCE}/markers-sdk-v2-moved.png` });

  // v3 has no heading: no marker, the thread stays in the panel
  await version("sdk v3", "", false);
  await expect(owner.getByTestId("artifact-version")).toHaveText("v3");
  await expect(F.getByTestId("label")).toHaveText("sdk v3");
  await expect(markers).toHaveCount(0);
  await openComments(owner);
  await expect(thread(owner, a)).toBeVisible();
  expect(await owner.evaluate(() => window.__noReload)).toBe(true);
  await owner.waitForTimeout(300);
  await owner.screenshot({ path: `${EVIDENCE}/markers-sdk-v3-gone.png` });

  // v4 has the heading but hidden (the SDK answers hidden, as for "not found"): no marker; v5 shows it again: the marker is back
  await owner.getByTestId("comments-toggle").click();
  await version("sdk v4", "", "hidden");
  await expect(owner.getByTestId("artifact-version")).toHaveText("v4");
  await expect(F.getByTestId("heading")).toBeHidden();
  await owner.waitForTimeout(300);
  await expect(markers).toHaveCount(0);
  await version("sdk v5");
  await expect(owner.getByTestId("artifact-version")).toHaveText("v5");
  await expect(marker(a)).toHaveCount(1);
  const h5 = await rel(F.getByTestId("heading"));
  near(await point(a), { x: h5.x + 30, y: h5.y + 10 });
  await oc.close();
});

// Isolation: what the shell takes from the frame (untrusted page code) is checked strictly: comment.located (chunk 2) and, since
// chunk 3, span entries in it and comment.box. A forged frame (tests/fixtures/forged-frame) answers with one valid message of each
// kind (the controls) and many malformed ones; only the controls are drawn. It also shows the comment button asks for the selection.
test("frame messages are checked strictly: a forged frame's unknown ids, NaN, strings, extra fields, bad spans and boxes, and off-mode answers draw nothing", async ({ browser }) => {
  const name = uniq("forged");
  await publish(name, "tests/fixtures/forged-frame", "forged v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  const warnings = [];
  owner.on("console", (m) => m.type() === "warning" && /comment\.(located|box)/.test(m.text()) && warnings.push(m.text()));
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Forged frame");
  const anchor = (label) => ({ path: "main > p", sig: { v: 1, tag: "p" }, label, pin: { x: 0.5, y: 0.5 }, doc: { x: 1, y: 1 }, x: 0.1, y: 0.1 });
  const labels = ["good", "nan", "inf", "string", "extra", "hidden-extra", "hidden-string", "span-good", "span-mode", "span-zero", "span-extra", "span-rect-extra", "span-many",
    "region-good", "region-zero", "region-extra", "region-and-span"];
  for (const l of labels) expect((await rawSend(owner, name, { type: "comment", id: `t-${l}`, text: l, anchor: anchor(l) })).stored).toBeTruthy();
  expect((await rawSend(owner, name, { type: "comment", id: "t-plain", text: "no anchor" })).stored).toBeTruthy();
  await openComments(owner);
  await expect(owner.locator('[data-testid="thread"]')).toHaveCount(labels.length + 1);
  await owner.getByTestId("comments-toggle").click();

  // the comment button turns comment mode on and asks the frame for its selection (text-range comments, chunk 3)
  await owner.getByTestId("comment-mode").click();
  await expect(frame(owner).getByTestId("seen")).toContainText("comment.pickSelection");
  const markers = owner.getByTestId("comment-marker"), f = await owner.getByTestId("artifact-frame").boundingBox();
  const at = async (loc) => { const b = await loc.boundingBox(); return [Math.round(b.x - f.x), Math.round(b.y - f.y), Math.round(b.width), Math.round(b.height)]; };
  // the controls: the click marker, the span's marker and its two highlight rects, the live region box
  await expect(markers).toHaveCount(3);
  expect(await markers.evaluateAll((ms) => ms.map((m) => m.dataset.id))).toStrictEqual(["t-good", "t-span-good", "t-region-good"]);
  const [m] = [await markers.first().boundingBox()];
  expect([Math.round(m.x - f.x), Math.round(m.y + m.height - f.y)]).toStrictEqual([100, 120]); // the first entry, not the repeat
  const live = owner.getByTestId("comment-live-box");
  await expect(live).toHaveCount(1);
  expect(await at(live)).toStrictEqual([300, 200, 80, 40]);
  // a saved span shows only its marker; its highlight (the two rects) only while its thread is open (as in Claude)
  const hl = owner.getByTestId("comment-highlight");
  await expect(hl).toHaveCount(0);
  await owner.locator('[data-testid="comment-marker"][data-id="t-span-good"]').click();
  await expect(hl).toHaveCount(2);
  expect([await at(hl.nth(0)), await at(hl.nth(1))]).toStrictEqual([[380, 140, 60, 16], [380, 160, 30, 16]]);
  await expect(hl.first()).toHaveAttribute("data-id", "t-span-good");
  // a saved region: its box (from the SDK, E15) also only while its thread is open, no start dot
  const rbox = owner.getByTestId("comment-region-box");
  await expect(rbox).toHaveCount(0);
  await owner.locator('[data-testid="comment-marker"][data-id="t-region-good"]').click();
  await expect(hl).toHaveCount(0); // the span's thread is no longer the open one
  await expect(rbox).toHaveCount(1);
  expect(await at(rbox)).toStrictEqual([500, 300, 120, 90]);
  await owner.screenshot({ path: `${EVIDENCE}/markers-forged.png` });
  await expect(live).toHaveCount(0, { timeout: 5000 }); // the drag ended (box: null)

  await expect.poll(() => warnings.length).toBeGreaterThanOrEqual(25);
  const dropped = (what, id) => warnings.filter((w) => w.includes(what) && w.endsWith(` ${id}`)).length;
  expect({
    repeat: dropped("not asked about", "t-good"), unasked: dropped("not asked about", "t-plain"), unknown: dropped("not asked about", "nope"),
    nullEntry: warnings.filter((w) => w.includes("not asked about") && w.endsWith("undefined")).length,
    nan: dropped("malformed", "t-nan"), inf: dropped("malformed", "t-inf"), string: dropped("malformed", "t-string"), extra: dropped("malformed", "t-extra"),
    hiddenExtra: dropped("malformed", "t-hidden-extra"), hiddenString: dropped("malformed", "t-hidden-string"),
    notArray: warnings.filter((w) => w.includes("at must be an array")).length,
    spanMode: dropped("malformed", "t-span-mode"), spanZero: dropped("malformed", "t-span-zero"), spanExtra: dropped("malformed", "t-span-extra"),
    spanRectExtra: dropped("malformed", "t-span-rect-extra"), spanMany: dropped("malformed", "t-span-many"),
    regionZero: dropped("malformed", "t-region-zero"), regionExtra: dropped("malformed", "t-region-extra"), regionAndSpan: dropped("malformed", "t-region-and-span"),
    boxes: warnings.filter((w) => w.includes("comment.box dropped: malformed")).length,
  }).toStrictEqual({ repeat: 1, unasked: 1, unknown: 1, nullEntry: 1, nan: 1, inf: 1, string: 1, extra: 1, hiddenExtra: 1, hiddenString: 1, notArray: 1,
    spanMode: 1, spanZero: 1, spanExtra: 1, spanRectExtra: 1, spanMany: 1, regionZero: 1, regionExtra: 1, regionAndSpan: 1, boxes: 6 });

  // comment mode off: the frame answers anyway; nothing is drawn
  await owner.getByTestId("comment-mode").click();
  await expect.poll(() => warnings.filter((w) => w.includes("comment mode is off")).length).toBe(2); // the located and the box
  await expect(markers).toHaveCount(0);
  await expect(hl).toHaveCount(0);
  await expect(live).toHaveCount(0);
  await oc.close();
});

// Chunk 3 with the real SDK (ec-impl's text ranges and regions, merged 2026-12-08): a text range picked by dragging over text and one
// picked by the comment button with text already selected (comment.pickSelection), a region dragged around two cards with its live
// box, then markers: the span's highlight over its quote, found again after a republish that moves the text, and the region's marker;
// pi gets the quote ("Quoted text") and the region. Drawing as observed in Claude (DECISIONS C8).
test("text ranges and regions with the real SDK: pick by drag and by the comment button, live box, highlight found again, region marker, what pi gets", async ({ browser }) => {
  const name = uniq("ranges"), dir = path.join("test-results", "ranges-work", name);
  const version = (label, intro = "") => {
    fs.mkdirSync(path.join(ROOT, dir), { recursive: true });
    fs.writeFileSync(path.join(ROOT, dir, "manifest.json"), JSON.stringify({ title: "Ranges" }));
    fs.writeFileSync(path.join(ROOT, dir, "main.jsx"), `import { render } from "@solidjs/web";
render(() => (
  <main style="font: 16px/24px system-ui, sans-serif; padding: 24px">
    <h1>Notes</h1>
    <p data-testid="p1">${intro}Alpha paragraph with enough text to find again later</p>
    <p data-testid="p2">Bravo paragraph for the comment button</p>
    <div data-testid="cards" style="display: flex; gap: 24px; padding: 40px; width: 640px">
      <div data-testid="card1" style="flex: 1; border: 1px solid #ccc; padding: 16px"><h2>Option A</h2></div>
      <div data-testid="card2" style="flex: 1; border: 1px solid #ccc; padding: 16px"><h2>Option B</h2></div>
    </div>
    <p data-testid="label">{__LABEL__}</p>
  </main>
), document.getElementById("root"));
`);
    return publish(name, dir, label);
  };
  await version("ranges v1");
  const pi = await startBridge({ stateFile: path.join(ROOT, "test-results", `${name}.state.json`) });
  expect(await pi.follow(name)).toBe(`following ${name}`);
  const mcp = await mcpClient();
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const F = frame(owner), pin = owner.getByTestId("comment-pin");
  await expect(F.getByTestId("p1")).toBeVisible();
  await owner.evaluate(() => (window.__noReload = true));
  await expect.poll(() => pi.statuses.at(-1)).toMatch(/following/);
  const frameBox = () => owner.getByTestId("artifact-frame").boundingBox();
  const selection = () => F.locator("body").evaluate(() => getSelection().toString());
  // the client rects of a word in a test-id'd element, in page coordinates
  const wordRects = async (testid, word) => {
    const f = await frameBox();
    return (await F.getByTestId(testid).evaluate((el, w) => {
      const t = el.firstChild, i = t.data.indexOf(w), r = document.createRange();
      r.setStart(t, i); r.setEnd(t, i + w.length);
      return [...r.getClientRects()].map((x) => ({ x: x.left, y: x.top, w: x.width, h: x.height }));
    }, word)).map((r) => ({ ...r, x: r.x + f.x, y: r.y + f.y }));
  };
  const send = async (text) => {
    await pin.getByTestId("comment-pin-input").fill(text);
    await pin.getByTestId("comment-pin-send").click();
    const th = owner.locator('[data-testid="thread"]', { hasText: text });
    await expect(th).toHaveCount(1);
    return th.getAttribute("data-id");
  };
  const stored = async (id) => (await roomHistory(owner, name)).find((m) => m.id === id);

  // 1. a text range by dragging over "paragraph" in p1 (comment mode on): the composer shows the place and the quote, below the selection
  await owner.getByTestId("comment-mode").click();
  const [w] = await wordRects("p1", "paragraph");
  await owner.mouse.move(w.x + 1, w.y + w.h / 2);
  await owner.mouse.down();
  await owner.mouse.move(w.x + w.w / 2, w.y + w.h / 2, { steps: 4 });
  await owner.mouse.move(w.x + w.w - 1, w.y + w.h / 2, { steps: 4 });
  await owner.mouse.up();
  await expect(pin).toBeVisible();
  const quote1 = await selection();
  expect(quote1.length).toBeGreaterThan(5);
  await expect(pin.getByTestId("comment-pin-quote")).toHaveText(quote1);
  // the quote bar is a muted grey (the yellow stays on the page highlight), like Claude's (2026-12-08)
  expect(await pin.getByTestId("comment-pin-quote").evaluate((q) => getComputedStyle(q).borderLeftColor)).toBe("rgb(201, 197, 188)");
  await expect(pin.getByTestId("comment-pin-location")).toHaveText("Notes"); // the place only: the quote says the rest
  expect((await pin.boundingBox()).y).toBeGreaterThan(w.y + w.h - 2); // below the selection
  await expect(owner.getByTestId("comment-draft-marker")).toBeVisible();
  // while it is written, the picked text has the saved highlight (as in Claude): the frame locates the draft like a saved one
  const draftHl = owner.getByTestId("comment-draft-highlight");
  await expect(draftHl).toHaveCount(1);
  const [wq] = await wordRects("p1", quote1), dh = await draftHl.boundingBox();
  expect(Math.abs(dh.x - wq.x) <= 2 && Math.abs(dh.y - wq.y) <= 2 && Math.abs(dh.width - wq.w) <= 2, JSON.stringify({ dh, wq })).toBe(true);
  await owner.screenshot({ path: `${EVIDENCE}/ranges-sdk-composer.png` });
  const s1 = await send("say this more simply");
  await expect(draftHl).toHaveCount(0); // sent: the draft's highlight goes (the saved one comes with the markers)
  expect((await stored(s1)).anchor.span).toStrictEqual({ start: (await F.getByTestId("p1").textContent()).indexOf(quote1), quote: quote1 });

  // 2. text selected first (comment mode off), then the comment button: the frame answers comment.pickSelection with a range pick
  await F.getByTestId("p2").evaluate((el) => { const r = document.createRange(), t = el.firstChild, i = t.data.indexOf("comment button"); r.setStart(t, i); r.setEnd(t, i + 14); getSelection().removeAllRanges(); getSelection().addRange(r); });
  await owner.getByTestId("comment-mode").click();
  await expect(pin).toBeVisible();
  await expect(pin.getByTestId("comment-pin-quote")).toHaveText("comment button");
  await expect(draftHl).toHaveCount(1);
  // Escape closes the composer and its highlight; a new selection and the button bring both back (the same range again gives no
  // pick: the SDK's rule)
  await owner.keyboard.press("Escape");
  await expect(pin).toHaveCount(0);
  await expect(draftHl).toHaveCount(0);
  await owner.getByTestId("comment-mode").click(); // off
  await F.getByTestId("p2").evaluate((el) => { const r = document.createRange(), t = el.firstChild, i = t.data.indexOf("the comment button"); r.setStart(t, i); r.setEnd(t, i + 18); getSelection().removeAllRanges(); getSelection().addRange(r); });
  await owner.getByTestId("comment-mode").click(); // on: asks for the selection
  await expect(pin.getByTestId("comment-pin-quote")).toHaveText("the comment button");
  await expect(draftHl).toHaveCount(1);
  const s2 = await send("which button?");
  expect((await stored(s2)).anchor.span).toMatchObject({ quote: "the comment button" });

  // 3. a region: a drag from the cards' empty top-left padding to their bottom-right; the live box is drawn while it runs
  await owner.getByTestId("comment-mode").click();
  await expect(pin).toHaveCount(0); // no selection was waiting: no pick
  const cards = await F.getByTestId("cards").boundingBox();
  await owner.mouse.move(cards.x + 8, cards.y + 8);
  await owner.mouse.down();
  await owner.mouse.move(cards.x + cards.width / 2, cards.y + cards.height / 2, { steps: 5 });
  const live = owner.getByTestId("comment-live-box");
  await expect(live).toBeVisible();
  await expect(live).toHaveAttribute("data-corner", "nw"); // a drag down and to the right starts at the top-left
  await owner.mouse.move(cards.x + cards.width - 8, cards.y + cards.height - 8, { steps: 5 });
  const lb = await live.boundingBox();
  expect(Math.abs(lb.x - (cards.x + 8)) <= 2 && Math.abs(lb.y - (cards.y + 8)) <= 2, JSON.stringify({ lb, cards })).toBe(true);
  await owner.screenshot({ path: `${EVIDENCE}/ranges-sdk-live-box.png` });
  await owner.mouse.up();
  await expect(live).toHaveCount(0);
  await expect(pin).toBeVisible();
  await expect(pin.getByTestId("comment-pin-location")).toHaveText("Selected area");
  const regionLabel = await pin.getByTestId("comment-pin-region-label").textContent(); // the header line above it, as in Claude
  expect(await pin.getByTestId("comment-pin-region-label").evaluate((l) => { const c = getComputedStyle(l); return [c.color, c.fontWeight, c.fontSize]; }))
    .toStrictEqual(["rgb(111, 107, 99)", "400", "12px"]); // small and muted, not bold, like Claude's
  await expect(owner.getByTestId("comment-pin-region")).toBeVisible();
  await owner.screenshot({ path: `${EVIDENCE}/ranges-sdk-region-composer.png` });
  const r1 = await send("align these two");
  const ra = (await stored(r1)).anchor;
  expect(ra.corner).toBe("nw");
  expect(ra.region.kids).toStrictEqual([0, 1]); // both cards
  expect(regionLabel).toBe(ra.label); // the region's own label ("<place> · 2 elements")
  expect(ra.label).toMatch(/ · 2 elements$/);

  // 4. what pi got: the quotes and the region
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(3);
  expect(pi.messages[0].text).toContain(`Quoted text: "${quote1}"`);
  expect(pi.messages[1].text).toContain('Quoted text: "the comment button"');
  expect(pi.messages[2].text).toMatch(/Area: [\d.]+% to [\d.]+% across and [\d.]+% to [\d.]+% down the element's box, covering 2 of its child elements/);

  // 5. markers: saved ranges show only their markers (also on hover); a span's yellow lies over its quote only while its thread is open
  // (as observed in Claude, 2026-12-08); the region has a marker
  await openComments(owner); await owner.getByTestId("comments-toggle").click(); // closed: the frame keeps its width
  await owner.getByTestId("comment-mode").click();
  const hl = (id) => owner.locator(`[data-testid="comment-highlight"][data-id="${id}"]`), marker = (id) => owner.locator(`[data-testid="comment-marker"][data-id="${id}"]`);
  await expect(marker(s1)).toBeVisible();
  await expect(marker(r1)).toBeVisible();
  await marker(s1).hover();
  // hovering a marker shows its preview card (author, age, text; as in Claude), still no highlight; it goes when the pointer leaves
  const preview = owner.getByTestId("comment-preview");
  await expect(preview).toBeVisible();
  await expect(preview).toHaveAttribute("data-id", s1);
  await expect(preview).toContainText(OWNER_NAME);
  await expect(preview).toContainText("now");
  await expect(preview).toContainText("say this more simply");
  await owner.screenshot({ path: `${EVIDENCE}/ranges-sdk-hover-preview.png` });
  await owner.waitForTimeout(300);
  await expect(owner.getByTestId("comment-highlight")).toHaveCount(0);
  await expect(owner.getByTestId("comment-region-box")).toHaveCount(0);
  await owner.mouse.move(5, 790);
  await expect(preview).toHaveCount(0);
  await marker(s1).click(); // opens its thread, as a card at the marker with the quote as its header
  await expect(thread(owner, s1)).toHaveAttribute("data-highlight", "");
  await expect(owner.getByTestId("thread-card").getByTestId("thread-card-header")).toHaveText(quote1);
  await expect(hl(s1)).toHaveCount(1);
  await expect(hl(s2)).toHaveCount(0); // only the open thread's
  const near = (a, b) => Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2 && Math.abs(a.width - b.w) <= 2 && Math.abs(a.height - b.h) <= 2;
  let q1;
  await expect.poll(async () => { [q1] = await wordRects("p1", quote1); const b = await hl(s1).boundingBox().catch(() => null); return !!b && near(b, q1); }).toBe(true);
  await owner.waitForTimeout(300); // the panel's slide-in, for the screenshot
  await owner.screenshot({ path: `${EVIDENCE}/ranges-sdk-markers.png` });
  // the region's thread opened: its dashed box where it was drawn (the SDK re-finds it), and "Selected area" on the thread card
  await marker(r1).click();
  await expect(hl(s1)).toHaveCount(0);
  const rb = owner.locator(`[data-testid="comment-region-box"][data-id="${r1}"]`);
  await expect(rb).toBeVisible();
  await expect.poll(async () => { const [b, c] = [await rb.boundingBox(), await F.getByTestId("cards").boundingBox()]; return [b.x - c.x, b.y - c.y, c.x + c.width - (b.x + b.width), c.y + c.height - (b.y + b.height)].map((v) => Math.abs(Math.round(v) - 8) <= 2); }).toStrictEqual([true, true, true, true]);
  await expect(owner.getByTestId("thread-card")).toHaveAttribute("data-id", r1);
  await expect(owner.getByTestId("thread-card").getByTestId("thread-card-header")).toHaveText("Selected area");
  await owner.waitForTimeout(300);
  await owner.screenshot({ path: `${EVIDENCE}/ranges-sdk-region-open.png` });
  await marker(s1).click();
  await expect(rb).toHaveCount(0);
  await owner.getByTestId("thread-card").getByTestId("thread-card-close").click(); // closing the card closes the thread: the yellow goes
  await expect(owner.getByTestId("comment-highlight")).toHaveCount(0);
  await expect(marker(s1)).toBeVisible();
  await marker(s1).click(); // open again for the republish below
  await expect(hl(s1)).toHaveCount(1);

  // 6. v2 puts words before the quote: the open page switches live, the highlight follows the quote to its new place
  await version("ranges v2", "Some new words at the start. ");
  await expect(owner.getByTestId("artifact-version")).toHaveText("v2");
  await expect(F.getByTestId("p1")).toContainText("Some new words");
  const [q2] = await wordRects("p1", quote1);
  expect(q2.x).toBeGreaterThan(q1.x + 20); // the quote moved
  await expect.poll(async () => { const b = await hl(s1).boundingBox().catch(() => null); return !!b && near(b, q2); }).toBe(true);
  // the span's marker sits at the end of its quote (its bottom-left corner = the quote's top-right), here too
  const mk = await marker(s1).boundingBox();
  expect(Math.abs(mk.x - (q2.x + q2.w)) <= 2 && Math.abs(mk.y + mk.height - q2.y) <= 2, JSON.stringify({ mk, q2 })).toBe(true);
  await expect(marker(r1)).toBeVisible();
  expect(await owner.evaluate(() => window.__noReload)).toBe(true);
  await owner.screenshot({ path: `${EVIDENCE}/ranges-sdk-after-republish.png` });
  expect((await mcp.tool("get_comments", { name })).find((t) => t.id === s1).anchor).toMatchObject({ quote: quote1 });
  pi.stop();
  await mcp.close(); await oc.close();
});

// replies to pi (lead 99633fab, 2026-12-07: like Claude's per-comment choice to send it to Claude): The owner's reply in a thread pi has is new work for pi,
// delivered with the thread as context; unticked it stays away until forwarded; a guest's reply reaches pi only after the owner's forward
test("replies to pi: the owner's reply is new work with the thread as context; unticked it is not; a guest's only after the owner forwards it", async ({ browser }) => {
  const name = uniq("replies");
  await publish(name, "tests/fixtures/hello", "replies v1");
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const pi = await startBridge({ stateFile: path.join(ROOT, "test-results", `${name}.state.json`) });
  expect(await pi.follow(name)).toBe(`following ${name}`);
  const mcp = await mcpClient();
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  const guest = await inviteGuest(browser, name, "Gina Guest"), G = guest.page;
  await expect.poll(() => pi.statuses.at(-1)).toMatch(/following/);
  const settle = (ms) => new Promise((r) => setTimeout(r, ms));
  const row = (page, id, text) => thread(page, id).locator('[data-testid="reply-row"]', { hasText: text });
  const fenced = (kind, text) => new RegExp(`=== BEGIN ${kind} ([0-9a-f]{16}) ===\\n> ${text}\\n=== END ${kind} \\1 ===`);

  // 1. The owner's comment reaches pi; pi answers in the thread (no new work: pi's own reply)
  const a = await comment(owner, "make the heading blue");
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(1);
  await mcp.tool("reply_comment", { name, comment: a, text: "Made it blue in v2." });
  await expect(thread(owner, a).getByTestId("thread-working")).toHaveCount(0);

  // 2. The owner replies; "Send to agent" is on by default in a thread pi has: new work for pi, the thread as context
  await thread(owner, a).getByTestId("thread-replies-toggle").click();
  await expect(thread(owner, a).getByTestId("thread-reply-agent")).toBeChecked();
  await expect(thread(owner, a).getByTestId("thread-reply-input")).toHaveAttribute("placeholder", "What do you want to edit?"); // as in Claude
  await replyIn(owner, a, "darker please");
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(2);
  const m2 = pi.messages[1];
  expect(m2.opts).toEqual({ deliverAs: "followUp" });
  expect(m2.text).toContain("[Reply in a comment thread on an artifact, for pi]");
  expect(m2.text).toContain(`Comment thread: ${a}\n\nThe thread so far, for context. The comment was written by the owner, on v1:`);
  expect(m2.text).toMatch(fenced("ARTIFACT COMMENT", "make the heading blue"));
  expect(m2.text).toMatch(new RegExp(`Earlier replies in the thread:\\nReply by you \\(pi\\):\\n${fenced("REPLY", "Made it blue in v2\\.").source}`));
  expect(m2.text).toMatch(new RegExp(`The new reply is the request to you:\\nReply by the owner:\\n${fenced("REPLY", "darker please").source}`));
  expect(m2.text).toContain("Use resolve_comment only when the comment or a reply asks you to resolve it");
  await expect(row(owner, a, "darker please")).toHaveAttribute("data-for-pi", "true");
  await expect(row(owner, a, "darker please").getByTestId("reply-agent-chip")).toHaveText("@pi");
  await expect(thread(owner, a).getByTestId("thread-working")).toBeVisible(); // pi owes an answer again
  await mcp.tool("reply_comment", { name, comment: a, text: "Darker now." });
  await expect(thread(owner, a).getByTestId("thread-working")).toHaveCount(0);

  // 3. unticked: not pushed, not in get_comments; the owner forwards it later, then pi gets it
  await thread(owner, a).getByTestId("thread-reply-agent").uncheck();
  await expect(thread(owner, a).getByTestId("thread-reply-input")).toHaveAttribute("placeholder", "Add your comment");
  await replyIn(owner, a, "HELD: just a note");
  await expect(row(owner, a, "HELD: just a note")).toHaveAttribute("data-for-pi", "false");
  await settle(1500);
  expect(pi.messages.length).toBe(2);
  const piReplies = async () => (await mcp.tool("get_comments", { name })).find((t) => t.id === a).replies.map((r) => r.text);
  expect(await piReplies()).toStrictEqual(["Made it blue in v2.", "darker please", "Darker now."]);
  await owner.screenshot({ path: `${EVIDENCE}/replies-held.png` });
  await row(owner, a, "HELD: just a note").getByTestId("reply-forward").click();
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(3);
  expect(pi.messages[2].text).toMatch(new RegExp(`The new reply is the request to you:\\nReply by the owner \\(held back at first, forwarded to you later\\):\\n${fenced("REPLY", "HELD: just a note").source}`));
  await expect(row(owner, a, "HELD: just a note").getByTestId("reply-forward")).toHaveCount(0);

  // 4. a guest's reply: not pushed, not in get_comments, no box for the guest; the owner forwards it, then pi gets it
  await openComments(G);
  await thread(G, a).getByTestId("thread-replies-toggle").click();
  await expect(thread(G, a).getByTestId("thread-reply-agent")).toHaveCount(0);
  await expect(thread(G, a).getByTestId("thread-reply-input")).toHaveAttribute("placeholder", "Add your comment"); // a guest's words don't go to pi
  await replyIn(G, a, "GUEST: and bigger");
  await expect(row(owner, a, "GUEST: and bigger")).toHaveAttribute("data-for-pi", "false");
  await settle(1500);
  expect(pi.messages.length).toBe(3);
  expect(await piReplies()).not.toContain("GUEST: and bigger");
  await expect(row(G, a, "GUEST: and bigger").getByTestId("reply-forward")).toHaveCount(0); // only the owner forwards
  await row(owner, a, "GUEST: and bigger").getByTestId("reply-forward").click();
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(4);
  const guestId = (await roomHistory(owner, name)).find((m) => m.type === "reply" && m.text === "GUEST: and bigger").from;
  expect(pi.messages[3].text).toMatch(new RegExp(`The new reply is the request to you:\\nReply by a guest \\(${guestId}\\), forwarded to you by the owner:\\n${fenced("REPLY", "GUEST: and bigger").source}`));
  await expect(row(G, a, "GUEST: and bigger")).toHaveAttribute("data-for-pi", "true"); // the guest sees it went to pi
  await owner.screenshot({ path: `${EVIDENCE}/replies-forwarded.png` });

  // 5. the room's rules for replies (raw sockets)
  const g1 = await comment(G, "GUEST: a thread pi does not have");
  await replyIn(G, g1, "GUEST: a reply in it");
  const gr = (await roomHistory(owner, name)).find((m) => m.type === "reply" && m.text === "GUEST: a reply in it").id;
  const andys = (await roomHistory(owner, name)).find((m) => m.type === "reply" && m.text === "darker please").id;
  const rules = {
    guestKeepsFromPi: await rawSend(G, name, { type: "reply", comment: a, id: "r-g-forpi", text: "x", forPi: false }),
    guestForwardsReply: await rawSend(G, name, { type: "forward", comment: a, reply: "nope" }),
    forwardTwice: await rawSend(owner, name, { type: "forward", comment: a, reply: (await roomHistory(owner, name)).find((m) => m.text === "GUEST: and bigger").id }),
    forwardWhatPiHas: await rawSend(owner, name, { type: "forward", comment: a, reply: andys }),
    forwardInThreadPiLacks: await rawSend(owner, name, { type: "forward", comment: g1, reply: gr }),
    replyWithoutId: await rawSend(owner, name, { type: "reply", comment: a, text: "x" }),
    replyReusesId: await rawSend(owner, name, { type: "reply", comment: a, id: andys, text: "x" }),
  };
  expect(Object.fromEntries(Object.entries(rules).map(([k, r]) => [k, [r.closed, r.reason]]))).toStrictEqual({
    guestKeepsFromPi: [4003, "invalid message: comments: forPi is the owner's boolean"],
    guestForwardsReply: [4003, "invalid message: comments: only the owner forwards comments to pi"],
    forwardTwice: [4003, "invalid message: comments: already forwarded"],
    forwardWhatPiHas: [4003, "invalid message: comments: forward needs a reply pi does not have yet"],
    forwardInThreadPiLacks: [4003, "invalid message: comments: forward the comment first: pi does not have this thread"],
    replyWithoutId: [4003, "invalid message: comments: reply id must be new, 1-64 chars [A-Za-z0-9_-]"],
    replyReusesId: [4003, "invalid message: comments: reply id must be new, 1-64 chars [A-Za-z0-9_-]"],
  });
  await settle(500);
  expect(pi.messages.length).toBe(4); // the guest's thread and its reply stay away from pi

  // in a thread pi lacks, the owner's box is off ("Add your comment"); ticked, his reply hands pi the thread: one message, the guest's
  // comment with the owner's reply, not the guest's reply (still held)
  await openComments(owner);
  await thread(owner, g1).getByTestId("thread-replies-toggle").click();
  await expect(thread(owner, g1).getByTestId("thread-reply-agent")).not.toBeChecked();
  await expect(thread(owner, g1).getByTestId("thread-reply-input")).toHaveAttribute("placeholder", "Add your comment");
  await thread(owner, g1).getByTestId("thread-reply-agent").check();
  await expect(thread(owner, g1).getByTestId("thread-reply-input")).toHaveAttribute("placeholder", "What do you want to edit?");
  await replyIn(owner, g1, "pi, please handle this one");
  await expect(thread(owner, g1)).toHaveAttribute("data-for-pi", "true");
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(5);
  await settle(500);
  expect(pi.messages.length).toBe(5); // one message, not one for the forward and one for the reply
  expect(pi.messages[4].text).toContain(`Comment thread: ${g1}`);
  expect(pi.messages[4].text).toMatch(fenced("ARTIFACT COMMENT", "GUEST: a thread pi does not have"));
  expect(pi.messages[4].text).toMatch(new RegExp(`Replies so far in the thread, for context:\\nReply by the owner:\\n${fenced("REPLY", "pi, please handle this one").source}`));
  expect(pi.messages[4].text).not.toContain("GUEST: a reply in it");

  // 6. a reply in a resolved thread still asks pi (someone asked pi something)
  await thread(owner, a).getByTestId("thread-resolve").click();
  await expect(thread(owner, a)).toHaveAttribute("data-resolved", "true");
  await settle(500);
  expect(pi.messages.length).toBe(5); // resolving is no work for pi
  expect((await rawSend(owner, name, { type: "reply", comment: a, id: "r-after", text: "one more fix please" })).stored).toBeTruthy();
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(6);
  expect(pi.messages[5].text).toContain(`Comment thread: ${a} (resolved)`);
  expect(pi.messages[5].text).toMatch(fenced("REPLY", "one more fix please"));

  note("replies.json", { artifact: name, rules, messagesToPi: pi.messages.map((m) => m.text) });
  pi.stop();
  await mcp.close(); await Promise.all([oc.close(), guest.ctx.close()]);
});

// Review findings 3-5 (the first element-comments review).
// Finding 3: a reply to pi in a thread that was resolved while no pi session followed the page was skipped on the first delivery, and
// the bridge's cursor moved past it.
test("finding 3: a reply to pi made after a resolve, while pi was offline, arrives on the first delivery", async ({ browser }) => {
  const name = uniq("offline-resolved");
  await publish(name, "tests/fixtures/hello", "offline v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  // pi is offline: The owner's comment, its resolve, then a reply to pi asking for more
  const stored = (r) => expect(r.stored, JSON.stringify(r)).toBeTruthy();
  stored(await rawSend(owner, name, { type: "comment", id: "c-old", text: "make it blue" }));
  stored(await rawSend(owner, name, { type: "reply", comment: "c-old", id: "r-before", text: "before the resolve" }));
  stored(await rawSend(owner, name, { type: "resolve", comment: "c-old" }));
  stored(await rawSend(owner, name, { type: "reply", comment: "c-old", id: "r-after", text: "one more thing: make it bold" }));
  stored(await rawSend(owner, name, { type: "comment", id: "c-done", text: "done before pi came" }));
  stored(await rawSend(owner, name, { type: "resolve", comment: "c-done" }));
  // a pi session follows the page now: one message, the reply as the request with the resolved thread as context; nothing for c-done
  const pi = await startBridge({ stateFile: path.join(ROOT, "test-results", `${name}.state.json`) });
  expect(await pi.follow(name)).toBe(`following ${name}`);
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(1);
  await new Promise((r) => setTimeout(r, 1000));
  expect(pi.messages.length).toBe(1);
  const m = pi.messages[0].text;
  expect(m).toContain("Comment thread: c-old (resolved)");
  expect(m).toMatch(/The new reply is the request to you:\nReply by the owner:\n=== BEGIN REPLY ([0-9a-f]{16}) ===\n> one more thing: make it bold\n=== END REPLY \1 ===/);
  expect(m).toMatch(/Earlier replies in the thread:\nReply by the owner:\n=== BEGIN REPLY [0-9a-f]{16} ===\n> before the resolve/); // context, not a request
  expect(m).not.toContain("done before pi came");
  // the next reply arrives as before
  stored(await rawSend(owner, name, { type: "reply", comment: "c-old", id: "r-next", text: "and italic" }));
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(2);
  expect(pi.messages[1].text).toContain("> and italic");
  pi.stop();
  await oc.close();
});

// Finding 4: a resolve by someone else destroyed the unsent reply another person was typing (the row moved between two lists).
test("finding 4: an unsent reply draft survives someone else resolving the thread", async ({ browser }) => {
  const name = uniq("draft-resolve");
  await publish(name, "tests/fixtures/hello", "draft v1");
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const guest = await inviteGuest(browser, name, "Gina Guest"), G = guest.page;
  const a = await comment(owner, "tighten the intro");
  await openComments(G);
  await thread(G, a).getByTestId("thread-replies-toggle").click();
  await thread(G, a).getByTestId("thread-reply-input").fill("My unsent reply draft");
  await thread(owner, a).getByTestId("thread-resolve").click(); // someone else resolves it
  await expect(thread(G, a)).toHaveAttribute("data-resolved", "true");
  await expect(thread(G, a)).toBeHidden(); // folded away ("Show resolved" is off)
  await G.getByTestId("comments-filter").click();
  await G.getByTestId("comments-show-resolved").click();
  await G.keyboard.press("Escape");
  await expect(thread(G, a).getByTestId("thread-reply-input")).toHaveValue("My unsent reply draft");
  await expect(thread(G, a).getByTestId("thread-replies")).toBeVisible(); // still expanded
  await Promise.all([oc.close(), guest.ctx.close()]);
});

// Finding 5: the fields took more than the room accepts, and a refused write vanished in a silent reconnect.
test(`finding 5: every comment field stops at MAX_TEXT (${MAX_TEXT}); a refused write shows why and keeps the text`, async ({ browser }) => {
  const name = uniq("overlong");
  await publish(name, "tests/fixtures/hello", "overlong v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  const a = await comment(owner, "a thread to reply in");
  await thread(owner, a).getByTestId("thread-replies-toggle").click();
  const long = "x".repeat(MAX_TEXT + 1);
  // the limit, from the one constant: the panel, the reply and the pin composer take at most MAX_TEXT characters
  const fields = { panel: owner.getByTestId("comment-input"), reply: thread(owner, a).getByTestId("thread-reply-input") };
  for (const [k, f] of Object.entries(fields)) { await f.fill(long); expect(await f.inputValue(), k).toHaveLength(MAX_TEXT); await f.fill(""); }
  await owner.getByTestId("comment-mode").click();
  await frame(owner).getByTestId("heading").click();
  await owner.getByTestId("comment-pin-input").fill(long);
  expect(await owner.getByTestId("comment-pin-input").inputValue()).toHaveLength(MAX_TEXT);
  await owner.keyboard.press("Escape");
  await owner.getByTestId("comment-mode").click();
  // a write the room refuses (here: a client without the limit) shows the reason and keeps the text, for a reply and a comment
  const before = (await roomHistory(owner, name)).length;
  const reply = thread(owner, a).getByTestId("thread-reply-input");
  await reply.evaluate((t) => t.removeAttribute("maxlength"));
  await reply.fill(long);
  await thread(owner, a).getByTestId("thread-reply-send").click();
  await expect(thread(owner, a).getByTestId("thread-reply-error")).toHaveText(`Not sent: text must be 1-${MAX_TEXT} chars`);
  expect(await reply.inputValue()).toHaveLength(MAX_TEXT + 1);
  const panel = owner.getByTestId("comment-input");
  await panel.evaluate((t) => t.removeAttribute("maxlength"));
  await panel.fill(long);
  await owner.getByTestId("comment-send").click();
  await expect(owner.getByTestId("comment-error")).toHaveText(`Not sent: text must be 1-${MAX_TEXT} chars`);
  expect(await panel.inputValue()).toHaveLength(MAX_TEXT + 1);
  await owner.screenshot({ path: `${EVIDENCE}/finding5-refused.png` });
  expect((await roomHistory(owner, name)).length).toBe(before); // nothing stored
  // after the reconnect a valid reply goes through, clears the field and the error
  await reply.fill("short and fine");
  await thread(owner, a).getByTestId("thread-reply-send").click();
  await expect(thread(owner, a).getByTestId("thread-reply")).toHaveText(`${OWNER_NAME} short and fine`);
  await expect(reply).toHaveValue("");
  await expect(thread(owner, a).getByTestId("thread-reply-error")).toHaveCount(0);
  await oc.close();
});

// Second review, M1-M4. The transport between the shell and the comments room
// is controlled with Playwright's routeWebSocket (the review's probes did the same): frames from the server can be held, a frame from
// the page dropped or rewritten, and a connection cut. The room itself is the real one.
const controlComments = async (page) => {
  const c = { hold: false, held: [], sent: [], drop: () => false, rewrite: (m) => m, holdOut: false };
  await page.routeWebSocket(/\/api\/rooms\/[^/]+\/comments/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((raw) => {
      const m = JSON.parse(raw);
      c.sent.push(m);
      if (c.drop(m)) return ws.close({ code: 1001, reason: "network gone (test)" }); // this socket loses the frame and the connection
      if (c.holdOut) return; // still on the wire: never reaches the room if the connection closes meanwhile
      server.send(JSON.stringify(c.rewrite(m)));
    });
    server.onMessage((raw) => (c.hold ? c.held.push(() => ws.send(raw)) : ws.send(raw)));
    server.onClose((code, reason) => ws.close({ code, reason }));
  });
  c.release = () => { c.hold = false; for (const f of c.held.splice(0)) f(); };
  return c;
};

test("review 2 M1-M3: one submission per composer, a lost write keeps its text, a refused forward says so, refusals without a composer show", async ({ browser }) => {
  const name = uniq("review2");
  await publish(name, "tests/fixtures/hello", "review2 v1");
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const oc = await ownerContext(browser), owner = await oc.newPage();
  const net = await controlComments(owner);
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  const a = await comment(owner, "a thread for replies");
  await thread(owner, a).getByTestId("thread-replies-toggle").click();
  const input = thread(owner, a).getByTestId("thread-reply-input"), send = thread(owner, a).getByTestId("thread-reply-send");
  const replies = async (text) => (await roomHistory(owner, name)).filter((m) => m.type === "reply" && m.text === text);

  // M1: two presses while the first is in flight send once; the field is frozen until the room answers, then cleared
  net.hold = true;
  await input.fill("first");
  await send.evaluate((b) => { b.click(); b.click(); });
  await expect(input).toHaveJSProperty("readOnly", true);
  await expect(send).toBeDisabled();
  expect(net.sent.filter((m) => m.type === "reply" && m.text === "first")).toHaveLength(1);
  net.release();
  await expect(input).toHaveValue("");
  await expect(input).toHaveJSProperty("readOnly", false);
  expect(await replies("first")).toHaveLength(1);

  // M2, with the real trigger: a sharing change closes every comments socket (X1, 4012). A write that is still on the wire when that
  // happens never reaches the room: the next connection's history lacks it -> error, the text stays (the person sends again)
  const share = (mode) => ownerApi(`/api/artifacts/${name}/sharing`, { mode });
  net.holdOut = true;
  await input.fill("in flight while sharing changes");
  await send.click();
  await expect(input).toHaveJSProperty("readOnly", true);
  expect((await share("link")).status).toBe(200); // the owner changes sharing: the room closes the socket
  net.holdOut = false;
  await expect(thread(owner, a).getByTestId("thread-reply-error")).toHaveText("Not confirmed: it may not have been stored, or someone deleted it. Check before sending again.");
  await expect(input).toHaveValue("in flight while sharing changes");
  await expect(input).toHaveJSProperty("readOnly", false);
  expect(await replies("in flight while sharing changes")).toHaveLength(0);
  await owner.screenshot({ path: `${EVIDENCE}/review2-lost-write.png` });
  await send.click(); // the person sends again (no automatic resend)
  await expect(input).toHaveValue("");
  expect(await replies("in flight while sharing changes")).toHaveLength(1);
  // the natural race (no held frames): a reply sent just before a sharing change is either stored (field cleared) or kept with the
  // error; never silently gone
  await input.fill("racing the sharing change");
  await Promise.all([send.click(), share("invited")]);
  await expect.poll(async () => (await input.inputValue()) === "" || (await thread(owner, a).getByTestId("thread-reply-error").count()) === 1).toBe(true);
  const stored = (await replies("racing the sharing change")).length;
  if (stored) await expect(input).toHaveValue(""); else { await expect(input).toHaveValue("racing the sharing change"); await expect(thread(owner, a).getByTestId("thread-reply-error")).toBeVisible(); }

  // M3: a reply to pi in a thread pi lacks = the reply and the thread's forward; the forward refused -> "Reply saved; not sent to pi"
  const guest = await inviteGuest(browser, name, "Gina Guest");
  const g = await comment(guest.page, "a guest's thread");
  await expect(thread(owner, g)).toHaveCount(1);
  await thread(owner, g).getByTestId("thread-replies-toggle").click();
  await thread(owner, g).getByTestId("thread-reply-agent").check();
  net.rewrite = (m) => (m.type === "forward" && m.comment === g ? { ...m, comment: "no-such-thread" } : m);
  await thread(owner, g).getByTestId("thread-reply-input").fill("pi, take this one");
  await thread(owner, g).getByTestId("thread-reply-send").click();
  await expect(thread(owner, g).getByTestId("thread-reply-error")).toHaveText(/^Reply saved; not sent to pi/);
  await expect(thread(owner, g).getByTestId("thread-reply-input")).toHaveValue(""); // the reply is stored
  await expect(thread(owner, g)).toHaveAttribute("data-for-pi", "false");
  expect(await replies("pi, take this one")).toHaveLength(1);
  net.rewrite = (m) => m;
  await expect(thread(owner, g).getByTestId("comment-forward")).toBeVisible(); // the existing retry

  // a refused write without a composer (a standalone forward): one shared, visible room error
  net.rewrite = (m) => (m.type === "forward" ? { ...m, comment: "no-such-thread" } : m);
  await thread(owner, g).getByTestId("comment-forward").click();
  await expect(owner.getByTestId("comments-error")).toContainText("Not done: forward needs a comment pi does not have yet");
  await owner.screenshot({ path: `${EVIDENCE}/review2-room-error.png` });
  net.rewrite = (m) => m;
  await Promise.all([oc.close(), guest.ctx.close()]);
});

// M4: the owner explicitly forwards a thread that was already resolved: a new request for pi, delivered; a thread resolved after its
// original request is still skipped.
test("review 2 M4: forwarding a resolved thread is a new request for pi", async ({ browser }) => {
  const name = uniq("fwd-resolved");
  await publish(name, "tests/fixtures/hello", "m4 v1");
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const guest = await inviteGuest(browser, name, "Gina Guest");
  const stored = (r) => expect(r.stored, JSON.stringify(r)).toBeTruthy();
  stored(await rawSend(guest.page, name, { type: "comment", id: "g-old", text: "GUEST: make the footer smaller" }));
  stored(await rawSend(owner, name, { type: "resolve", comment: "g-old" }));
  stored(await rawSend(owner, name, await forwardOf(owner, name, "g-old"))); // after the resolve: a new request
  stored(await rawSend(owner, name, { type: "comment", id: "c-done", text: "done before pi came" }));
  stored(await rawSend(owner, name, { type: "resolve", comment: "c-done" })); // resolved after its request: skipped
  const pi = await startBridge({ stateFile: path.join(ROOT, "test-results", `${name}.state.json`) });
  expect(await pi.follow(name)).toBe(`following ${name}`);
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(1);
  await new Promise((r) => setTimeout(r, 1000));
  expect(pi.messages.length).toBe(1);
  expect(pi.messages[0].text).toContain("[Comment on an artifact, for pi]");
  expect(pi.messages[0].text).toContain("Comment thread: g-old (resolved)");
  expect(pi.messages[0].text).toContain("> GUEST: make the footer smaller");
  expect(pi.messages[0].text).not.toContain("done before pi came");
  pi.stop();
  await Promise.all([oc.close(), guest.ctx.close()]);
});

// The thread menu (2026-12-08, Claude parity; observed: Edit, Move pin, Delete thread; who may: the lead's rule). Edit and Move pin
// share one room message (edit: text or anchor), Delete is one more; the room checks who may.
test("thread menu: Edit, Move pin and Delete thread from the card and the panel, live for others, refused for those who may not", async ({ browser }) => {
  const name = uniq("menu");
  await publish(name, "tests/fixtures/hello", "menu v1");
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const F = frame(owner), card = owner.getByTestId("thread-card"), marker = (id) => owner.locator(`[data-testid="comment-marker"][data-id="${id}"]`);
  await expect(F.getByTestId("heading")).toHaveText("Hello World");
  const guest = await inviteGuest(browser, name, "Gina Guest"), G = guest.page;
  // the owner's pinned comment on the heading
  await owner.getByTestId("comment-mode").click();
  await F.getByTestId("heading").click({ position: { x: 20, y: 10 } });
  await owner.getByTestId("comment-pin-input").fill("make it red");
  await owner.getByTestId("comment-pin-send").click();
  const a = await owner.locator('[data-testid="thread"]', { hasText: "make it red" }).getAttribute("data-id");

  // Edit (his own comment): the text in a field with Cancel and Save; everyone sees the new text, marked edited
  await owner.getByTestId("comment-mode").click();
  await marker(a).click();
  await card.getByTestId("thread-card-menu").click();
  await card.getByTestId("thread-menu-edit").click();
  await expect(card.getByTestId("thread-edit-input")).toHaveValue("make it red");
  await card.getByTestId("thread-edit-input").fill("make it blue");
  await owner.screenshot({ path: `${EVIDENCE}/menu-edit.png` });
  await card.getByTestId("thread-edit-save").click();
  await expect(card.getByTestId("comment")).toHaveText("@pi make it blue (edited)");
  await openComments(G);
  await expect(thread(G, a).getByTestId("comment")).toContainText("make it blue");
  // a guest may not edit the owner's comment; she edits her own reply
  expect(await rawSend(G, name, { type: "edit", comment: a, text: "hijacked" })).toMatchObject({ closed: 4003, reason: "invalid message: comments: only its author edits a comment or reply" });
  await replyIn(G, a, "a typo heer");
  await thread(G, a).getByTestId("reply-edit").click();
  await thread(G, a).getByTestId("thread-edit-input").fill("a typo here");
  await thread(G, a).getByTestId("thread-edit-save").click();
  await expect(thread(G, a).getByTestId("thread-reply")).toHaveText("Gina Guest a typo here (edited)");
  await expect(card.getByTestId("thread-reply")).toHaveText("Gina Guest a typo here (edited)"); // live in the owner's card
  await expect(card.getByTestId("reply-edit")).toHaveCount(0); // not his reply

  // Move pin: a bar; Escape cancels; then a click on the label is the new spot
  await card.getByTestId("thread-card-menu").click();
  await card.getByTestId("thread-menu-move").click();
  await expect(owner.getByTestId("move-bar")).toHaveText(/Click a new spot/);
  await owner.keyboard.press("Escape");
  await expect(owner.getByTestId("move-bar")).toHaveCount(0);
  await marker(a).click();
  await card.getByTestId("thread-card-menu").click();
  await card.getByTestId("thread-menu-move").click();
  await owner.screenshot({ path: `${EVIDENCE}/menu-move-bar.png` });
  await F.getByTestId("label").click({ position: { x: 5, y: 5 } });
  await owner.getByTestId("comment-pin-move").click(); // the pick proposes, "Move here" stores (review 3 M1)
  await expect(owner.getByTestId("move-bar")).toHaveCount(0);
  await expect.poll(async () => (await roomHistory(owner, name)).filter((m) => m.type === "edit" && m.anchor).map((m) => m.anchor.sig?.tag)).toStrictEqual(["p"]);
  const [mk, lb] = [await marker(a).boundingBox(), await F.getByTestId("label").boundingBox()];
  expect(Math.abs(mk.x - (lb.x + 5)) <= 3 && Math.abs(mk.y + mk.height - (lb.y + 5)) <= 3, JSON.stringify({ mk, lb })).toBe(true); // the marker moved
  await expect(card).toHaveAttribute("data-id", a); // its card opens at the new spot
  expect(await rawSend(G, name, { type: "edit", comment: a, anchor: (await roomHistory(owner, name)).find((m) => m.id === a).anchor })).toMatchObject({ closed: 4003, reason: "invalid message: comments: only the thread's author or the owner moves its pin" });

  // Delete thread: asks first; gone for everyone. A guest may not delete the owner's thread; the owner may delete hers (from the panel)
  const g = await comment(G, "a guest's thread");
  expect(await rawSend(G, name, { type: "delete", comment: a })).toMatchObject({ closed: 4003, reason: "invalid message: comments: only the thread's author or the owner deletes it" });
  await openComments(owner);
  await thread(owner, g).getByTestId("thread-card-menu").click();
  await expect(thread(owner, g).getByTestId("thread-menu-edit")).toHaveCount(0); // not his: no Edit
  await thread(owner, g).getByTestId("thread-menu-delete").click();
  await expect(thread(owner, g).getByTestId("thread-delete-confirm")).toBeVisible();
  await owner.screenshot({ path: `${EVIDENCE}/menu-delete-confirm.png` });
  await thread(owner, g).getByTestId("thread-delete-yes").click();
  await expect(thread(owner, g)).toHaveCount(0);
  await expect(thread(G, g)).toHaveCount(0);
  expect(await rawSend(G, name, { type: "reply", comment: g, id: "r-late", text: "too late" })).toMatchObject({ closed: 4003, reason: `invalid message: comments: no comment ${g}` });
  // the card's thread too: The owner deletes his own from the card; its marker and card go
  await marker(a).click();
  await card.getByTestId("thread-card-menu").click();
  await card.getByTestId("thread-menu-delete").click();
  await card.getByTestId("thread-delete-yes").click();
  await expect(card).toHaveCount(0);
  await expect(marker(a)).toHaveCount(0);
  await expect(thread(G, a)).toHaveCount(0);
  await Promise.all([oc.close(), guest.ctx.close()]);
});

// pi and the thread menu: one "thread changed" notice on the reply path for an edit and a moved pin, and "deleted: stop working on it"
// for a deleted thread; nothing for threads pi never had. Replayed while pi was offline.
test("thread menu and pi: edits, a moved pin and a deleted thread reach pi as notices", async ({ browser }) => {
  const name = uniq("menu-pi");
  await publish(name, "tests/fixtures/hello", "menu pi v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  const stored = (r) => expect(r.stored, JSON.stringify(r)).toBeTruthy();
  const anchor = (path, label) => ({ path, sig: { v: 1, tag: path.split(" ").pop().replace(/:.*/, "") }, label, pin: { x: 0.5, y: 0.5 }, doc: { x: 1, y: 1 }, x: 0.1, y: 0.1 });
  for (const [id, text] of [["t-edit", "make it red"], ["t-move", "bigger"], ["t-del", "remove the footer"]])
    stored(await rawSend(owner, name, { type: "comment", id, text, anchor: anchor("main > h1", "Hello World") }));
  stored(await rawSend(owner, name, { type: "comment", id: "t-held", text: "a note", forPi: false }));
  const stateFile = path.join(ROOT, "test-results", `${name}.state.json`);
  const pi = await startBridge({ stateFile });
  expect(await pi.follow(name)).toBe(`following ${name}`);
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(1); // the three threads
  pi.stop();
  // while pi is offline: an edit, a moved pin, a deletion, and a deletion of a thread pi never had
  stored(await rawSend(owner, name, { type: "edit", comment: "t-edit", text: "make it blue" }));
  stored(await rawSend(owner, name, { type: "edit", comment: "t-move", anchor: anchor("main > p", "Hello World › text \"menu pi v1\"") }));
  stored(await rawSend(owner, name, { type: "delete", comment: "t-del" }));
  stored(await rawSend(owner, name, { type: "delete", comment: "t-held" }));
  const back = await startBridge({ entries: pi.entries, stateFile });
  await expect.poll(() => back.messages.length, { timeout: 5000 }).toBe(1);
  const m = back.messages[0].text;
  expect(m).toMatch(/\[A comment thread on an artifact changed, for pi\]\n[^\n]*\nComment thread: t-edit\n[\s\S]*The thread changed; the request is the thread as it is now:\n\nNew text of the comment:\n=== BEGIN ARTIFACT COMMENT ([0-9a-f]{16}) ===\n> make it blue\n=== END ARTIFACT COMMENT \1 ===/);
  expect(m).toMatch(/Comment thread: t-move\n[\s\S]*New location:\n<salon-place from="the page">\nPlace: Hello World › text &quot;menu pi v1&quot;\nTag: p\nCSS path: main &gt; p\n<\/salon-place>/);
  expect(m).toContain("[A comment thread on an artifact was deleted, for pi]");
  expect(m).toMatch(/Comment thread: t-del\n\nDeleted: stop working on it/);
  expect(m).not.toContain("t-held"); // pi never had it
  const mcp = await mcpClient();
  expect((await mcp.tool("get_comments", { name, status: "all" })).map((t) => t.id).sort()).toStrictEqual(["t-edit", "t-move"]); // the deleted one is gone
  await expect(mcp.tool("reply_comment", { name, comment: "t-del", text: "x" })).rejects.toThrow("no comment t-del visible to pi");
  // a deletion alone: the notice ends at "stop", without the how-to-work trailer ("make the change …") of messages with work in them
  stored(await rawSend(owner, name, { type: "delete", comment: "t-move" }));
  await expect.poll(() => back.messages.length, { timeout: 5000 }).toBe(2);
  expect(back.messages[1].text).toMatch(/Comment thread: t-move\n\nDeleted: stop working on it\. Don't reply to it; it is gone for everyone\.$/);
  back.stop();
  await mcp.close(); await oc.close();
});

// Review 3: the shell's findings H2, M1-M4, L1, one test each.
// The dictation tests (H2, L1) moved to tests/dictation.spec.mjs.
const pinOnHeading = async (page, text) => {
  await page.getByTestId("comment-mode").click();
  await frame(page).getByTestId("heading").click({ position: { x: 20, y: 10 } });
  await page.getByTestId("comment-pin-input").fill(text);
  await page.getByTestId("comment-pin-send").click();
  await expect(page.getByTestId("comment-pin")).toHaveCount(0);
  return page.locator('[data-testid="thread"]', { hasText: text }).getAttribute("data-id");
};
const scrollFrame = (page, y) => frame(page).getByTestId("heading").evaluate((h, y) => { document.body.style.minHeight = "400vh"; window.scrollTo(0, y === "down" ? innerHeight : 0); }, y);

test("review 3 M1: a Move pin pick only proposes the spot in the composer; Move here stores it, Escape stores nothing", async ({ browser }) => {
  const name = uniq("r3-m1");
  await publish(name, "tests/fixtures/hello", "r3 m1 v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const F = frame(owner), pin = owner.getByTestId("comment-pin"), card = owner.getByTestId("thread-card");
  await expect(F.getByTestId("heading")).toHaveText("Hello World");
  const a = await pinOnHeading(owner, "make it red");
  const edits = async () => (await roomHistory(owner, name)).filter((m) => m.type === "edit");
  const move = async () => {
    await owner.locator(`[data-testid="comment-marker"][data-id="${a}"]`).click();
    await card.getByTestId("thread-card-menu").click();
    await card.getByTestId("thread-menu-move").click();
    await F.getByTestId("label").click({ position: { x: 5, y: 5 } });
  };
  await owner.getByTestId("comment-mode").click();
  await move();
  // the pick shows the spot and waits for the person: no comment field, a "Move here" button, nothing stored
  await expect(pin.getByTestId("comment-pin-location")).toBeVisible();
  await expect(pin.getByTestId("comment-pin-input")).toHaveCount(0);
  await expect(pin.getByTestId("comment-pin-move")).toHaveText("Move here");
  await expect(pin.getByTestId("comment-pin-move")).toBeFocused();
  await owner.screenshot({ path: `${EVIDENCE}/menu-move-here.png` });
  await owner.waitForTimeout(500);
  expect(await edits()).toHaveLength(0);
  // Escape: the move ends, nothing stored
  await owner.keyboard.press("Escape");
  await expect(pin).toHaveCount(0);
  await expect(owner.getByTestId("move-bar")).toHaveCount(0);
  expect(await edits()).toHaveLength(0);
  // Move here: stored, the bar goes, the card opens at the new spot
  await move();
  await pin.getByTestId("comment-pin-move").click();
  await expect(owner.getByTestId("move-bar")).toHaveCount(0);
  await expect(card).toHaveAttribute("data-id", a);
  expect((await edits()).map((m) => m.anchor.sig.tag)).toStrictEqual(["p"]);
  await oc.close();
});

test("review 3 M2: replies stored without an id (before replies had ids) are read-only; editing the comment edits only the comment", async ({ browser }) => {
  const name = uniq("r3-m2");
  await publish(name, "tests/fixtures/hello", "r3 m2 v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  // the room as main stored it: pi's reply has no id (11c777f reply_comment); the shell's socket gets that history
  await owner.routeWebSocket(/\/comments$/, (ws) => ws.send(JSON.stringify({ type: "history", messages: [
    { type: "comment", id: "legacy", text: "Question", from: "owner", ts: 1, seq: 1 },
    { type: "reply", comment: "legacy", text: "Earlier answer", from: "agent", ts: 2, seq: 2 },
    { type: "reply", comment: "legacy", text: "My old note", from: "owner", ts: 3, seq: 3 },
  ] })));
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  await openComments(owner);
  const t = thread(owner, "legacy");
  await t.getByTestId("thread-replies-toggle").click();
  await expect(t.getByTestId("thread-reply")).toHaveText(["pi Earlier answer", `${OWNER_NAME} My old note`]);
  await expect(t.getByTestId("thread-edit-input")).toHaveCount(0); // nothing is being edited
  await expect(t.getByTestId("reply-edit")).toHaveCount(0); // his own id-less reply: read-only
  await t.getByTestId("thread-card-menu").click();
  await t.getByTestId("thread-menu-edit").click();
  await expect(t.getByTestId("thread-edit-input")).toHaveCount(1);
  await expect(t.getByTestId("thread-edit-input")).toHaveValue("Question");
  await expect(t.getByTestId("thread-reply")).toHaveCount(2);
  await oc.close();
});

test("review 3 M3: an edit keeps its draft while others write, closes only on its echo, and a lost save stays open with the error", async ({ browser }) => {
  const name = uniq("r3-m3");
  await publish(name, "tests/fixtures/hello", "r3 m3 v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  // the transport drops the first edit (the connection closes as it leaves), as in the review's probe; everything else passes through
  let dropped = false;
  await owner.routeWebSocket(/\/comments$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => { if (!dropped && JSON.parse(m).type === "edit") { dropped = true; ws.close({ code: 1001, reason: "dropped" }); } else server.send(m); });
    server.onMessage((m) => ws.send(m));
  });
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  const post = async (m) => expect((await rawSend(owner, name, m)).stored).toBeTruthy();
  await post({ type: "comment", id: "t", text: "original" });
  await post({ type: "reply", comment: "t", id: "r", text: "original reply" });
  await openComments(owner);
  const t = thread(owner, "t"), field = t.getByTestId("thread-edit-input");
  await t.getByTestId("thread-replies-toggle").click();
  await t.getByTestId("reply-edit").click();
  await field.fill("unsaved reply revision");
  // someone else writes: the open editor keeps the draft
  await post({ type: "comment", id: "other", text: "Another topic" });
  await expect(thread(owner, "other")).toBeVisible();
  await expect(field).toHaveValue("unsaved reply revision");
  // the save is lost on the way: after the reconnect the editor is still open, with the text and the error
  await field.fill("saved revision");
  await t.getByTestId("thread-edit-save").click();
  await expect(t.getByTestId("thread-edit-error")).toHaveText("Not confirmed: it may not have been stored, or someone deleted it. Check before sending again.");
  await expect(field).toHaveValue("saved revision");
  expect((await roomHistory(owner, name)).filter((m) => m.type === "edit")).toHaveLength(0);
  // saved again: it closes on the echo
  await t.getByTestId("thread-edit-save").click();
  await expect(field).toHaveCount(0);
  await expect(t.getByTestId("thread-reply")).toHaveText(`${OWNER_NAME} saved revision (edited)`);
  await oc.close();
});

test("review 3 M4: an unsent reply in a thread card survives its marker scrolling out of view and back", async ({ browser }) => {
  const name = uniq("r3-m4");
  await publish(name, "tests/fixtures/hello", "r3 m4 v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  const a = await pinOnHeading(owner, "a note");
  const card = owner.getByTestId("thread-card");
  await owner.getByTestId("comment-mode").click();
  await owner.locator(`[data-testid="comment-marker"][data-id="${a}"]`).click();
  await card.getByTestId("thread-reply-input").fill("unsent note");
  await scrollFrame(owner, "down");
  await expect(card).toBeHidden();
  await scrollFrame(owner, "up");
  await expect(card).toBeVisible();
  await expect(card.getByTestId("thread-reply-input")).toHaveValue("unsent note");
  await oc.close();
});

// Review 4: the shell's M1 and L1 (M2 is wording, checked in the review 2 and review 3 M3 tests).
test("review 4 M1: a lost edit is not confirmed by an older identical edit (A, B, C, then B again)", async ({ browser }) => {
  const name = uniq("r4-m1");
  await publish(name, "tests/fixtures/hello", "r4 m1 v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  // the transport drops the third edit (B again; the connection closes as it leaves), as in the review's probe
  let edits = 0;
  await owner.routeWebSocket(/\/comments$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => { if (JSON.parse(m).type === "edit" && ++edits === 3) ws.close({ code: 1001, reason: "dropped" }); else server.send(m); });
    server.onMessage((m) => ws.send(m));
  });
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  expect((await rawSend(owner, name, { type: "comment", id: "t", text: "A" })).stored).toBeTruthy();
  await openComments(owner);
  const t = thread(owner, "t"), field = t.getByTestId("thread-edit-input");
  const editTo = async (text) => {
    await t.getByTestId("thread-card-menu").click();
    await t.getByTestId("thread-menu-edit").click();
    await field.fill(text);
    await t.getByTestId("thread-edit-save").click();
  };
  for (const text of ["B", "C"]) { await editTo(text); await expect(field).toHaveCount(0); }
  await expect(t.getByTestId("comment")).toContainText("C (edited)");
  await editTo("B"); // lost on the way; the room holds B (older) and C
  await expect(t.getByTestId("thread-edit-error")).toHaveText("Not confirmed: it may not have been stored, or someone deleted it. Check before sending again.");
  await expect(field).toHaveValue("B");
  expect((await roomHistory(owner, name)).filter((m) => m.type === "edit").map((m) => m.text)).toStrictEqual(["B", "C"]);
  await oc.close();
});
