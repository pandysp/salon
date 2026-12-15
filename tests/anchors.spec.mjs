// adapted from the test helpers of
// (ec-anchors; they contain no anchor logic). Checks the capture half of src/sdk/anchor.js against the vectors (reference values;
// wording updated). Per fixture page (tests/fixtures/anchors/*.html, its cases in
// #anchor-cases, expected values in expected/<page>.json): path, sig, role word, name and label of every element, fingerprint
// pairs, view keys, and click picks ({anchor, rect}). Plain pages, no platform stack: playwright test --project anchors
import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { elementRecords, viewRecords, clickPoint } from "./support/anchor-records.mjs";
import { openSdk, sent } from "./support/sdk-page.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(ROOT, "tests/fixtures/anchors");
const pages = fs.readdirSync(FIX).filter((f) => f.endsWith(".html")).map((f) => f.replace(/\.html$/, ""));

// the fixture page from a fake origin, with anchor.js imported as the module it is (the SDK bundles the same file)
async function open(page, name) {
  await page.route("http://anchors.test/**", (route) => {
    const p = new URL(route.request().url()).pathname;
    const file = p === "/anchor.js" ? path.join(ROOT, "src/sdk/anchor.js") : path.join(FIX, p);
    // a request for a file that isn't there (e.g. /favicon.ico) gets a 404; readFileSync throwing here would leave it unanswered
    if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: "" });
    route.fulfill({ body: fs.readFileSync(file), contentType: file.endsWith(".js") ? "text/javascript" : "text/html" });
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e));
  // each step has its own short timeout, so a hang names its step (one unexplained 90 s hang under load, 2026-12-07; 0 of 300 repeats)
  await page.goto(`http://anchors.test/${name}.html`, { timeout: 15_000 });
  await page.addScriptTag({ type: "module", content: `import * as api from "/anchor.js"; window.__anchorApi = api;` });
  await page.waitForFunction(() => window.__anchorApi, null, { timeout: 15_000 });
  return errors;
}

for (const name of pages) {
  test.describe(name, () => {
    const expected = JSON.parse(fs.readFileSync(path.join(FIX, "expected", `${name}.json`), "utf8"));

    test("every element: path, sig, role, name, label", async ({ page }) => {
      const errors = await open(page, name);
      const got = await page.evaluate(elementRecords, "__anchorApi");
      expect(got.elements.length).toBe(expected.elements.length);
      got.elements.forEach((g, i) => expect(g, `element ${i}: ${expected.elements[i].path}`).toEqual(expected.elements[i]));
      expect(errors).toEqual([]);
    });

    test("fingerprint distance and match of named pairs", async ({ page }) => {
      await open(page, name);
      expect((await page.evaluate(elementRecords, "__anchorApi")).pairs).toEqual(expected.pairs);
    });

    test("view key per hash route", async ({ page }) => {
      await open(page, name);
      expect(await page.evaluate(viewRecords, "__anchorApi")).toEqual(expected.views);
    });

    test("click anchors", async ({ page }) => { // at the recorded click point
      await open(page, name);
      for (const c of expected.clicks) {
        const at = await page.evaluate(clickPoint, c.case);
        expect([at.scrollX, at.scrollY], "same scroll as when generated").toEqual([c.scrollX, c.scrollY]);
        const got = await page.evaluate(({ x, y }) => window.__anchorApi.pickAnchor(document.elementFromPoint(x, y), x, y), c);
        expect(got, JSON.stringify(c.case)).toEqual({ anchor: c.anchor, rect: c.rect });
      }
    });
  });
}

