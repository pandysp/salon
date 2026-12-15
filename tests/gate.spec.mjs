// The comments room and pi's gate across edits, deletes and
// deploys: review 3 findings H1 (a guest's edit clears the forward), H3 (the bridge refuses an item shape it does not read), M5 (ids
// unique across the whole log), M6 (a new connection gets nothing of a deleted thread) and L2 (one latest change per target).
// DECISIONS X4-X8; controls in tests/negative-controls.sh.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test, expect } from "@playwright/test";
import { rawSend, roomHistory, forwardOf } from "./support/comments-room.mjs";
import { APP, ROOT, uniq, publish, ownerApi, ownerContext, inviteGuest, frame, openComments, note } from "./support/env.mjs";
import { mcpClient, startBridge } from "./support/pi-harness.mjs";
import { agentItems } from "../src/worker/comments.js";

const stored = (r) => expect(r.stored, JSON.stringify(r)).toBeTruthy();
const anchor = (path, label) => ({ path, sig: { v: 1, tag: path.split(" ").pop() }, label, pin: { x: 0.5, y: 0.5 }, doc: { x: 1, y: 1 }, x: 0.1, y: 0.1 });
const thread = (page, id) => page.locator(`[data-testid="thread"][data-id="${id}"]`);

test("H1: a guest's edit or move of a forwarded comment or reply clears its forward; pi gets it again only when the owner forwards again", async ({ browser }) => {
  const name = uniq("h1-gate"), r = {}, stateFile = path.join(ROOT, "test-results", `${name}.state.json`);
  await publish(name, "tests/fixtures/hello", "gate v1");
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const pi = await startBridge({ stateFile });
  expect(await pi.follow(name)).toBe(`following ${name}`);
  const mcp = await mcpClient(), piSees = async () => (await mcp.tool("get_comments", { name, status: "all" })).find((t) => t.id === "g1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  const guest = await inviteGuest(browser, name, "Gina Guest"), G = guest.page;
  await openComments(owner);
  const row = thread(owner, "g1");
  // pi hears the next owner comment: when it arrives, everything stored before it has been through the gate
  let n = 0; const sentinel = async () => { stored(await rawSend(owner, name, { type: "comment", id: `s${++n}`, text: `sentinel ${n}` })); await expect.poll(() => pi.messages.at(-1)?.text ?? "").toContain(`sentinel ${n}`); return pi.messages.at(-1).text; };

  // the guest's comment and reply, each forwarded once by the owner
  stored(await rawSend(G, name, { type: "comment", id: "g1", text: "make it red", anchor: anchor("main > h1", "Hello World") }));
  stored(await rawSend(G, name, { type: "reply", comment: "g1", id: "g1r", text: "and bold" }));
  await row.getByTestId("comment-forward").click();
  await expect.poll(() => pi.messages.length).toBe(1);
  stored(await rawSend(owner, name, await forwardOf(owner, name, "g1", "g1r")));
  await expect.poll(() => pi.messages.length).toBe(2);
  await row.getByTestId("thread-replies-toggle").click();
  const reply = row.locator('[data-testid="reply-row"]');
  await expect(row.getByTestId("comment-forward")).toHaveCount(0);
  await expect(reply.getByTestId("reply-forward")).toHaveCount(0);

  // the guest edits the reply: the reply leaves pi (its forward is cleared), the owner's Forward shows again on it
  stored(await rawSend(G, name, { type: "edit", comment: "g1", reply: "g1r", text: "and italic" }));
  r.afterReplyEdit = await sentinel();
  expect(r.afterReplyEdit).not.toContain("italic");
  expect((await piSees()).replies.map((x) => x.text)).toEqual([]);
  await expect(reply.getByTestId("reply-forward")).toBeVisible();
  await reply.getByTestId("reply-forward").click();
  await expect.poll(() => pi.messages.length).toBe(n + 3);
  r.replyForward = pi.messages.at(-1).text;
  expect(r.replyForward).toMatch(/The new reply is the request to you:\nReply by a guest \(g:[^)]+\), forwarded to you by the owner:\n=== BEGIN REPLY ([0-9a-f]{16}) ===\n> and italic\n/);

  // the guest edits the comment and moves its pin: the thread leaves pi until the owner forwards it again
  stored(await rawSend(G, name, { type: "edit", comment: "g1", text: "make it green" }));
  stored(await rawSend(G, name, { type: "edit", comment: "g1", anchor: anchor("main > p", "Hello World › text") }));
  stored(await rawSend(G, name, { type: "edit", comment: "g1", text: "make it dark green" }));
  r.afterGuestEdits = await sentinel();
  expect(r.afterGuestEdits).not.toMatch(/green|main &gt; p/);
  r.piSeesBefore = await piSees();
  expect(r.piSeesBefore).toBeUndefined();
  await expect(row.getByTestId("comment")).toContainText("make it dark green");
  await expect(row.getByTestId("comment-forward")).toBeVisible();
  await row.getByTestId("comment-forward").click();
  await expect.poll(() => pi.messages.length).toBe(n + 4);
  r.reForward = pi.messages.at(-1).text;
  expect(r.reForward).toContain("[Comment on an artifact, for pi]");
  expect(r.reForward).toMatch(/=== BEGIN ARTIFACT COMMENT ([0-9a-f]{16}) ===\n> make it dark green\n/);
  expect(r.reForward).toMatch(/CSS path: main &gt; p/);
  expect((await piSees()).text).toBe("make it dark green");
  await expect(row.getByTestId("comment-forward")).toHaveCount(0);
  // a forward of an item pi has is refused, as before
  expect((await rawSend(owner, name, { type: "forward", comment: "g1" })).reason).toMatch(/already forwarded/);

  // the owner's own edits still go straight to pi; L2: edits made while pi is offline come as one change per target, the latest
  stored(await rawSend(owner, name, { type: "comment", id: "o1", text: "owner text" }));
  await expect.poll(() => pi.messages.at(-1).text).toContain("owner text");
  stored(await rawSend(owner, name, { type: "edit", comment: "o1", text: "owner text, edited" }));
  await expect.poll(() => pi.messages.at(-1).text).toMatch(/New text of the comment:\n=== BEGIN ARTIFACT COMMENT ([0-9a-f]{16}) ===\n> owner text, edited\n/);
  pi.stop();
  for (const text of ["owner text, edit 2", "owner text, edit 3"]) stored(await rawSend(owner, name, { type: "edit", comment: "o1", text }));
  const back = await startBridge({ entries: pi.entries, stateFile });
  await expect.poll(() => back.messages.length).toBe(1);
  r.offlineEdits = back.messages[0].text;
  expect(r.offlineEdits.match(/New text of the comment:/g)).toHaveLength(1);
  expect(r.offlineEdits).toMatch(/New text of the comment:\n=== BEGIN ARTIFACT COMMENT ([0-9a-f]{16}) ===\n> owner text, edit 3\n/);
  back.stop();
  note("gate-H1.json", r);
  await mcp.close(); await guest.ctx.close(); await oc.close();
});

