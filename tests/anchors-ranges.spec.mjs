// Text-range and region comments (chunk 3) against the vectors:
// reference values in tests/fixtures/anchors/ranges-regions/ (wording updated).
// Every gesture goes through the SDK on a page that plays the shell (tests/support/sdk-page.mjs): real mouse drags, Shift and
// Escape, or the host's comment.pickSelection. Re-anchoring: the anchor is captured on `before`
// (and must equal the reference's), then found on `after`. Plain pages, no stack: NO_STACK=1 npx playwright test --project anchors
import { test, expect, chromium } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openSdk, sent } from "./support/sdk-page.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(ROOT, "tests/fixtures/anchors/ranges-regions");
const json = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), "utf8"));
const frames = (page, n = 3) => page.evaluate((k) => new Promise((r) => { const tick = (i) => (i ? requestAnimationFrame(() => tick(i - 1)) : r()); tick(k); }), n);
const modeOn = (page) => page.evaluate(() => window.toSdk({ kind: "comment.mode", on: true }));
const picks = (page) => sent(page, "comment.pick");
const pickOf = (m) => (m ? { anchor: m.anchor, rect: m.rect } : null);

// In-page helpers: a DOM range for [start, end) of an element's text, and a selection as offsets into that element.
const helpers = () => {
  window.textRange = (el, s, e) => {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), r = document.createRange();
    let at = 0, started = false;
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const len = n.data.length;
      if (!started && s < at + len) { r.setStart(n, s - at); started = true; }
      if (started && e <= at + len) { r.setEnd(n, e - at); return r; }
      at += len;
    }
    throw new Error(`no range [${s}, ${e}) in ${el.outerHTML.slice(0, 60)}`);
  };
  window.selectionIn = (sel) => {
    const s = getSelection();
    if (!s.rangeCount || s.isCollapsed) return null;
    const r = s.getRangeAt(0), el = document.querySelector(sel), lead = document.createRange();
    lead.setStart(el, 0); lead.setEnd(r.startContainer, r.startOffset);
    const start = lead.toString().length;
    return { start, end: start + r.toString().length, text: r.toString() };
  };
};
async function openFixture(page, file) {
  await openSdk(page, fs.readFileSync(path.join(FIX, file), "utf8"));
  await page.evaluate(helpers);
  await modeOn(page);
}
// The pick a gesture made: waits a few frames, then exactly zero or one pick.
async function onePick(page) {
  await frames(page);
  const all = await picks(page);
  expect(all.length, "at most one pick per gesture").toBeLessThanOrEqual(1);
  return pickOf(all[0]);
}

test.describe("text ranges: capture", () => {
  for (const want of json("expected/ranges.json").selections) test(want.case.name, async ({ page }) => {
    await openFixture(page, "ranges.html");
    const c = want.case;
    if (c.how === "drag") {
      await page.mouse.move(want.points.down.x, want.points.down.y);
      await page.mouse.down();
      await page.mouse.move(want.points.up.x, want.points.up.y, { steps: 8 });
      await page.mouse.up();
    } else {
      await page.evaluate(({ sel, s, e }) => { const r = window.textRange(document.querySelector(sel), s, e); getSelection().removeAllRanges(); getSelection().addRange(r); }, { sel: c.in, s: c.start, e: c.end });
      await page.evaluate(() => window.toSdk({ kind: "comment.pickSelection" }));
    }
    expect(await page.evaluate((sel) => window.selectionIn(sel), c.in)).toEqual(want.selection);
    expect(await onePick(page)).toEqual(want.pick);
  });
});

test.describe("regions: capture", () => {
  for (const want of json("expected/regions.json").drags) test(want.case.name, async ({ page }) => {
    await openFixture(page, "regions.html");
    const c = want.case;
    if (c.scroll) await page.evaluate((sel) => document.querySelector(sel).scrollIntoView({ block: "center", behavior: "instant" }), c.scroll);
    expect(await page.evaluate(() => [scrollX, scrollY]), "same scroll as when generated").toEqual([want.scrollX, want.scrollY]);
    if (c.how === "mouse") {
      await page.mouse.move(want.from.x, want.from.y);
      if (c.shift) await page.keyboard.down("Shift");
      await page.mouse.down();
      await page.mouse.move(want.to.x, want.to.y, { steps: 8 });
      if (c.esc) await page.keyboard.press("Escape");
      await page.mouse.up();
      if (c.shift) await page.keyboard.up("Shift");
    } else {
      // a box the reference's host drew: Salon has no such message (regions come only from drags), so the pick rules are called
      // directly; kept because the background region they reach is reachable by a real drag too (BRIEF-chunk3 cleanup, item 2-3)
      const pick = await page.evaluate(({ box, corner }) => window.__anchors.pickRegion(box, corner), { box: want.box, corner: c.corner });
      await page.evaluate((p) => p && window.fromSdk.push({ kind: "comment.pick", ...p }), pick);
    }
    const pick = await onePick(page);
    const boxes = (await sent(page, "comment.box")).map((m) => m.box), live = boxes.filter((b) => b !== null);
    expect({ count: live.length, last: live.at(-1) ?? null, ended: boxes.length > 0 && boxes.at(-1) === null }).toEqual(want.marquee);
    expect(await page.evaluate(() => getSelection().toString() || null)).toEqual(want.selection);
    expect(pick).toEqual(want.pick);
  });
});