// Re-anchoring (chunk 2, ec-impl; from the ec-anchors test helpers): the recorded anchor
// saved on the page before finds its element on the page after a republish. `expected`: where the marker is expected: the element's
// data-v, "doc" (marker at the saved document point, then also the point) or null (no marker). Salon must match it exactly.
// Cases: tests/fixtures/anchors/reanchor/{cases,expected}.json
const REANCHOR = JSON.parse(fs.readFileSync(path.join(FIX, "reanchor", "cases.json"), "utf8"));
const REANCHOR_EXPECTED = JSON.parse(fs.readFileSync(path.join(FIX, "reanchor", "expected.json"), "utf8")).cases;
test.describe("re-anchoring", () => {
  for (const c of REANCHOR.cases) test(c.name, async ({ page }) => {
    const want = REANCHOR_EXPECTED.find((e) => e.name === c.name);
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>${REANCHOR.base_style} ${c.style ?? ""}</style></head><body>${c.after}</body></html>`;
    await page.route("http://anchors.test/**", (route) => route.fulfill(new URL(route.request().url()).pathname === "/anchor.js"
      ? { body: fs.readFileSync(path.join(ROOT, "src/sdk/anchor.js")), contentType: "text/javascript" } : { body: html, contentType: "text/html" }));
    await page.goto("http://anchors.test/after.html");
    await page.addScriptTag({ type: "module", content: `import * as api from "/anchor.js"; window.__anchorApi = api;` });
    await page.waitForFunction(() => window.__anchorApi);
    const got = await page.evaluate((anchor) => {
      const r = window.__anchorApi.resolveAnchor(anchor);
      if (r === null) return { found: null };
      if (r.point) return { found: "doc", point: r.point };
      return { found: r.el.closest("[data-v]")?.getAttribute("data-v") ?? null };
    }, want.anchor);
    expect(got.found).toBe(want.expected);
    if (got.found === "doc") expect(got.point).toEqual({ x: want.docMarker.left, y: want.docMarker.top });
  });
});


test("SDK comment mode: hover frames the comment target, a click sends exactly {kind, anchor, rect} and the page's click does not run", async ({ page }) => {
  await openSdk(page, `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:16px/20px Arial,sans-serif}</style></head><body>
    <h1>Board</h1><button id="act" onclick="window.pageClicked = true">Act</button>
    <div id="card" data-comment-target style="width:200px;padding:10px;border:1px solid"><span id="inner">Inner words of the card</span></div>
    </body></html>`);
  await page.evaluate(() => window.toSdk({ kind: "comment.mode", on: true }));
  const picks = () => sent(page, "comment.pick");
  const { checkAnchor } = await import("../src/worker/comments.js");

  // hovering the span inside the marked card frames the card (2 px outside it)
  await page.locator("#inner").hover();
  const card = await page.locator("#card").boundingBox();
  await expect.poll(async () => { const f = await page.locator("html > div[aria-hidden]").boundingBox(); return f && [f.x - card.x, f.y - card.y, f.width - card.width, f.height - card.height].map(Math.round); }).toEqual([-2, -2, 4, 4]);

  // a click inside it picks the card: exactly kind, anchor and rect; the anchor passes the one validator unchanged
  await page.locator("#inner").click();
  await expect.poll(async () => (await picks()).length).toBe(1);
  const [pick] = await picks();
  expect(Object.keys(pick).sort()).toEqual(["anchor", "kind", "rect"]);
  expect(pick.anchor).toMatchObject({ path: "#card", sig: { v: 1, tag: "div" }, label: "Board › text \"Inner words of the card\"" });
  expect(pick.anchor.sig.h).toBeUndefined(); // a marked target named by its id keeps its comments whatever its text becomes
  expect(checkAnchor(pick.anchor)).toEqual(pick.anchor);
  expect(pick.rect).toEqual({ top: card.y, left: card.x, width: card.width, height: card.height });

  // the page's own click handler does not run on a pick
  await page.locator("#act").click();
  await expect.poll(async () => (await picks()).length).toBe(2);
  expect((await picks())[1].anchor).toMatchObject({ path: "#act", sig: { tag: "button" }, label: "Board › button \"Act\"" });
  expect(await page.evaluate(() => window.pageClicked)).toBeUndefined();

  // a click on the page background (below the body) is a background anchor: path "" and coordinates only
  await page.mouse.click(640, 700);
  await expect.poll(async () => (await picks()).length).toBe(3);
  const bg = (await picks())[2].anchor;
  expect(Object.keys(bg).sort()).toEqual(["doc", "path", "view", "x", "y"]);
  expect(bg).toEqual({ path: "", view: "00000000", x: 0.5, y: 0.875, doc: { x: 640, y: 700 } });
  expect(checkAnchor(bg)).toEqual(bg);
});

// Rules of the spec that the vectors leave open (a mutation of each passed all vector tests). Expected values come from the spec
// text (anchor-rules-spec.md), not from the reference values.
test("spec rules the vectors leave open", async ({ page }) => {
  const html = `<!doctype html><html style="height:100%"><head><meta charset="utf-8"><style>body{margin:0;font:16px/20px Arial,sans-serif}</style></head><body>
    <h1>Top</h1>
    <div id="w"><div><h3>Third</h3></div><div role="heading" aria-level="4">Weaker by aria-level</div></div>
    <p id="ls"></p>
    <div id="outer" data-comment-target style="padding:4px"><div id="zero" data-comment-target style="height:0;width:200px"><span id="zs">Zero size target child</span></div></div>
    <details id="cd"><summary>Sum</summary><div id="dc" style="display:contents">Inside closed details</div></details>
    <svg id="sv" width="200" height="40"><g>Loose words</g><text x="0" y="15">Real text</text></svg>
    <svg width="200" height="40"><foreignObject width="0" height="0"><p id="fop">Inside a zero foreignObject</p></foreignObject></svg>
    <div style="height:3000px"></div>
    </body></html>`;
  await page.route("http://anchors.test/**", (route) => route.fulfill(new URL(route.request().url()).pathname === "/anchor.js"
    ? { body: fs.readFileSync(path.join(ROOT, "src/sdk/anchor.js")), contentType: "text/javascript" } : { body: html, contentType: "text/html" }));
  await page.goto("http://anchors.test/open.html");
  await page.addScriptTag({ type: "module", content: `import * as api from "/anchor.js"; window.__anchorApi = api;` });
  await page.waitForFunction(() => window.__anchorApi);
  const got = await page.evaluate(() => {
    const api = window.__anchorApi, $ = (s) => document.querySelector(s);
    $("#ls").textContent = "lone \uD800 surrogate";
    const view = (hash) => { history.replaceState(null, "", location.pathname + hash); return api.viewKey(); };
    const views = { plain: view("#/route"), query: view("#/route?x=1"), queryEq: view("#/r?a=b") };
    history.replaceState(null, "", location.pathname);
    document.designMode = "on"; // a page in design mode is one editor: every element belongs to the page-wide field
    const designRole = api.roleWord($("#ls"));
    document.designMode = "off";
    scrollTo(0, 1000);
    const htmlEl = document.documentElement, bg = api.pickAnchor(htmlEl, 640, 400);
    return {
      views, designRole,
      wrapperLabel: api.placeAndLabel($("#w"))?.label, // aria-level 4 is weaker than h3, so h3 titles the wrapper
      lone: api.accessibleName($("#ls")),
      target: api.commentTarget($("#zs")).id, // a zero-size target is skipped for the next one up
      closed: api.accessibleName($("#dc")), // display: contents inside closed details: not rendered
      svgName: api.accessibleName($("#sv")), // text loose in an SVG <g> does not count, only inside <text>
      foreign: api.accessibleName($("#fop")), // inside a foreignObject without a box: not rendered
      bgRect: bg.rect, scrollHeight: htmlEl.scrollHeight, htmlRect: htmlEl.getBoundingClientRect().height,
    };
  });
  expect(got.views.plain).toMatch(/^[0-9a-f]{8}$/);
  expect(got.views.query).toBe(got.views.plain); // the route ends at "?"
  expect(got.views.queryEq).not.toBeNull(); // an "=" after "?" does not count
  expect(got.wrapperLabel).toBe("Third");
  expect(got.lone).toBe("lone \uFFFD surrogate");
  expect(got.target).toBe("outer");
  expect(got.closed).toBe("");
  expect(got.svgName).toBe("Real text");
  expect(got.foreign).toBe("");
  expect(got.designRole).toBe("field");
  // the background's box is the whole scrollable page: the scrolling element's rect is not shifted again, its height is the scroll height
  expect(got.htmlRect).toBe(800);
  expect(got.bgRect.top).toBe(-1000);
  expect(got.bgRect.height).toBe(got.scrollHeight);
});

// Markers (chunk 2): the shell's comment.locate is answered with comment.located, and answered again when the page changes,
// once per frame and only when something moved.
test("SDK markers: locate -> located; updates after DOM changes and scroll (once per frame, only on change); hidden when the element goes; only in comment mode", async ({ page }) => {
  await openSdk(page, `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:16px/20px Arial,sans-serif}</style></head><body>
    <h1>Markers</h1><div id="top" style="display:flow-root"></div>
    <p id="a">Alpha paragraph with enough text to fingerprint</p><p id="b">Bravo paragraph, a different one entirely</p>
    <div id="spacer" style="height:3000px"></div></body></html>`);
  const frames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
  const located = async () => (await sent(page, "comment.located")).map((m) => m.at);
  // anchors made the way a click makes them: #a at a point inside it, #b likewise, and the page background
  const pts = await page.evaluate(() => {
    const api = window.__anchors, at = (sel, fx) => { const r = document.querySelector(sel).getBoundingClientRect(); return [r.left + r.width * fx, r.top + r.height / 2]; };
    const [ax, ay] = at("#a", 0.25), [bx, by] = at("#b", 0.75);
    return { ax, ay, bx, by, anchors: [
      { id: "a", anchor: api.pickAnchor(document.querySelector("#a"), ax, ay).anchor },
      { id: "b", anchor: api.pickAnchor(document.querySelector("#b"), bx, by).anchor },
      { id: "bg", anchor: api.pickAnchor(document.documentElement, 100, 700).anchor },
    ] };
  });
  expect(pts.anchors[2].anchor.path).toBe("");

  let n = 0; // answers so far
  const answer = async () => { n++; await expect.poll(async () => (await located()).length).toBe(n); await frames(); expect(await located()).toHaveLength(n); return (await located())[n - 1]; };
  const silent = async () => { await frames(); expect(await located()).toHaveLength(n); };
  const locate = (anchors) => page.evaluate((a) => window.toSdk({ kind: "comment.locate", anchors: a }), anchors);
  const mode = (on) => page.evaluate((o) => window.toSdk({ kind: "comment.mode", on: o }), on);
  await mode(true); // markers live only in comment mode

  // locate: one answer at once, every marker where it was made; the same set again is answered again
  await locate(pts.anchors);
  expect(await answer()).toEqual([{ id: "a", x: pts.ax, y: pts.ay }, { id: "b", x: pts.bx, y: pts.by }, { id: "bg", x: 100, y: 700 }]);
  await locate(pts.anchors);
  expect(await answer()).toEqual([{ id: "a", x: pts.ax, y: pts.ay }, { id: "b", x: pts.bx, y: pts.by }, { id: "bg", x: 100, y: 700 }]);

  // five DOM changes in one frame, each seen by the observer on its own (a microtask between them), that push the paragraphs
  // down 50 px: exactly one new answer
  await page.evaluate(async () => { for (let i = 0; i < 5; i++) { document.querySelector("#top").insertAdjacentHTML("beforeend", '<div style="height:10px"></div>'); await null; } });
  expect(await answer()).toEqual([{ id: "a", x: pts.ax, y: pts.ay + 50 }, { id: "b", x: pts.bx, y: pts.by + 50 }, { id: "bg", x: 100, y: 700 }]);

  // a DOM change that moves nothing: no answer
  await page.evaluate(() => document.body.setAttribute("data-touched", "1"));
  await silent();

  // scrolling moves every marker
  await page.evaluate(() => scrollTo(0, 100));
  expect(await answer()).toEqual([{ id: "a", x: pts.ax, y: pts.ay - 50 }, { id: "b", x: pts.bx, y: pts.by - 50 }, { id: "bg", x: 100, y: 600 }]);

  // the element is hidden: its marker is hidden, the others stay
  await page.evaluate(() => { document.querySelector("#b").style.display = "none"; });
  expect(await answer()).toEqual([{ id: "a", x: pts.ax, y: pts.ay - 50 }, { id: "b", hidden: true }, { id: "bg", x: 100, y: 600 }]);
  // the element is gone on a page that scrolls: its path (#b, the whole path) finds nothing, so the marker sits at the saved
  // document point (spec 5), here the point where it was made, minus the scroll
  await page.evaluate(() => document.querySelector("#b").remove());
  expect(await answer()).toEqual([{ id: "a", x: pts.ax, y: pts.ay - 50 }, { id: "b", x: pts.bx, y: pts.by - 100 }, { id: "bg", x: 100, y: 600 }]);
  // the page stops scrolling: no saved document points any more
  await page.evaluate(() => document.querySelector("#spacer").remove());
  expect(await answer()).toEqual([{ id: "a", x: pts.ax, y: pts.ay + 50 }, { id: "b", hidden: true }, { id: "bg", hidden: true }]);

  // a new set replaces the old one; an empty set is answered too, and then page changes send nothing
  await locate(pts.anchors.slice(0, 1));
  expect(await answer()).toEqual([{ id: "a", x: pts.ax, y: pts.ay + 50 }]);
  await locate([]);
  expect(await answer()).toEqual([]);
  const push = () => page.evaluate(() => document.querySelector("#top").insertAdjacentHTML("beforeend", '<div style="height:10px"></div>'));
  await push();
  await silent();

  // comment mode off drops the set and stops watching: page changes send nothing, a locate while off is dropped, and turning
  // the mode on again does not bring the old set back
  await locate(pts.anchors.slice(0, 1));
  expect(await answer()).toEqual([{ id: "a", x: pts.ax, y: pts.ay + 60 }]);
  // a change, then the mode switch before the next frame: the frame already scheduled answers nothing either. The page holds
  // animation frames back until the SDK has applied the switch (its crosshair cursor is gone), so the order is fixed.
  await page.evaluate(async () => {
    const held = [], raf = window.requestAnimationFrame;
    window.requestAnimationFrame = (cb) => held.push(cb);
    document.querySelector("#top").insertAdjacentHTML("beforeend", '<div style="height:10px"></div>');
    await null; // the observer schedules its frame
    window.toSdk({ kind: "comment.mode", on: false });
    while (document.documentElement.style.cursor !== "") await new Promise((r) => setTimeout(r, 5));
    window.requestAnimationFrame = raf;
    if (held.length !== 1) throw new Error(`expected one held frame, got ${held.length}`);
    held.forEach((cb) => cb(performance.now()));
  });
  await silent();
  await push();
  await silent();
  await locate(pts.anchors.slice(0, 1));
  await silent();
  await mode(true);
  await push();
  await silent();
  await locate(pts.anchors.slice(0, 1));
  expect(await answer()).toEqual([{ id: "a", x: pts.ax, y: pts.ay + 90 }]);
});

// Re-anchoring rules the vectors leave open (a mutation of each passed every vector test). Expected values come from the spec
// text (anchor-rules-spec.md, re-anchoring 1-5), not from the reference values. One page, one scene per rule; anchors built by hand.
test("re-anchoring rules the vectors leave open", async ({ page }) => {
  await page.route("http://anchors.test/**", (route) => route.fulfill(new URL(route.request().url()).pathname === "/anchor.js"
    ? { body: fs.readFileSync(path.join(ROOT, "src/sdk/anchor.js")), contentType: "text/javascript" }
    : { body: `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:16px/20px Arial,sans-serif}</style><style id="scene"></style></head><body></body></html>`, contentType: "text/html" }));
  await page.goto("http://anchors.test/open.html");
  await page.addScriptTag({ type: "module", content: `import * as api from "/anchor.js"; window.__anchorApi = api;` });
  await page.waitForFunction(() => window.__anchorApi);
  const got = await page.evaluate(() => {
    const api = window.__anchorApi, fp = api.fingerprint;
    const scene = (html, css = "") => { document.getElementById("scene").textContent = css; document.body.innerHTML = html; scrollTo(0, 0); };
    const where = (r) => (r === null ? null : r.point ? "doc" : r.el === document.body ? "body" : r.el.getAttribute("data-v"));
    const anchor = (path, sig, doc = { x: 10, y: 10 }) => ({ path, ...(sig ? { sig } : {}), pin: { x: 0.5, y: 0.5 }, doc, x: 0, y: 0 });
    const ORIG = "Quarterly revenue grew by twelve percent in the north region", h = fp(ORIG), out = {};
    const tall = '<div style="height:4000px"></div>';

    // 2. <body> with the right tag is accepted whatever its text became
    scene("<p>Completely different words are on this page now</p>");
    out.body = where(api.resolveAnchor(anchor("body:nth-of-type(1)", { v: 1, tag: "body", h })));
    // 3a. a bare #id path never switches to a unique exact match; with a second near copy, 3b finds no unique near one either
    scene(`<p id="bravo" data-v="b">Totally rewritten, the words have nothing in common</p><p data-v="c1">${ORIG}</p><p data-v="c2">${ORIG}!!</p>`);
    out.idDistances = ["b", "c2"].map((v) => api.fingerprintDistance(fp(document.querySelector(`[data-v=${v}]`).textContent), h));
    out.idNoSwitch = where(api.resolveAnchor(anchor("#bravo", { v: 1, tag: "p", h })));
    // 2. a sig without fingerprint needs the tag
    scene('<a id="v" data-v="v" href="#v">Vote</a>');
    out.tagless = where(api.resolveAnchor(anchor("#v", { v: 1, tag: "button" })));
    // 2. no sig (tag unfit for a sig): the path hit as it is
    scene('<x-a-very-long-custom-element-name data-v="w">Widget</x-a-very-long-custom-element-name>');
    out.noSig = where(api.resolveAnchor(anchor("body:nth-of-type(1) > x-a-very-long-custom-element-name:nth-of-type(1)", null)));
    // 1. duplicate nested ids: the fingerprint picks the inner one (the saved point lies outside both)
    scene(`<div id="dup" data-v="outer">Outer extra words in front. <div id="dup" data-v="inner">${ORIG}</div></div>`);
    out.dupPrint = where(api.resolveAnchor(anchor("#dup", { v: 1, tag: "div", h }, { x: 5, y: 700 })));
    // 1. duplicate nested ids, same text: the saved point picks the smallest box that holds it
    scene('<div id="dup" data-v="outer" style="padding:30px"><div id="dup" data-v="inner">Same</div></div>');
    const ib = document.querySelector("[data-v=inner]").getBoundingClientRect();
    out.dupPoint = where(api.resolveAnchor(anchor("#dup", { v: 1, tag: "div" }, { x: ib.left + 5, y: ib.top + 5 })));
    // 3. the search skips [data-uncommentable]; and a d = 0 path hit inside it is still accepted (no switch to the copy outside)
    scene(`<p data-v="other">Something else entirely, not the same at all</p><div data-uncommentable><p data-v="copy">${ORIG}</p></div>`);
    out.uncommentable = where(api.resolveAnchor(anchor("body:nth-of-type(1) > main:nth-of-type(1) > p:nth-of-type(1)", { v: 1, tag: "p", h })));
    scene(`<div data-uncommentable><p data-v="u">${ORIG}</p></div><p data-v="other">${ORIG}</p>`);
    out.exactHit = where(api.resolveAnchor(anchor("body:nth-of-type(1) > div:nth-of-type(1) > p:nth-of-type(1)", { v: 1, tag: "p", h })));
    // 3. no search on a page whose texts add up to more than 262144 units (so the copy is not found; the page scrolls: saved point)
    scene(`${'<p>' + "x".repeat(4000) + "</p>"}`.repeat(70) + `<p data-v="copy">${ORIG}</p>`);
    out.tooBig = where(api.resolveAnchor(anchor("body:nth-of-type(1) > main:nth-of-type(1) > p:nth-of-type(1)", { v: 1, tag: "p", h })));
    // 3c. a far hit with the right tag inside [data-comment-live] is kept
    scene('<div data-comment-live><p data-v="live">Live counter now reads 12345 and nothing else</p></div>');
    out.live = where(api.resolveAnchor(anchor("body:nth-of-type(1) > div:nth-of-type(1) > p:nth-of-type(1)", { v: 1, tag: "p", h })));
    // 4. an element that is not shown (opacity 0) keeps its marker only while it lies off-screen
    scene(`<p data-v="far" style="opacity:0;position:absolute;top:2500px">${ORIG}</p>${tall}`);
    out.offScreen = where(api.resolveAnchor(anchor("body:nth-of-type(1) > p:nth-of-type(1)", { v: 1, tag: "p", h })));
    scene(`<p data-v="near" style="opacity:0">${ORIG}</p>${tall}`);
    out.onScreen = where(api.resolveAnchor(anchor("body:nth-of-type(1) > p:nth-of-type(1)", { v: 1, tag: "p", h })));
    // 5. no saved point when the path's own hit is now hidden (here a far hit, so no element either)
    scene(`<p data-v="hid" style="display:none">Rewritten entirely, nothing like what it said before</p>${tall}`);
    out.hiddenHit = where(api.resolveAnchor(anchor("body:nth-of-type(1) > p:nth-of-type(1)", { v: 1, tag: "p", h })));
    // 5. the page must scroll: overflow hidden does not count, and 32 px or less is no scrolling
    const lost = () => where(api.resolveAnchor(anchor("body:nth-of-type(1) > main:nth-of-type(1) > p:nth-of-type(1)", { v: 1, tag: "p", h })));
    scene(tall); out.scrolls = lost();
    scene(tall, "html{overflow:hidden}"); out.overflowHidden = lost();
    scene(`<div style="height:${innerHeight + 20}px"></div>`); out.scroll20 = lost();
    scene(`<div style="height:${innerHeight + 40}px"></div>`); out.scroll40 = lost();
    // 5. an #id head of a longer path must exist and be shown
    const boxed = () => where(api.resolveAnchor(anchor("#box > p:nth-of-type(5)", { v: 1, tag: "p", h })));
    scene(`<div id="box"><p>x</p></div>${tall}`); out.headShown = boxed();
    scene(`<div id="box" style="display:none"><p>x</p></div>${tall}`); out.headHidden = boxed();
    return out;
  });
  expect(got.idDistances[0]).toBeGreaterThan(20); // preconditions of the #bravo scene: the hit is far, the second copy near
  expect(got.idDistances[1]).toBeGreaterThan(0);
  expect(got.idDistances[1]).toBeLessThanOrEqual(20);
  expect(got).toMatchObject({
    body: "body", idNoSwitch: null, tagless: null, noSig: "w", dupPrint: "inner", dupPoint: "inner", uncommentable: null, exactHit: "u",
    tooBig: "doc", live: "live", offScreen: "far", onScreen: null, hiddenHit: null,
    scrolls: "doc", overflowHidden: null, scroll20: null, scroll40: "doc", headShown: "doc", headHidden: null,
  });
});

// Markers follow layout changes that are no DOM change (observed in Claude, 2026-12-08: an <img> whose src is set 8 s after load
// pushes the page down 240 px; with no input, the marker moves with its paragraph).
test("SDK markers follow a layout change without a DOM change: an image that loads late pushes its paragraph down", async ({ page }) => {
  await openSdk(page, `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:16px/20px Arial,sans-serif} img{display:block}</style></head><body>
    <h1>Late image</h1><img id="img" alt=""><p id="p">Alpha paragraph with enough text to fingerprint</p></body></html>`);
  // the image arrives 400 ms after it is asked for
  await page.route("**/late.svg*", async (route) => {
    await new Promise((r) => setTimeout(r, 400));
    await route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="240"><rect width="100" height="240" fill="#ccc"/></svg>' });
  });
  await page.evaluate(() => window.toSdk({ kind: "comment.mode", on: true }));
  const anchor = await page.evaluate(() => { const r = document.querySelector("#p").getBoundingClientRect(); return window.__anchors.pickAnchor(document.querySelector("#p"), r.left + 50, r.top + 10).anchor; });
  await page.evaluate((a) => window.toSdk({ kind: "comment.locate", anchors: [{ id: "c", anchor: a }] }), anchor);
  const located = async () => (await sent(page, "comment.located")).map((m) => m.at[0]);
  await expect.poll(async () => (await located()).length).toBe(1);
  const before = (await located())[0];
  const top0 = await page.evaluate(() => document.querySelector("#p").getBoundingClientRect().top);
  // the src is set (a DOM change, but no layout change yet): nothing moves, no answer
  await page.evaluate(() => { document.querySelector("#img").src = "/late.svg"; });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  expect(await located(), "control: the src change alone moves nothing").toHaveLength(1);
  // the image arrives: the paragraph is 240 px lower, and so is the marker, with no input in between
  await expect.poll(async () => (await located()).length, { timeout: 5000 }).toBe(2);
  const top1 = await page.evaluate(() => document.querySelector("#p").getBoundingClientRect().top);
  expect(top1 - top0, "precondition: the paragraph moved").toBe(240);
  expect((await located())[1]).toEqual({ ...before, y: before.y + 240 });
  // the same with an <html> of fixed height (only the body grows): the marker still follows
  await page.evaluate(() => { const st = document.createElement("style"); st.textContent = "html{height:100%}"; document.head.appendChild(st); document.querySelector("#img").removeAttribute("src"); });
  await expect.poll(async () => (await located()).at(-1).y).toBe(before.y);
  const n = (await located()).length;
  await page.evaluate(() => { document.querySelector("#img").src = "/late.svg?again"; });
  await expect.poll(async () => (await located()).length, { timeout: 5000 }).toBe(n + 1);
  expect(await page.evaluate(() => document.documentElement.getBoundingClientRect().height), "precondition: <html> keeps its size").toBe(800);
  expect((await located()).at(-1)).toEqual({ ...before, y: before.y + 240 });
});

// Markers follow content moved by a late image inside a body of fixed height (second review M5, 2026-12-08): the body's box does
// not change, so its ResizeObserver sees nothing; the captured load does. Claude's markers follow a growing page (observed); the
// fixed-height case is inferred.
test("SDK markers follow content moved by a late image in a fixed-height body (the body's box does not change)", async ({ page }) => {
  await openSdk(page, `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;height:100vh;font:16px/20px Arial,sans-serif} img{display:block}</style></head><body>
    <h1>Late image</h1><img id="img" alt=""><p id="p">Alpha paragraph with enough text to fingerprint</p></body></html>`);
  await page.route("**/late-fixed.svg", async (route) => {
    await new Promise((r) => setTimeout(r, 400));
    await route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="240"><rect width="100" height="240" fill="#ccc"/></svg>' });
  });
  await page.evaluate(() => window.toSdk({ kind: "comment.mode", on: true }));
  const anchor = await page.evaluate(() => { const r = document.querySelector("#p").getBoundingClientRect(); return window.__anchors.pickAnchor(document.querySelector("#p"), r.left + 50, r.top + 10).anchor; });
  await page.evaluate((a) => window.toSdk({ kind: "comment.locate", anchors: [{ id: "c", anchor: a }] }), anchor);
  const located = async () => (await sent(page, "comment.located")).map((m) => m.at[0]);
  await expect.poll(async () => (await located()).length).toBe(1);
  const before = (await located())[0];
  const bodyBox = () => page.evaluate(() => { const r = document.body.getBoundingClientRect(); return [r.width, r.height]; });
  const box0 = await bodyBox();
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))); // the observers' first notes settle
  await page.evaluate(() => { document.querySelector("#img").src = "/late-fixed.svg"; });
  await expect.poll(async () => (await located()).length, { timeout: 5000 }).toBe(2);
  expect(await bodyBox(), "precondition: the body's box did not change").toEqual(box0);
  expect((await located())[1]).toEqual({ ...before, y: before.y + 240 });
});