test("M5 and M6: a deleted thread's id stays used; a new connection gets nothing of it (no text, pin, replies, revisions or delete event)", async ({ browser }) => {
  const name = uniq("m6-gate"), r = {};
  await publish(name, "tests/fixtures/hello", "gate v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  stored(await rawSend(owner, name, { type: "comment", id: "gone", text: "SECRET-ROOT", anchor: anchor("main > h1", "SECRET-LABEL") }));
  stored(await rawSend(owner, name, { type: "reply", comment: "gone", id: "gone-r", text: "SECRET-REPLY" }));
  stored(await rawSend(owner, name, { type: "edit", comment: "gone", text: "SECRET-REVISION" }));
  stored(await rawSend(owner, name, { type: "comment", id: "kept", text: "still here" }));
  stored(await rawSend(owner, name, { type: "delete", comment: "gone" }));
  // M5: the id of a deleted thread can't be used again (it would make a thread nobody can reply to)
  r.reuse = await rawSend(owner, name, { type: "comment", id: "gone", text: "again" });
  expect(r.reuse.reason).toMatch(/comment id must be new/);
  // M6: a new connection's history: nothing of the deleted thread
  const h = await roomHistory(owner, name);
  r.history = h.map(({ seq, ts, from, ...m }) => m);
  expect(r.history).toEqual([{ type: "comment", id: "kept", text: "still here" }]);
  expect(JSON.stringify(h)).not.toMatch(/SECRET/);
  // the panel of a fresh page shows the live thread only
  const fresh = await oc.newPage(); await fresh.goto(`${APP}/v/${name}`); await openComments(fresh);
  await expect(fresh.getByTestId("thread")).toHaveCount(1);
  note("gate-M5-M6.json", r);
  await oc.close();
});

// ---- H3: the worker and the bridge deploy separately (review 3 H3, DECISIONS X5) ----
// The bridge is fed frames through a stand-in WebSocket; main's (11c777f) frames come from main's gate.
class FakeSocket { static last = null; constructor(url) { FakeSocket.last = this; this.url = url; } close() {} send() {} }
const frameTo = (msg) => FakeSocket.last.onmessage({ data: JSON.stringify(msg) });

test("H3: the bridge refuses main's item shape loudly (an error in the session, nothing delivered, the cursor not moved), and reads its own", async () => {
  const realSocket = globalThis.WebSocket; globalThis.WebSocket = FakeSocket;
  try {
    const stateFile = path.join(ROOT, "test-results", `${uniq("h3")}.state.json`), cursor = () => fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};
    const pi = await startBridge({ entries: [{ type: "custom", id: "0", customType: "artifact-follow", data: { name: "demo" } }], stateFile });
    const mainGate = await import("data:text/javascript;base64," + Buffer.from(execFileSync("git", ["show", "11c777f:src/worker/comments.js"], { cwd: ROOT })).toString("base64"));
    const log = [{ type: "comment", id: "c1", text: "make it red", from: "owner" }, { type: "reply", comment: "c1", text: "an owner reply", from: "owner" }].map((m, i) => ({ ts: 0, ...m, seq: i + 1 }));
    const fromMain = { type: "history", messages: mainGate.agentItems(log) };
    frameTo(fromMain); frameTo(fromMain);
    expect(pi.messages).toEqual([]);
    expect(pi.notices).toEqual([{ kind: "error", text: expect.stringMatching(/artifacts: demo: the platform sent comments in a shape this artifact-bridge does not read[\s\S]*Nothing was delivered or marked as delivered: reload this pi session/) }]);
    expect(cursor()).toEqual({});
    // the same room from this worker: delivered, the cursor moves
    frameTo({ type: "history", messages: agentItems(log) });
    expect(pi.messages).toHaveLength(1);
    expect(pi.messages[0].text).toMatch(/Comment thread: c1\n[\s\S]*make it red/);
    expect(Object.values(cursor())[0]).toEqual({ demo: 2 });
    pi.stop();
  } finally { globalThis.WebSocket = realSocket; }
});