// Re-anchoring: capture on `before` through the SDK (a host-asked selection, or a real drag), compare with the reference's anchor,
// then on `after`: the element the rules find (data-v, "doc" or null), whether it is listed hidden, and the span result. A region
// comment is found like a click; the vectors' `box` (the region drawn from the element's rect, inferred by the vector generator, not
// a reference value) is not checked: no message carries it (lead, 2026-12-08).
const REANCHOR = json("reanchor/cases.json"), REANCHOR_EXPECTED = json("reanchor/expected.json").cases;
test.describe("text ranges and regions: re-anchoring", () => {
  for (const c of REANCHOR.cases) test(c.name, async ({ page }) => {
    const want = REANCHOR_EXPECTED.find((e) => e.name === c.name);
    const html = (body) => `<!doctype html><html><head><meta charset="utf-8"><style>${REANCHOR.base_style} ${c.style ?? ""}</style></head><body>${body}</body></html>`;
    await openSdk(page, html(c.before));
    await page.evaluate(helpers);
    await modeOn(page);
    if (c.kind === "range") {
      await page.evaluate(({ sel, s, e }) => { const r = window.textRange(document.querySelector(sel), s, e); getSelection().removeAllRanges(); getSelection().addRange(r); }, { sel: c.in, s: c.start, e: c.end });
      await page.evaluate(() => window.toSdk({ kind: "comment.pickSelection" }));
    } else {
      const pt = (p) => page.evaluate((q) => { const r = document.querySelector(q.at).getBoundingClientRect(); return { x: r.left + r.width * q.fx, y: r.top + r.height * q.fy }; }, p);
      const [from, to] = [await pt(c.from), await pt(c.to)];
      await page.mouse.move(from.x, from.y);
      if (c.shift) await page.keyboard.down("Shift");
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 8 });
      await page.mouse.up();
      if (c.shift) await page.keyboard.up("Shift");
    }
    expect((await onePick(page))?.anchor, "the anchor made on before").toEqual(want.anchor);

    const page2 = await page.context().newPage();
    await openSdk(page2, html(c.after));
    const got = await page2.evaluate((anchor) => {
      const api = window.__anchors, r = api.resolveAnchor(anchor), found = api.anchorElement(anchor);
      const out = { element: r === null ? null : r.point ? "doc" : r.el.closest("[data-v]")?.getAttribute("data-v") ?? null, hidden: r === null && found !== null };
      if (anchor.span) out.span = api.resolveSpan(anchor);
      return out;
    }, want.anchor);
    expect({ element: got.element, hidden: got.hidden }).toEqual({ element: want.element, hidden: want.hidden });
    // the vectors record `start` only next to rects (it is the offset whose range has exactly these rects)
    if (c.kind === "range") expect(got.span && want.span && !("start" in want.span) ? { mode: got.span.mode, rects: got.span.rects } : got.span).toEqual(want.span);
  });
});

