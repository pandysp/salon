// Access boundaries from the second element-comments review
// (findings H1 and H2): a sharing change must end what an open page could still do, and a tool result must reach only
// the frame that asked for it. DECISIONS.md X1, X2; controls in tests/negative-controls.sh.
import { test, expect } from "@playwright/test";
import { APP, uniq, publish, bundle, ownerApi, ownerContext, inviteGuest, openComments, note } from "./support/env.mjs";
import { rawSend, roomHistory } from "./support/comments-room.mjs";

const comment = async (page, text) => { await page.getByTestId("comment-input").fill(text); await page.getByTestId("comment-send").click(); };
// version v's tool frame (tests/fixtures/tool-frame) once it has its port; the content URL names the version (<artifact>~<v>~…)
const frameOf = async (page, name, v) => {
  const f = () => page.frames().find((x) => x.url().includes(`${name}~${v}~`));
  await expect.poll(() => f()?.evaluate(() => document.body.dataset.ready ?? null).catch(() => null)).toBe("1");
  return f();
};
// hold the responses to the next n matching requests on this page: the platform has answered all (fetched) before the page gets any (release)
async function hold(page, pattern) {
  const h = { n: 0, bodies: [], fetched: null, release: Promise.withResolvers() };
  h.next = (n) => { h.n = n; h.fetched = Promise.withResolvers(); };
  await page.route(pattern, async (route) => {
    const res = await route.fetch();
    if (h.n === 0) return route.fulfill({ response: res });
    h.bodies.push(await res.json());
    if (--h.n === 0) h.fetched.resolve();
    await h.release.promise;
    await route.fulfill({ response: res });
  });
  return h;
}
// the panel's comment texts, without the "@pi" chip on threads pi has
const shown = (page) => page.getByTestId("comment").evaluateAll((ns) => ns.map((n) => n.textContent.replace(/^@pi /, "")));

test("H1: making a page private ends an invited guest's open comments sockets: no new comments reach them, their writes are not stored; the owner keeps access", async ({ browser }) => {
  const name = uniq("h1"), r = {};
  await publish(name, "tests/fixtures/hello", "v1");
  await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "invited" });
  const guest = await inviteGuest(browser, name, "Gina"), g = guest.page;
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  await openComments(g); await openComments(owner);
  // besides the shell's own socket, a raw one the guest opened while invited (what a guest could keep open by hand)
  await g.evaluate((n) => new Promise((ok) => {
    const ws = new WebSocket(`wss://${location.host}/api/rooms/${n}/comments`);
    window.raw = { ws, texts: [], closed: null };
    ws.onmessage = (e) => { const m = JSON.parse(e.data); window.raw.texts.push(...(m.type === "history" ? m.messages : [m]).map((x) => x.text)); };
    ws.onclose = (e) => (window.raw.closed = e.code);
    ws.onopen = ok;
  }), name);
  // control: while invited, the owner's comment reaches both of the guest's sockets live
  await comment(owner, "before private");
  await expect.poll(() => shown(g)).toEqual(["before private"]);
  await expect.poll(() => g.evaluate(() => window.raw.texts)).toContain("before private");

  expect((await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "private" })).status).toBe(200);
  // the owner keeps access: a socket he opens now writes (his shell's own socket is being reconnected, so a raw one: a write handed to
  // a socket the server is closing is lost, review 2 M2), and his panel shows it once it is back
  r.ownerAfter = (await rawSend(owner, name, { type: "comment", id: "o-after", text: "after private" })).stored?.from;
  await expect.poll(() => shown(owner)).toEqual(["before private", "after private"]);
  // the guest writes on both sockets it had open
  await g.evaluate(() => window.raw.ws.send(JSON.stringify({ type: "comment", id: "g-raw", text: "guest raw after private" })));
  await comment(g, "guest panel after private");
  await owner.waitForTimeout(500);
  await rawSend(owner, name, { type: "comment", id: "o-sentinel", text: "sentinel" }); // after the guest's writes: shown = theirs handled
  await expect.poll(() => shown(owner)).toContain("sentinel");
  await g.waitForTimeout(1000); // a broadcast still on its way would land in this time

  r.guestPanel = await shown(g);
  r.guestRawSocket = { texts: await g.evaluate(() => window.raw.texts), closed: await g.evaluate(() => window.raw.closed) };
  r.stored = (await roomHistory(owner, name)).filter((m) => m.type === "comment").map((m) => `${m.from}: ${m.text}`);
  note("access-H1.json", r);
  expect(r.ownerAfter).toBe("owner");
  expect(r.guestPanel).toEqual(["before private"]);
  expect(r.guestRawSocket.texts).toEqual(["before private"]);
  expect(r.stored).toEqual(["owner: before private", "owner: after private", "owner: sentinel"]);
  expect(await shown(owner)).toEqual(["before private", "after private", "sentinel"]);
  await guest.ctx.close(); await oc.close();
});