// ---- review 4: H1 a forward approves only what the owner saw; M3 a deletion reaches pi for every
// thread pi had; M4 the bridge refuses change kinds it does not know. DECISIONS X9-X11 ----

test("review 4 H1: a guest edit stored before the owner's forward arrives is not approved: the forward is refused visibly, pi gets nothing", async ({ browser }) => {
  const name = uniq("r4-h1"), r = {};
  await publish(name, "tests/fixtures/hello", "gate v1");
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const pi = await startBridge({ stateFile: path.join(ROOT, "test-results", `${name}.state.json`) });
  expect(await pi.follow(name)).toBe(`following ${name}`);
  const mcp = await mcpClient();
  const oc = await ownerContext(browser), owner = await oc.newPage();
  // the owner's view can lag: frames from the room to his page are held while `hold` is on (the room is the real one)
  const c = { hold: false, held: [] };
  await owner.routeWebSocket(/\/api\/rooms\/[^/]+\/comments/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => (c.hold ? c.held.push(m) : ws.send(m)));
    server.onClose((code, reason) => ws.close({ code, reason }));
  });
  await owner.goto(`${APP}/v/${name}`);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  const guest = await inviteGuest(browser, name, "Gina Guest"), G = guest.page;
  await openComments(owner);
  const row = thread(owner, "g1");
  stored(await rawSend(G, name, { type: "comment", id: "g1", text: "make it red" }));
  await expect(row.getByTestId("comment")).toContainText("make it red");
  // the guest edits while the owner still sees "make it red"; then the owner presses Forward on what he sees
  c.hold = true;
  stored(await rawSend(G, name, { type: "edit", comment: "g1", text: "make it green" }));
  await row.getByTestId("comment-forward").click();
  await expect(owner.getByTestId("comments-error")).toContainText("it changed since you looked");
  c.hold = false; c.held = [];
  r.error = await owner.getByTestId("comments-error").textContent();
  // nothing reached pi: no forward stored, the thread not in pi's view; an owner comment after it is the only delivery
  stored(await rawSend(owner, name, { type: "comment", id: "s1", text: "sentinel" }));
  await expect.poll(() => pi.messages.at(-1)?.text ?? "").toContain("sentinel");
  r.piMessages = pi.messages.map((m) => m.text.split("\n").slice(0, 3).join(" | "));
  expect(pi.messages.map((m) => m.text).join("\n")).not.toMatch(/make it (red|green)/);
  expect((await mcp.tool("get_comments", { name, status: "all" })).map((t) => t.id)).toEqual(["s1"]);
  expect((await roomHistory(owner, name)).filter((m) => m.type === "forward")).toEqual([]);
  // the owner reviews again (his page now shows the edit) and forwards: pi gets what he saw
  await expect(row.getByTestId("comment")).toContainText("make it green");
  await row.getByTestId("comment-forward").click();
  await expect.poll(() => pi.messages.at(-1).text).toMatch(/=== BEGIN ARTIFACT COMMENT ([0-9a-f]{16}) ===\n> make it green\n/);
  note("gate-r4-H1.json", r);
  pi.stop(); await mcp.close(); await guest.ctx.close(); await oc.close();
});