// Protocol (BRIEF-chunk3 "Protocol", the one definition): the host's asks, the live box, markers with spans.
const PROTO = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:16px/20px Arial,sans-serif} main{padding:16px;width:760px}
  .pad{height:120px;background:#eee;margin:8px 0} #scroller{height:150px;overflow:auto;background:#ddd} #scroller div{height:600px}</style></head><body><main>
  <h1>Proto</h1><p id="p">Alpha paragraph with enough text to fingerprint and a few more words.</p>
  <div class="pad" id="pad" onpointerdown="window.pageDown = true" onmousedown="window.pageDown = true"><div class="pad" id="inner"></div></div>
  <div id="scroller"><div id="sc"></div></div><div style="height:3000px"></div></main></body></html>`;

test("protocol: comment.pickSelection picks the selection once; whitespace or a repeat gives nothing; only in comment mode", async ({ page }) => {
  await openSdk(page, PROTO);
  await page.evaluate(helpers);
  const ask = () => page.evaluate(() => window.toSdk({ kind: "comment.pickSelection" }));
  const select = (s, e) => page.evaluate(([a, b]) => { const r = window.textRange(document.querySelector("#p"), a, b); getSelection().removeAllRanges(); getSelection().addRange(r); }, [s, e]);
  await select(6, 15);
  await ask(); // comment mode is off: dropped
  await frames(page);
  expect(await picks(page)).toHaveLength(0);
  await modeOn(page);
  await ask();
  await expect.poll(async () => (await picks(page)).length).toBe(1);
  expect((await picks(page))[0].anchor.span).toEqual({ start: 6, quote: "paragraph" });
  await ask(); // the same range again: nothing
  await select(5, 6); await ask(); // whitespace only: nothing
  await frames(page);
  expect(await picks(page)).toHaveLength(1);
  await select(16, 20); await ask(); // a new range: picked
  await expect.poll(async () => (await picks(page)).length).toBe(2);
  expect((await picks(page))[1].anchor.span).toEqual({ start: 16, quote: "with" });
});

test("protocol: a region drag reports its live box at most once per frame, only on change, null at the end; the page never gets the press", async ({ page }) => {
  await openSdk(page, PROTO);
  await modeOn(page);
  const pad = await page.evaluate(() => { const r = document.querySelector("#inner").getBoundingClientRect(); return { x: r.left + 20, y: r.top + 20 }; });
  await page.mouse.move(pad.x, pad.y);
  await page.mouse.down();
  // three moves in one frame (dispatched by the page itself): one report
  await page.evaluate(({ x, y }) => { for (const d of [10, 20, 30]) dispatchEvent(new PointerEvent("pointermove", { clientX: x + d, clientY: y + d, buttons: 1, pointerType: "mouse", bubbles: true })); }, pad);
  await frames(page);
  let boxes = (await sent(page, "comment.box")).map((m) => m.box);
  expect(boxes).toEqual([{ rect: { top: pad.y, left: pad.x, width: 30, height: 30 }, corner: "nw" }]);
  // a move to the same point: no new report
  await page.evaluate(({ x, y }) => dispatchEvent(new PointerEvent("pointermove", { clientX: x + 30, clientY: y + 30, buttons: 1, pointerType: "mouse", bubbles: true })), pad);
  await frames(page);
  expect(await sent(page, "comment.box")).toHaveLength(1);
  // scrolling the page stretches the box (its start stays at the same document point)
  await page.evaluate(() => scrollTo(0, 10));
  await frames(page);
  boxes = (await sent(page, "comment.box")).map((m) => m.box);
  expect(boxes.at(-1)).toEqual({ rect: { top: pad.y - 10, left: pad.x, width: 30, height: 40 }, corner: "nw" });
  await page.mouse.move(pad.x + 60, pad.y + 40);
  await page.mouse.up();
  await frames(page);
  boxes = (await sent(page, "comment.box")).map((m) => m.box);
  expect(boxes.at(-1)).toBeNull();
  expect(await picks(page)).toHaveLength(1); // the release made the region pick, and the click after it picked nothing
  expect((await picks(page))[0].anchor.region).toBeTruthy();
  expect(await page.evaluate(() => window.pageDown)).toBeUndefined();
});

test("protocol: a live drag is cancelled by a button no longer pressed, a lost focus, or scrolling a box around its start; then no pick and no click", async ({ page }) => {
  await openSdk(page, PROTO);
  await modeOn(page);
  const startIn = async (sel) => { const p = await page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left + 20, y: r.top + 20 }; }, sel); await page.mouse.move(p.x, p.y); await page.mouse.down(); await page.mouse.move(p.x + 40, p.y + 40, { steps: 2 }); await frames(page); return p; };
  const ended = async (n) => { await frames(page); const b = (await sent(page, "comment.box")).map((m) => m.box); expect(b.filter((x) => x === null)).toHaveLength(n); expect(b.at(-1)).toBeNull(); };
  // the primary button is no longer pressed during a move
  const p = await startIn("#inner");
  await page.evaluate(({ x, y }) => dispatchEvent(new PointerEvent("pointermove", { clientX: x + 50, clientY: y + 50, buttons: 0, pointerType: "mouse", bubbles: true })), p);
  await ended(1);
  await page.mouse.up();
  // the window loses focus
  await startIn("#inner");
  await page.evaluate(() => dispatchEvent(new FocusEvent("blur")));
  await ended(2);
  await page.mouse.up();
  // a scroll of an element that holds the drag's start
  await startIn("#sc");
  await page.evaluate(() => { document.querySelector("#scroller").scrollTop = 30; });
  await ended(3);
  await page.mouse.up();
  await frames(page);
  expect(await picks(page)).toHaveLength(0);
});

test("protocol: comment.located carries the span's mode and rects for a text-range comment, and the re-found region's rect for a region comment", async ({ page }) => {
  await openSdk(page, PROTO);
  await page.evaluate(helpers);
  await modeOn(page);
  await page.evaluate(() => { const r = window.textRange(document.querySelector("#p"), 6, 15); getSelection().removeAllRanges(); getSelection().addRange(r); window.toSdk({ kind: "comment.pickSelection" }); });
  const padBox = await page.evaluate(() => { const r = document.querySelector("#pad").getBoundingClientRect(); return { top: r.top + 10, left: r.left + 10, width: r.width - 20, height: r.height - 20 }; });
  await expect.poll(async () => (await picks(page)).length).toBe(1);
  const range = (await picks(page))[0].anchor, region = await page.evaluate((rect) => window.__anchors.pickRegion(rect, "nw").anchor, padBox);
  await page.evaluate((a) => window.toSdk({ kind: "comment.locate", anchors: [{ id: "r", anchor: a[0] }, { id: "g", anchor: a[1] }] }), [range, region]);
  await expect.poll(async () => (await sent(page, "comment.located")).length).toBe(1);
  const [at] = (await sent(page, "comment.located")).map((m) => m.at);
  const quoteRects = await page.evaluate(() => [...window.textRange(document.querySelector("#p"), 6, 15).getClientRects()].map((r) => ({ top: r.top, left: r.left, width: r.width, height: r.height })));
  expect(at[0]).toEqual({ id: "r", x: range.x * 1280, y: range.y * 800, span: { mode: "exact", rects: quoteRects } });
  // the region comment (2026-12-08, as observed in Claude: its saved box is drawn again): the re-found region's rect, the drawn box
  // within the 3-decimal rounding of the saved fractions
  expect(Object.keys(at[1]).sort()).toEqual(["id", "region", "x", "y"]);
  expect([at[1].x, at[1].y]).toEqual([padBox.left + padBox.width, padBox.top + padBox.height]);
  for (const k of ["top", "left", "width", "height"]) expect(Math.abs(at[1].region[k] - padBox[k]), k).toBeLessThan(1);
  // the quote moves: requote, and the rects follow
  await page.evaluate(() => { const p = document.querySelector("#p"); p.textContent = "New words. " + p.textContent; });
  await expect.poll(async () => (await sent(page, "comment.located")).length).toBe(2);
  expect((await sent(page, "comment.located"))[1].at[0].span.mode).toBe("requote");
  // the region's element moves down: its rect moves exactly as far (measured on the element)
  const innerTop = () => page.evaluate(() => document.querySelector("#inner").getBoundingClientRect().top);
  const t0 = await innerTop();
  await page.evaluate(() => document.querySelector("#pad").insertAdjacentHTML("beforebegin", '<div style="height:50px"></div>'));
  await expect.poll(async () => (await sent(page, "comment.located")).length).toBe(3);
  const d = (await innerTop()) - t0, moved = (await sent(page, "comment.located"))[2].at[1];
  expect(d, "precondition: the element moved").toBeGreaterThan(40);
  expect(moved).toEqual({ ...at[1], y: at[1].y + d, region: { ...at[1].region, top: at[1].region.top + d } });
  // controls: a click anchor gets no region; a hidden region's element gives only hidden
  const click = await page.evaluate(() => { const r = document.querySelector("#pad").getBoundingClientRect(); return window.__anchors.pickAnchor(document.querySelector("#pad"), r.left + 5, r.top + 5).anchor; });
  await page.evaluate((a) => window.toSdk({ kind: "comment.locate", anchors: [{ id: "c", anchor: a[0] }, { id: "g", anchor: a[1] }] }), [click, region]);
  await expect.poll(async () => (await sent(page, "comment.located")).length).toBe(4);
  expect(Object.keys((await sent(page, "comment.located"))[3].at[0]).sort()).toEqual(["id", "x", "y"]);
  // a region whose element has no height any more: the marker stays, but no rect without a positive size (as for span rects)
  await page.evaluate(() => { document.querySelector("#inner").style.height = "0px"; });
  await expect.poll(async () => (await sent(page, "comment.located")).length).toBe(5);
  expect(Object.keys((await sent(page, "comment.located"))[4].at[1]).sort()).toEqual(["id", "x", "y"]);
  await page.evaluate(() => { document.querySelector("#inner").style.display = "none"; });
  await expect.poll(async () => (await sent(page, "comment.located")).length).toBe(6);
  expect((await sent(page, "comment.located"))[5].at[1]).toEqual({ id: "g", hidden: true });
});

// ---- Rules the vectors leave open (a mutation of each passed every vector test). Expected values come from the rules text
// (the range and region rules), not from the reference values.
const BASE = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:16px/20px Arial,sans-serif} p{margin:0}</style><style id="scene"></style></head><body></body></html>`;
const sceneFn = () => { window.scene = (html, css = "") => { document.getElementById("scene").textContent = css; document.body.innerHTML = html; scrollTo(0, 0); getSelection().removeAllRanges(); }; };

test("range rules the vectors leave open: uncommentable, lone surrogate, the pick point (overlay, viewport edge)", async ({ page }) => {
  await openSdk(page, BASE);
  await page.evaluate(helpers);
  await page.evaluate(sceneFn);
  const got = await page.evaluate(() => {
    const api = window.__anchors, out = {}, sel = (r) => { getSelection().removeAllRanges(); getSelection().addRange(r); };
    // a range inside [data-uncommentable]: no pick
    scene('<h1>Scene</h1><div data-uncommentable><p id="u">Uncommentable words here</p></div>');
    out.uncommentable = api.pickRange(window.textRange(document.querySelector("#u"), 0, 13), 10, 30);
    // a quote that ends inside a surrogate pair is not well-formed: not kept (start 0, quote ""), and the full label
    scene('<h1>Scene</h1><p id="ls">Ab\u{1F600}cd and more words</p>');
    const ls = api.pickRange(window.textRange(document.querySelector("#ls"), 0, 3), 10, 30);
    out.lone = { span: ls.anchor.span, label: ls.anchor.label, full: api.placeAndLabel(document.querySelector("#ls")).label };
    // the pick point: the right end of the last rect is covered by an overlay without text, so the left end is used
    scene('<h1>Scene</h1><p id="ov">Words under an overlay at the end of the line</p><div id="cover" style="position:fixed"></div>');
    let r = window.textRange(document.querySelector("#ov"), 0, 20), rr = r.getBoundingClientRect();
    Object.assign(document.querySelector("#cover").style, { left: `${rr.right - 30}px`, top: `${rr.top}px`, width: "40px", height: `${rr.height}px` });
    sel(r);
    out.overlay = { x: window.__anchors.pickSelection()?.anchor.x * innerWidth, want: Math.max(rr.left, 0) + 1 };
    // the pick point: a rect past the viewport's right edge is cut at the edge
    scene(`<h1>Scene</h1><p id="wide" style="white-space:nowrap;width:4000px">${"wide words ".repeat(60)}</p>`);
    sel(window.textRange(document.querySelector("#wide"), 0, 400));
    out.edge = window.__anchors.pickSelection()?.anchor.x * innerWidth;
    return out;
  });
  expect(got.uncommentable).toBeNull();
  expect(got.lone).toEqual({ span: { start: 0, quote: "" }, label: got.lone.full, full: expect.stringContaining("Scene") });
  expect(got.overlay.x).toBe(got.overlay.want);
  expect(got.edge).toBe(1279);
});

test("range rule the vectors leave open: a press that does not change the selection (a right click inside it) picks nothing", async ({ page }) => {
  await openSdk(page, BASE);
  await page.evaluate(helpers);
  await page.evaluate(sceneFn);
  await modeOn(page);
  const at = await page.evaluate(() => {
    scene('<h1>Scene</h1><p id="p">Alpha paragraph with enough text to fingerprint</p>');
    const r = window.textRange(document.querySelector("#p"), 6, 15);
    getSelection().addRange(r);
    const b = r.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  });
  await page.mouse.click(at.x, at.y, { button: "right" });
  await frames(page);
  expect(await page.evaluate(() => getSelection().toString())).toBe("paragraph"); // precondition: the selection is unchanged
  expect(await picks(page)).toHaveLength(0);
});

test("region gesture rules the vectors leave open: where a drag may start, which buttons and pointers, no selection or focus change", async ({ page }) => {
  await openSdk(page, BASE);
  await page.evaluate(sceneFn);
  await modeOn(page);
  const startsDrag = async (html, at, { css = "", button = "left", key } = {}) => {
    await page.evaluate(([h, c]) => { scene(h, c); window.fromSdk.length = 0; }, [html, css]);
    const p = await page.evaluate((f) => new Function(`return (${f})()`)(), at);
    if (key) await page.keyboard.down(key);
    await page.mouse.move(p.x, p.y);
    await page.mouse.down({ button });
    await page.mouse.move(p.x + 40, p.y + 30, { steps: 3 });
    await page.mouse.up({ button });
    if (key) await page.keyboard.up(key);
    await frames(page);
    return (await sent(page, "comment.box")).length > 0;
  };
  const right = (sel, dx, dy = 0) => `() => { const t = document.querySelector("${sel}"), r = document.createRange(); r.selectNodeContents(t.firstChild); const q = r.getClientRects()[0]; return { x: q.right + ${dx}, y: q.top + q.height / 2 + ${dy} }; }`;
  const inside = (sel) => `() => { const r = document.querySelector("${sel}").getBoundingClientRect(); return { x: r.left + 10, y: r.top + 10 }; }`;
  // "on text" is within 2 px across: 10 px right of a line is empty space
  expect(await startsDrag('<p id="s" style="width:600px">Short</p>', right("#s", 10))).toBe(true);
  // ... and within half a line up or down: 5 px below a 20 px line is still on text
  expect(await startsDrag('<p id="s" style="width:600px;padding-bottom:20px">Short</p>', `() => { const r = document.createRange(); r.selectNodeContents(document.querySelector("#s").firstChild); const q = r.getClientRects()[0]; return { x: q.left + 5, y: q.bottom + 5 }; }`)).toBe(false);
  // user-select: none is never on text
  expect(await startsDrag('<p id="s" style="user-select:none;width:600px">Text that cannot be selected</p>', right("#s", -20))).toBe(true);
  // more than 32 text nodes count as on text, anywhere in the element
  expect(await startsDrag(`<div id="m" style="width:600px;height:200px">${"w<i></i>".repeat(33)}</div>`, `() => { const r = document.querySelector("#m").getBoundingClientRect(); return { x: r.left + 500, y: r.top + 150 }; }`)).toBe(false);
  expect(await startsDrag(`<div id="m" style="width:600px;height:200px">${"w<i></i>".repeat(32)}</div>`, `() => { const r = document.querySelector("#m").getBoundingClientRect(); return { x: r.left + 500, y: r.top + 150 }; }`)).toBe(true);
  // not in an editable field, not in [data-uncommentable]
  expect(await startsDrag('<textarea id="t" style="width:400px;height:200px"></textarea>', inside("#t"))).toBe(false);
  expect(await startsDrag('<div id="u" data-uncommentable style="width:400px;height:200px"></div>', inside("#u"))).toBe(false);
  expect(await startsDrag('<div id="e" style="width:400px;height:200px"></div>', inside("#e"))).toBe(true); // the control
  // only the primary button, and no Alt, Ctrl or Meta
  expect(await startsDrag('<div id="e" style="width:400px;height:200px"></div>', inside("#e"), { button: "right" })).toBe(false);
  expect(await startsDrag('<div id="e" style="width:400px;height:200px"></div>', inside("#e"), { key: "Alt" })).toBe(false);
  // only a mouse: a pen press does not start a box
  await page.evaluate(() => {
    scene('<div id="e" style="width:400px;height:200px"></div>'); window.fromSdk.length = 0;
    const r = document.querySelector("#e").getBoundingClientRect(), ev = (type, d, buttons) => new PointerEvent(type, { clientX: r.left + 10 + d, clientY: r.top + 10 + d, button: type === "pointermove" ? -1 : 0, buttons, pointerType: "pen", bubbles: true });
    document.querySelector("#e").dispatchEvent(ev("pointerdown", 0, 1)); dispatchEvent(ev("pointermove", 40, 1));
    window.penUp = () => dispatchEvent(ev("pointerup", 40, 0));
  });
  await frames(page); // a live box would be reported by now
  expect(await sent(page, "comment.box")).toHaveLength(0);
  await page.evaluate(() => window.penUp());
  // a right press is no drag: its default runs (the focusable element under it takes the focus)
  await page.evaluate(() => scene('<div id="f" tabindex="0" style="width:400px;height:200px"></div>'));
  const f = await page.evaluate(() => { const r = document.querySelector("#f").getBoundingClientRect(); return { x: r.left + 20, y: r.top + 20 }; });
  await page.mouse.move(f.x, f.y); await page.mouse.down({ button: "right" }); await page.mouse.up({ button: "right" });
  expect(await page.evaluate(() => document.activeElement.id)).toBe("f");
  // a drag from empty space across text selects nothing and leaves the page's focus where it was
  await page.evaluate(() => scene('<input id="in"><div style="height:60px"></div><p id="p" style="width:600px">Words a drag goes over, long enough to select</p>'));
  await page.focus("#in");
  const p = await page.evaluate(() => { const r = document.querySelector("#p").getBoundingClientRect(); return { x: 300, y: r.top - 30, tx: r.left + 10, ty: r.top + 10 }; });
  await page.mouse.move(p.x, p.y); await page.mouse.down(); await page.mouse.move(p.tx, p.ty, { steps: 8 }); await page.mouse.up();
  expect(await page.evaluate(() => [getSelection().toString(), document.activeElement.id])).toEqual(["", "in"]);
});

test("region gesture rule the vectors leave open: a press on a scrollbar starts no drag", async ({ browserName }) => {
  // headless Chrome hides scrollbars by default: this test launches its own Chrome with them
  const browser = await chromium.launch({ channel: "chrome", ignoreDefaultArgs: ["--hide-scrollbars"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await openSdk(page, BASE);
    await page.evaluate(sceneFn);
    await modeOn(page);
    const p = await page.evaluate(() => {
      scene('<div id="sc" style="width:300px;height:200px;overflow:scroll"><div style="height:2000px;width:280px"></div></div>',
        "#sc::-webkit-scrollbar{width:15px;height:15px} #sc::-webkit-scrollbar-thumb{background:#888}"); // a styled scrollbar is a classic one
      const e = document.querySelector("#sc"), r = e.getBoundingClientRect();
      return { x: r.left + e.clientWidth + 5, y: r.top + 50, gutter: r.width - e.clientWidth };
    });
    expect(p.gutter, "precondition: a classic scrollbar").toBeGreaterThan(5);
    // a real press on a scrollbar is captured by it, so the page sees no moves either way; a press event at the scrollbar's
    // coordinates (then moves) checks the SDK's own rule
    await page.evaluate(({ x, y }) => {
      const ev = (type, d, buttons) => new PointerEvent(type, { clientX: x - d, clientY: y + d, button: type === "pointermove" ? -1 : 0, buttons, pointerType: "mouse", bubbles: true });
      document.querySelector("#sc").dispatchEvent(ev("pointerdown", 0, 1)); dispatchEvent(ev("pointermove", 60, 1));
    }, p);
    await frames(page);
    expect(await sent(page, "comment.box")).toHaveLength(0);
    // the control: the same events inside the content start a box
    await page.evaluate(({ x, y }) => {
      const ev = (type, d, buttons) => new PointerEvent(type, { clientX: x - 100 - d, clientY: y + d, button: type === "pointermove" ? -1 : 0, buttons, pointerType: "mouse", bubbles: true });
      dispatchEvent(ev("pointerup", 60, 0));
      document.querySelector("#sc").firstChild.dispatchEvent(ev("pointerdown", 0, 1)); dispatchEvent(ev("pointermove", 60, 1));
    }, p);
    await frames(page);
    expect((await sent(page, "comment.box")).length).toBeGreaterThan(0);
  } finally { await browser.close(); }
  expect(browserName).toBe("chromium");
});

test("region pick rules the vectors leave open: the container walk, the comment target, covered children, labels", async ({ page }) => {
  await openSdk(page, BASE);
  await page.evaluate(sceneFn);
  const got = await page.evaluate(() => {
    const api = window.__anchors, out = {};
    const boxOf = (sel, d = {}) => { const r = document.querySelector(sel).getBoundingClientRect(); return { left: r.left + (d.left ?? 0), top: r.top + (d.top ?? 0), width: d.width ?? r.width, height: d.height ?? r.height }; };
    const pick = (B) => api.pickRegion(B, "nw")?.anchor ?? null;
    // the outermost covering ancestor, then down into exactly one covering child: two stacked children stop the descent
    scene('<div id="o" style="position:relative;width:400px;height:200px"><div id="c1" style="position:absolute;inset:0"></div><div id="c2" style="position:absolute;inset:0"></div></div>');
    out.stacked = pick(boxOf("#o", { left: 10, top: 10, width: 380, height: 180 }));
    // fractions are clamped to 0..1 (a box a little wider than its element)
    scene('<div id="cl" style="margin-left:50px;width:400px;height:200px"></div>');
    out.clamp = pick(boxOf("#cl", { left: -10, width: 420 })).region;
    // the looser 70 % rule, once
    scene('<div id="l" style="width:400px;height:200px"><div id="x" style="width:400px;height:150px"></div></div>');
    out.loose = pick(boxOf("#l")).path;
    scene('<div id="l" style="width:400px;height:200px"><div id="x" style="width:400px;height:150px"><div id="y" style="width:400px;height:145px"></div></div></div>');
    out.looseOnce = pick(boxOf("#l")).path;
    // only shown children: a visibility: hidden child is not descended into
    scene('<div id="v" style="width:400px;height:200px"><div id="h" style="visibility:hidden;width:400px;height:200px"></div></div>');
    out.hiddenChild = pick(boxOf("#v")).path;
    // the anchor is the container's comment target
    scene('<div id="t" data-comment-target style="width:400px;height:200px;padding:20px"><div id="ci" style="width:400px;height:200px"></div></div>');
    out.target = pick(boxOf("#ci")).path;
    // no region on the comment target (too small a share to survive 3 decimals): back to the container
    scene('<div id="w" data-comment-target style="width:40000px;height:100px"><div id="wc" style="width:100px;height:100px"></div></div>');
    out.backToContainer = pick(boxOf("#wc", { left: 24, top: 10, width: 13, height: 13 }));
    // covered children: at least half of their own area
    scene('<h1>Scene</h1><div id="k" style="width:300px;height:200px;display:flex"><div style="width:100px"></div><div style="width:100px"></div><div style="width:100px"></div></div>');
    out.half = pick(boxOf("#k", { width: 240 }));
    // the place alone when a covered child holds the heading that titles the element
    scene('<section id="s"><h2>Head two</h2><p>First para text</p><p>Second para text</p></section>');
    const s = document.querySelector("#s"), sp = s.children[1].getBoundingClientRect();
    out.titled = pick({ left: 0, top: s.getBoundingClientRect().top, width: 800, height: sp.bottom - s.getBoundingClientRect().top }).label;
    // one covered child: "1 element"
    scene('<h1>Scene</h1><div id="one" style="width:400px;height:200px"><div style="width:400px;height:60px"></div></div>');
    out.one = pick(boxOf("#one")).label;
    // no place: no label, even with covered children
    scene('<div id="np" style="width:400px;height:200px;display:flex"><div style="width:200px"></div><div style="width:200px"></div></div>');
    out.noPlace = pick(boxOf("#np"));
    return out;
  });
  expect(got.stacked).toMatchObject({ path: "#o", region: { kids: [0, 1] } });
  expect(got.clamp).toEqual({ x0: 0, y0: 0, x1: 1, y1: 1 });
  expect(got.loose).toBe("#x");
  expect(got.looseOnce).toBe("#x");
  expect(got.hiddenChild).toBe("#v");
  expect(got.target).toBe("#t");
  expect(got.backToContainer).toMatchObject({ path: "#wc", region: { x0: 0.24, y0: 0.1, x1: 0.37, y1: 0.23 } });
  expect(got.half.region.kids).toEqual([0, 1]);
  expect(got.half.label).toBe("Scene \u00b7 2 elements");
  expect(got.titled).toBe("Head two");
  expect(got.one).toBe("Scene \u00b7 1 element");
  expect(got.noPlace.region.kids).toEqual([0, 1]);
  expect(got.noPlace.label).toBeUndefined();
});

// The background region: a drag below a short page (the page's box covers less than 85 % of the drag's box). The only way to
// one in Salon, since regions come only from drags (no host-drawn boxes).
// Confirmed against the reference: the same two drags give exactly these anchors and rects.
test("region rule the vectors leave open: a drag below a short page is a background region", async ({ page }) => {
  await openSdk(page, BASE);
  await page.evaluate(sceneFn);
  await modeOn(page);
  await page.evaluate(() => scene("<h1>Short page</h1><p>Only a little content up here.</p>"));
  await page.mouse.move(300, 400); await page.mouse.down(); await page.mouse.move(600, 600, { steps: 4 }); await page.mouse.up();
  const pick = await onePick(page);
  const hr = await page.evaluate(() => { const r = document.documentElement.getBoundingClientRect(); return { top: r.top, left: r.left, width: r.width, height: r.height }; });
  expect(pick).toEqual({ anchor: { path: "", view: "00000000", x: 600 / 1280, y: 600 / 800, doc: { x: 600, y: 600 } }, rect: hr });
  // its rect is <html>'s plain client rect, not the page box: a narrow <html> of fixed height whose content overflows, and a drag
  // beside it (the page box is 3000 px high, the plain rect 800 px)
  await page.evaluate(() => { window.fromSdk.length = 0; scene('<div style="height:3000px"></div>', "html{width:300px;height:100%}"); });
  await page.mouse.move(600, 300); await page.mouse.down(); await page.mouse.move(900, 500, { steps: 4 }); await page.mouse.up();
  const narrow = await onePick(page);
  const nr = await page.evaluate(() => { const r = document.documentElement.getBoundingClientRect(); return { top: r.top, left: r.left, width: r.width, height: r.height, page: document.documentElement.scrollHeight }; });
  expect(nr.page, "precondition: the page box is taller than the plain rect").toBeGreaterThan(nr.height);
  expect(narrow).toEqual({ anchor: { path: "", view: "00000000", x: 900 / 1280, y: 500 / 800, doc: { x: 900, y: 500 } }, rect: { top: nr.top, left: nr.left, width: nr.width, height: nr.height } });
});

test("span rules the vectors leave open: no rects when the quote starts in an element that is not shown; only rects with a size", async ({ page }) => {
  await openSdk(page, BASE);
  await page.evaluate(helpers);
  await page.evaluate(sceneFn);
  const got = await page.evaluate(() => {
    const api = window.__anchors, out = {};
    scene('<p id="sp">Alpha <span style="opacity:0">hidden start</span> visible end of the paragraph text.</p>');
    const a = api.pickRange(window.textRange(document.querySelector("#sp"), 6, 26), 10, 10).anchor;
    out.hidden = api.resolveSpan(a);
    scene('<p id="zp">abc<b></b>def and more words to fingerprint it well</p>');
    const z = window.textRange(document.querySelector("#zp"), 0, 6), b = api.pickRange(z, 10, 10).anchor;
    out.zero = { span: api.resolveSpan(b), all: [...z.getClientRects()].map((q) => q.width) };
    return out;
  });
  expect(got.hidden).toEqual({ mode: "exact", rects: [], start: 6 });
  expect(got.zero.all.some((w) => w === 0), "precondition: the range has a zero-width rect").toBe(true);
  expect(got.zero.span.rects.length).toBe(got.zero.all.filter((w) => w > 0).length);
  expect(got.zero.span.rects.every((q) => q.width > 0 && q.height > 0)).toBe(true);
});

// After a pick the hover frame stays away until the pointer really moves (lead, 2026-12-08: in Claude no frame is visible while
// the composer is open). One case per pick: click, text range by mouse, region drag, the host's selection ask.
test("after a pick the hover frame stays away until the pointer moves (click, text range, region, host ask)", async ({ page }) => {
  await openSdk(page, BASE);
  await page.evaluate(helpers);
  await page.evaluate(sceneFn);
  await modeOn(page);
  await page.evaluate(() => scene('<h1>Frame</h1><p id="p" style="width:600px">Alpha paragraph with enough text to fingerprint</p><div id="box" style="width:400px;height:200px;background:#eee"></div>'));
  const frames_ = () => page.locator("html > div[aria-hidden]").count();
  const at = (sel, fx, fy) => page.evaluate(([s, x, y]) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left + r.width * x, y: r.top + r.height * y }; }, [sel, fx, fy]);
  const stillAway = async (p) => { // a "move" to the same point, as Chrome sends after layout changes: no frame
    await page.mouse.move(p.x, p.y);
    // (sent to the element under the point, like Chrome's own; a whole-pixel point, like a mouse event's)
    await page.evaluate(({ x, y }) => document.elementFromPoint(x, y).dispatchEvent(new MouseEvent("mousemove", { clientX: Math.trunc(x), clientY: Math.trunc(y), bubbles: true })), p);
    await frames(page);
    expect(await frames_()).toBe(0);
  };
  const backAfterMove = async (p) => { await page.mouse.move(p.x + 15, p.y + 5); await expect.poll(frames_).toBe(1); };
  let n = 0;
  const picked = async () => { n++; await expect.poll(async () => (await picks(page)).length).toBe(n); };

  // click
  const c = await at("#box", 0.5, 0.5);
  await page.mouse.move(c.x, c.y);
  await expect.poll(frames_).toBe(1);
  await page.mouse.click(c.x, c.y);
  await picked();
  expect(await frames_()).toBe(0);
  await stillAway(c);
  await backAfterMove(c);
  // a text range by mouse
  const [s, e] = [await at("#p", 0.02, 0.5), await at("#p", 0.4, 0.5)];
  await page.mouse.move(s.x, s.y); await page.mouse.down(); await page.mouse.move(e.x, e.y, { steps: 6 }); await page.mouse.up();
  await picked();
  expect((await picks(page)).at(-1).anchor.span).toBeTruthy();
  expect(await frames_()).toBe(0);
  await stillAway(e);
  await backAfterMove(e);
  // a region drag
  const [a, b] = [await at("#box", 0.1, 0.1), await at("#box", 0.8, 0.8)];
  await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move(b.x, b.y, { steps: 6 }); await page.mouse.up();
  await picked();
  expect((await picks(page)).at(-1).anchor.region).toBeTruthy();
  expect(await frames_()).toBe(0);
  await stillAway(b);
  await backAfterMove(b);
  // the host asks for the selection while the pointer rests on the box
  const h = await at("#box", 0.3, 0.3);
  await page.mouse.move(h.x, h.y);
  await expect.poll(frames_).toBe(1);
  await page.evaluate(() => { const r = window.textRange(document.querySelector("#p"), 16, 20); getSelection().removeAllRanges(); getSelection().addRange(r); window.toSdk({ kind: "comment.pickSelection" }); });
  await picked();
  expect(await frames_()).toBe(0);
  await stillAway(h);
  await backAfterMove(h);
});

// After a text-range pick the frame's own selection is hidden, not cleared (lead, 2026-12-08, as observed in Claude: while the
// composer is open the page shows only the shell's highlight; after Escape the selection is there as before). Compared in pixels:
// the paragraph with the hidden selection looks exactly like the paragraph with nothing selected.
test("after a text-range pick the selection is hidden, not cleared, until the shell stops showing the pick (or a press, a key, a new selection, comment mode off)", async ({ page }) => {
  await openSdk(page, BASE);
  await page.evaluate(helpers);
  await page.evaluate(sceneFn);
  await modeOn(page);
  await page.evaluate(() => scene('<h1>Veil</h1><p id="p" style="width:600px">Alpha paragraph with enough text to fingerprint and more words</p><div style="height:200px"></div>'));
  const clip = await page.evaluate(() => { const r = document.querySelector("#p").getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; });
  const shot = () => page.screenshot({ clip });
  const plain = await shot(); // nothing selected
  const at = (fx) => ({ x: clip.x + clip.width * fx, y: clip.y + clip.height / 2 });
  let n = 0;
  const pickByDrag = async () => { // from no selection (a press on selected text would start Chrome's text drag instead)
    await page.evaluate(() => getSelection().removeAllRanges());
    const [s, e] = [at(0.02), at(0.4)];
    await page.mouse.move(s.x, s.y); await page.mouse.down(); await page.mouse.move(e.x, e.y, { steps: 6 }); await page.mouse.up();
    n++; await expect.poll(async () => (await picks(page)).length).toBe(n);
    await frames(page);
    return (await picks(page)).at(-1).anchor;
  };
  const selected = () => page.evaluate(() => getSelection().toString());
  const locate = (anchors) => page.evaluate((a) => window.toSdk({ kind: "comment.locate", anchors: a }), anchors);
  const hidden = async () => Buffer.compare(await shot(), plain) === 0;

  // picked: the selection is still there, but it looks like nothing is selected; the shell's draft locate keeps it hidden
  const anchor = await pickByDrag();
  const quote = anchor.span.quote;
  expect(quote.length).toBeGreaterThan(5);
  expect(await selected()).toBe(quote);
  expect(await hidden()).toBe(true);
  await locate([{ id: "draft:pin", anchor }]);
  await frames(page);
  expect(await hidden()).toBe(true);
  // a saved thread with the very same range is located beside the draft: still hidden while the draft is there
  await locate([{ id: "existing", anchor }, { id: "draft:pin", anchor }]);
  await frames(page);
  expect(await hidden()).toBe(true);
  // Escape in the shell: its locate keeps the saved thread but no longer asks for the draft, and the selection shows again,
  // unchanged (second review L1: decided by the draft's id, not by any matching anchor)
  await locate([{ id: "existing", anchor }]);
  await frames(page);
  expect(await selected()).toBe(quote);
  expect(await hidden(), "control: a visible selection changes the pixels").toBe(false);

  // the other ways back: comment mode off; a key in the frame; a new selection
  await pickByDrag();
  expect(await hidden()).toBe(true);
  await page.evaluate(() => window.toSdk({ kind: "comment.mode", on: false }));
  await expect.poll(hidden).toBe(false);
  expect(await selected()).toBe(quote);
  await modeOn(page);
  await pickByDrag();
  expect(await hidden()).toBe(true);
  await page.keyboard.press("Shift");
  await expect.poll(hidden).toBe(false);
  await pickByDrag();
  expect(await hidden()).toBe(true);
  await page.evaluate(() => { const r = window.textRange(document.querySelector("#p"), 0, 5); getSelection().removeAllRanges(); getSelection().addRange(r); });
  await expect.poll(hidden).toBe(false);
  // a press in the frame: on empty space below the text it changes no selection (a drag would start there), so only the press
  // itself brings the selection back
  await pickByDrag();
  expect(await hidden()).toBe(true);
  const below = { x: clip.x + 100, y: clip.y + clip.height + 100 };
  await page.mouse.move(below.x, below.y); await page.mouse.down();
  await expect.poll(hidden).toBe(false);
  expect(await selected()).toBe(quote);
  await page.mouse.up();
});