test("H2: tool results that arrive after a republish never reach the new version's frame, nor does a connect prompt; the frame that asked gets its results", async ({ browser }) => {
  const name = uniq("h2"), r = {};
  // v1 (tests/fixtures/tool-frame): the owner query uptime (the owner's data) and a viewer tool on a server the owner has not connected
  const v1 = await bundle("tests/fixtures/tool-frame", "v1");
  const tools = [...v1.manifest.tools, { name: "list_my_items", server: "items", binding: "viewer", access: "read" }];
  expect((await ownerApi(`/api/artifacts/${name}/versions`, { ...v1, manifest: { ...v1.manifest, tools } })).status).toBe(200);
  const oc = await ownerContext(browser), owner = await oc.newPage();
  const held = await hold(owner, "**/api/tools/**");
  await owner.goto(`${APP}/v/${name}`);
  await owner.getByTestId("consent-allow").click();
  await expect(owner.getByTestId("consent")).toHaveCount(0);
  const a = await frameOf(owner, name, 1);
  // controls: undelayed calls reach the frame that asked, and "not connected" brings the connect prompt
  await a.evaluate(() => { window.callTool(1, "uptime"); window.callTool(2, "list_my_items"); });
  await expect.poll(() => a.evaluate(() => window.results.toSorted((x, y) => x.id - y.id))).toEqual([{ id: 1, ok: true }, { id: 2, ok: false }]);
  await expect(owner.getByTestId("connect-needed")).toBeVisible();
  await owner.reload(); // the prompt goes away; the yes for v1 is stored
  const a2 = await frameOf(owner, name, 1);
  await expect(owner.getByTestId("connect-needed")).toHaveCount(0);

  // the same two calls again; the platform answers while v1 is current, the shell gets the answers only after v2 is mounted
  held.next(2);
  await a2.evaluate(() => { window.callTool(3, "uptime"); window.callTool(4, "list_my_items"); });
  await held.fetched.promise;
  r.heldAnswers = held.bodies.map((b) => (b.ok ? "ok" : b.error)).sort(); // the owner's data, and "not connected"
  const v2 = await bundle("tests/fixtures/tool-frame", "v2"); // no tools
  expect((await ownerApi(`/api/artifacts/${name}/versions`, { ...v2, manifest: { ...v2.manifest, tools: [] } })).status).toBe(200);
  const b = await frameOf(owner, name, 2);
  let finished = 0; owner.on("requestfinished", (q) => q.url().includes("/api/tools/") && finished++);
  held.release.resolve();
  await expect.poll(() => finished).toBe(2);
  await owner.waitForTimeout(500); // the shell acts on an answer right after its fetch resolves
  r.v2Results = await b.evaluate(() => window.results);
  r.connectPrompt = await owner.getByTestId("connect-needed").count();
  note("access-H2.json", r);
  expect(r).toEqual({ heldAnswers: ["not_connected", "ok"], v2Results: [], connectPrompt: 0 });
  await oc.close();
});

test("H2: a consent answered for one version does not answer the next one, and the old version's waiting call never starts", async ({ browser }) => {
  const name = uniq("h2c"), r = {};
  const pub = async (label) => { // the tool frame with a viewer tool: each viewer's consent per version first
    const b = await bundle("tests/fixtures/tool-frame", label);
    const tools = [{ name: "list_my_items", server: "items", binding: "viewer", access: "read" }];
    expect((await ownerApi(`/api/artifacts/${name}/versions`, { ...b, manifest: { ...b.manifest, tools } })).status).toBe(200);
  };
  await pub("v1");
  const oc = await ownerContext(browser), owner = await oc.newPage(), toolCalls = [];
  owner.on("request", (q) => q.url().includes("/api/tools/") && toolCalls.push(q.url()));
  const held = await hold(owner, "**/api/consent/**");
  await owner.goto(`${APP}/v/${name}`);
  const a = await frameOf(owner, name, 1);
  await expect(owner.getByTestId("consent")).toContainText("(v1)");
  await a.evaluate(() => window.callTool(3, "list_my_items")); // waits for the answer
  // Allow on v1's dialog; the platform stores the yes for v1, and the shell hears it only after v2 is mounted
  held.next(1);
  await owner.getByTestId("consent-allow").click();
  await held.fetched.promise;
  await pub("v2");
  const b = await frameOf(owner, name, 2);
  await expect(owner.getByTestId("consent")).toContainText("(v2)");
  const done = owner.waitForEvent("requestfinished", (q) => q.url().includes("/api/consent/"));
  held.release.resolve();
  await done;
  await b.evaluate(() => window.callTool(5, "list_my_items")); // v2's own call waits for v2's dialog
  await owner.waitForTimeout(500);
  r.storedForV1 = held.bodies[0];
  r.v2Dialog = await owner.getByTestId("consent").isVisible();
  r.toolCalls = toolCalls.length; // neither v1's waiting call (its frame is gone) nor v2's (not answered) may start
  r.v2Results = await b.evaluate(() => window.results);
  note("access-H2-consent.json", r);
  expect(r).toEqual({ storedForV1: { ok: true }, v2Dialog: true, toolCalls: 0, v2Results: [] });
  await oc.close();
});