test("review 4 M3: deleting a thread pi had tells pi to stop, also after a guest edit cleared its forward; a thread pi never had stays silent", async ({ browser }) => {
  const name = uniq("r4-m3");
  await publish(name, "tests/fixtures/hello", "gate v1");
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const pi = await startBridge({ stateFile: path.join(ROOT, "test-results", `${name}.state.json`) });
  expect(await pi.follow(name)).toBe(`following ${name}`);
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const guest = await inviteGuest(browser, name, "Gina Guest"), G = guest.page;
  stored(await rawSend(G, name, { type: "comment", id: "had", text: "make it red" }));
  stored(await rawSend(G, name, { type: "comment", id: "never", text: "a note nobody forwarded" }));
  stored(await rawSend(owner, name, await forwardOf(owner, name, "had")));
  await expect.poll(() => pi.messages.length).toBe(1);
  stored(await rawSend(G, name, { type: "edit", comment: "had", text: "make it green" })); // clears the forward (X4)
  stored(await rawSend(owner, name, { type: "delete", comment: "had" }));
  stored(await rawSend(owner, name, { type: "delete", comment: "never" }));
  stored(await rawSend(owner, name, { type: "comment", id: "s1", text: "sentinel" }));
  await expect.poll(() => pi.messages.map((m) => m.text).join("\n")).toContain("sentinel");
  const all = pi.messages.slice(1).map((m) => m.text).join("\n");
  expect(all).toMatch(/Comment thread: had\n\nDeleted: stop working on it/);
  expect(all).not.toContain("never");
  pi.stop(); await guest.ctx.close(); await oc.close();
});

test("review 4 M4: the bridge refuses a change kind it does not know (an error, nothing delivered, the cursor unchanged)", async () => {
  const realSocket = globalThis.WebSocket; globalThis.WebSocket = FakeSocket;
  try {
    const stateFile = path.join(ROOT, "test-results", `${uniq("r4-m4")}.state.json`), cursor = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const pi = await startBridge({ entries: [{ type: "custom", id: "0", customType: "artifact-follow", data: { name: "demo" } }], stateFile });
    const item = { id: "c1", text: "make it red", from: "owner", version: null, anchor: null, openedSeq: 1, seq: 1, forwarded: false, resolved: false, replies: [], changes: [] };
    frameTo({ type: "history", messages: [item] });
    expect(pi.messages).toHaveLength(1);
    frameTo({ type: "history", messages: [{ ...item, seq: 2, changes: [{ kind: "title", seq: 2 }] }] }); // a kind from some later worker
    expect(pi.messages).toHaveLength(1);
    expect(pi.notices).toEqual([{ kind: "error", text: expect.stringMatching(/a shape this artifact-bridge does not read/) }]);
    expect(Object.values(cursor())[0]).toEqual({ demo: 1 });
    // a known kind with a missing field, and an anchor field of the wrong type: refused too
    frameTo({ type: "history", messages: [{ ...item, seq: 2, changes: [{ kind: "reply", seq: 2 }] }] });
    frameTo({ type: "history", messages: [{ ...item, seq: 2, anchor: { path: "main", label: 7 }, changes: [{ kind: "anchor", seq: 2 }] }] });
    expect(pi.messages).toHaveLength(1);
    expect(Object.values(cursor())[0]).toEqual({ demo: 1 });
    // the same change in a known kind: delivered
    frameTo({ type: "history", messages: [{ ...item, text: "make it blue", seq: 2, changes: [{ kind: "text", seq: 2 }] }] });
    expect(pi.messages).toHaveLength(2);
    expect(pi.messages[1].text).toMatch(/New text of the comment:\n=== BEGIN ARTIFACT COMMENT ([0-9a-f]{16}) ===\n> make it blue\n/);
    expect(Object.values(cursor())[0]).toEqual({ demo: 2 });
    pi.stop();
  } finally { globalThis.WebSocket = realSocket; }
});

// ---- review 5: findings 1-3. DECISIONS X12 ----

test("review 5 finding 1: a thread pi got, re-forwarded and deleted while pi was offline, still gets one stop notice", async ({ browser }) => {
  const name = uniq("r5-f1"), stateFile = path.join(ROOT, "test-results", `${name}.state.json`);
  await publish(name, "tests/fixtures/hello", "gate v1");
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const guest = await inviteGuest(browser, name, "Gina Guest"), G = guest.page;
  const pi = await startBridge({ stateFile });
  expect(await pi.follow(name)).toBe(`following ${name}`);
  stored(await rawSend(G, name, { type: "comment", id: "t", text: "make it red" }));
  stored(await rawSend(owner, name, await forwardOf(owner, name, "t")));
  await expect.poll(() => pi.messages.length).toBe(1);
  pi.stop();
  // offline: the guest edits (the forward is cleared), the owner approves the new text, then deletes the thread
  stored(await rawSend(G, name, { type: "edit", comment: "t", text: "make it green" }));
  stored(await rawSend(owner, name, await forwardOf(owner, name, "t")));
  stored(await rawSend(owner, name, { type: "delete", comment: "t" }));
  const back = await startBridge({ entries: pi.entries, stateFile });
  await expect.poll(() => back.messages.length).toBe(1);
  expect(back.messages[0].text).toMatch(/Comment thread: t\n\nDeleted: stop working on it/);
  back.stop(); await guest.ctx.close(); await oc.close();
});

test("review 5 finding 2: a reply sent to pi whose forward is lost says 'Reply saved; not sent to pi', even when the thread was forwarded before", async ({ browser }) => {
  const name = uniq("r5-f2");
  await publish(name, "tests/fixtures/hello", "gate v1");
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const oc = await ownerContext(browser), owner = await oc.newPage(), other = await oc.newPage();
  // the owner's page loses its next outgoing forward (the connection drops with it); the room is the real one
  const c = { drop: false, lost: false };
  await owner.routeWebSocket(/\/api\/rooms\/[^/]+\/comments/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => { if (c.drop && JSON.parse(m).type === "forward") { c.drop = false; c.lost = true; ws.close({ code: 1001, reason: "network gone (test)" }); } else server.send(m); });
    server.onMessage((m) => ws.send(m));
    server.onClose((code, reason) => ws.close({ code, reason }));
  });
  await Promise.all([owner.goto(`${APP}/v/${name}`), other.goto(`${APP}/v/${name}`)]);
  const guest = await inviteGuest(browser, name, "Gina Guest"), G = guest.page;
  await openComments(owner);
  // a thread forwarded once, then edited by its guest author (the forward is cleared, X4)
  stored(await rawSend(G, name, { type: "comment", id: "t", text: "make it red" }));
  stored(await rawSend(other, name, await forwardOf(other, name, "t")));
  stored(await rawSend(G, name, { type: "edit", comment: "t", text: "make it green" }));
  const row = thread(owner, "t");
  await expect(row.getByTestId("comment")).toContainText("make it green");
  await row.getByTestId("thread-replies-toggle").click();
  await row.getByTestId("thread-reply-agent").check();
  await row.getByTestId("thread-reply-input").fill("please do this");
  c.drop = true;
  await row.getByTestId("thread-reply-send").click();
  await expect(row.getByTestId("thread-reply-error")).toHaveText("Reply saved; not sent to pi");
  expect(c.lost).toBe(true);
  expect((await roomHistory(other, name)).map((m) => m.type)).toEqual(["comment", "forward", "edit", "reply"]);
  await expect(row).toHaveAttribute("data-for-pi", "false");
  await guest.ctx.close(); await oc.close();
});

test("review 5 finding 3: the bridge refuses a deleted flag that is not a boolean (an error, no stop notice, the cursor unchanged)", async () => {
  const realSocket = globalThis.WebSocket; globalThis.WebSocket = FakeSocket;
  try {
    const stateFile = path.join(ROOT, "test-results", `${uniq("r5-f3")}.state.json`), cursor = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const pi = await startBridge({ entries: [{ type: "custom", id: "0", customType: "artifact-follow", data: { name: "demo" } }], stateFile });
    const item = { id: "c1", text: "make it red", from: "owner", version: null, anchor: null, openedSeq: 1, seq: 1, forwarded: false, resolved: false, replies: [], changes: [] };
    frameTo({ type: "history", messages: [item] });
    expect(pi.messages).toHaveLength(1);
    frameTo({ type: "history", messages: [{ ...item, text: "make it blue", seq: 2, changes: [{ kind: "text", seq: 2 }], deleted: "false" }] });
    expect(pi.messages).toHaveLength(1);
    expect(pi.notices).toEqual([{ kind: "error", text: expect.stringMatching(/a shape this artifact-bridge does not read/) }]);
    expect(Object.values(cursor())[0]).toEqual({ demo: 1 });
    pi.stop();
  } finally { globalThis.WebSocket = realSocket; }
});
