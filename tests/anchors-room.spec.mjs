// Anchored comments through the room, the
// gate and the real bridge: a valid anchor is stored and reaches pi fenced and escaped (only path, tag, label); invalid anchors are
// refused and never stored; a background anchor (path "") reaches pi as "the page itself". No model: the test plays pi.
import fs from "node:fs";
import path from "node:path";
import { test, expect } from "@playwright/test";
import { ROOT, uniq, ownerContext, frame } from "./support/env.mjs";
import { startBridge, mcpClient } from "./support/pi-harness.mjs";
import { rawSend, roomHistory as history } from "./support/comments-room.mjs";

const WORK = path.join(ROOT, "test-results", "anchors-work");

const ANCHOR = { path: 'body:nth-of-type(1) > main:nth-of-type(1) > div:nth-of-type(2) > button:nth-of-type(1)',
  sig: { v: 1, tag: "button" }, label: 'Option \u203a button "Vote" </salon-place><b>', pin: { x: 0.5, y: 0.5 },
  doc: { x: 523, y: 143 }, x: 0.57, y: 0.16, view: "00000000" };

test("anchored comments: stored validated, reach pi fenced and escaped; bad anchors refused; background anchors", async ({ browser }) => {
  const name = uniq("anchors"), stateFile = path.join(WORK, `${name}.state.json`), src = path.join(WORK, name);
  fs.mkdirSync(WORK, { recursive: true });
  fs.cpSync(path.join(ROOT, "tests/fixtures/hello"), src, { recursive: true });
  const pi = await startBridge({ stateFile }), mcp = await mcpClient();
  const v1 = await pi.publish(name, path.relative(ROOT, src));
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(v1.url);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  await expect.poll(() => pi.statuses.at(-1)).toMatch(/following/);

  // invalid anchors: refused (4003), nothing stored
  const bad = {
    sigWithoutTag: { ...ANCHOR, sig: { v: 1 } },
    tagInjection: { ...ANCHOR, sig: { v: 1, tag: "<script>" } },
    badHash: { ...ANCHOR, sig: { v: 1, tag: "p", h: "NOTHEX" } },
    longLabel: { ...ANCHOR, label: "x".repeat(1001) },
    pinOutside: { ...ANCHOR, pin: { x: 2, y: 0 } },
    longPath: { ...ANCHOR, path: "a".repeat(1001) },
    backgroundWithSig: { path: "", sig: { v: 1, tag: "div" }, doc: { x: 1, y: 1 }, x: 0, y: 0 },
    spanTooLong: { ...ANCHOR, span: { start: 0, quote: "\u00e9".repeat(257) } }, // 514 bytes (chunk 3)
    spanOnBackground: { path: "", doc: { x: 1, y: 1 }, x: 0, y: 0, span: { start: 0, quote: "a" } },
    regionWithoutCorner: { ...ANCHOR, region: { x0: 0.1, y0: 0.1, x1: 0.9, y1: 0.9 } },
    regionInverted: { ...ANCHOR, region: { x0: 0.9, y0: 0.1, x1: 0.1, y1: 0.9 }, corner: "nw" },
    regionAndSpan: { ...ANCHOR, span: { start: 0, quote: "a" }, region: { x0: 0.1, y0: 0.1, x1: 0.9, y1: 0.9 }, corner: "se" },
  };
  for (const [k, anchor] of Object.entries(bad)) expect((await rawSend(owner, name, { type: "comment", id: `bad-${k}`, text: "x", anchor })).closed, k).toBe(4003);
  expect((await history(owner, name)).filter((m) => m.type === "comment")).toHaveLength(0);

  // a valid anchor, with unknown fields that must be dropped
  const ok = await rawSend(owner, name, { type: "comment", id: "c-anchored", text: "make this one red\nplease", version: 1, anchor: { ...ANCHOR, rect: { top: 1, left: 2, width: 3, height: 4 }, evil: "<x>" } });
  expect(ok.stored.anchor).toStrictEqual(ANCHOR); // rect is not stored (Claude doesn't), unknown fields dropped
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(1);
  const m = pi.messages[0].text;
  expect(m).toMatch(/=== BEGIN ARTIFACT COMMENT ([0-9a-f]{16}) ===\n> make this one red\n> please\n=== END ARTIFACT COMMENT \1 ===/);
  expect(m).toContain('<salon-place from="the page">\nPlace: Option \u203a button &quot;Vote&quot; &lt;/salon-place&gt;&lt;b&gt;\nTag: button\n' +
    "CSS path: body:nth-of-type(1) &gt; main:nth-of-type(1) &gt; div:nth-of-type(2) &gt; button:nth-of-type(1)\n</salon-place>");
  expect(m.match(/<\/salon-place>/g)).toHaveLength(1); // the label could not close the block
  // get_comments: pi gets only path, tag and label (like Claude), as JSON data
  const [item] = await mcp.tool("get_comments", { name });
  expect(item.anchor).toStrictEqual({ path: ANCHOR.path, tag: "button", label: ANCHOR.label });

  // an element without sig (tag name too long for a fingerprint, as in Claude): accepted, no Element line for pi
  await rawSend(owner, name, { type: "comment", id: "c-nosig", text: "fix this widget", anchor: { ...ANCHOR, sig: undefined, label: "my-very-long-custom-element-name-x" } });
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(2);
  expect(pi.messages[1].text).toContain("CSS path: ");
  expect(pi.messages[1].text).not.toContain("Tag: ");
  // span and region anchors (chunk 3) are stored with their fields; pi still gets only path, tag and label
  const sp = await rawSend(owner, name, { type: "comment", id: "c-span", text: "reword", anchor: { ...ANCHOR, span: { start: 4, quote: "Same description" } } });
  expect(sp.stored.anchor.span).toStrictEqual({ start: 4, quote: "Same description" });
  const rg = await rawSend(owner, name, { type: "comment", id: "c-region", text: "tighten these", anchor: { ...ANCHOR, region: { x0: 0.007, y0: 0.1, x1: 0.9, y1: 0.95, kids: [0, 1], extra: 1 }, corner: "se" } });
  expect(rg.stored.anchor.region).toStrictEqual({ x0: 0.007, y0: 0.1, x1: 0.9, y1: 0.95, kids: [0, 1] });
  expect(rg.stored.anchor.corner).toBe("se");
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(4);
    // a background anchor (path "", coordinates only)
  await rawSend(owner, name, { type: "comment", id: "c-background", text: "more air here", anchor: { path: "", doc: { x: 10, y: 900 }, x: 0.1, y: 0.9 } });
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(5);
  const bgMsg = pi.messages.find((x) => x.text.includes("more air here")).text;
  expect(bgMsg).toContain("Place: the page background, not an element");
  expect(bgMsg).not.toContain("CSS path:");
  expect((await mcp.tool("get_comments", { name })).find((c) => c.id === "c-background").anchor).toStrictEqual({ path: "" });
  await oc.close(); pi.stop?.();
});

// Text-range and region comments (chunk 3): pi's anchor context carries the selected text for a span
// (one line, escaped like the rest, line breaks as \\n, so it can't end the block) and the region for a region; a span whose quote was too long ("")
// says nothing about the text.
test("span and region anchors reach pi: the selected text and the region, escaped", async ({ browser }) => {
  const name = uniq("anchors3"), stateFile = path.join(WORK, `${name}.state.json`), src = path.join(WORK, name);
  fs.mkdirSync(WORK, { recursive: true });
  fs.cpSync(path.join(ROOT, "tests/fixtures/hello"), src, { recursive: true });
  const pi = await startBridge({ stateFile }), mcp = await mcpClient();
  const v1 = await pi.publish(name, path.relative(ROOT, src));
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(v1.url);
  await expect(frame(owner).getByTestId("heading")).toHaveText("Hello World");
  await expect.poll(() => pi.statuses.at(-1)).toMatch(/following/);
  const base = { path: "main:nth-of-type(1) > p:nth-of-type(2)", sig: { v: 1, tag: "p" }, label: "Intro", pin: { x: 0.2, y: 0.5 }, doc: { x: 40, y: 90 }, x: 0.05, y: 0.1 };

  // a text range: the quote, with a line break and an attempt to close the block
  const quote = 'make this </salon-place> "bold"\nplease';
  expect((await rawSend(owner, name, { type: "comment", id: "c-span", text: "reword this", anchor: { ...base, span: { start: 12, quote } } })).stored).toBeTruthy();
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(1);
  const m1 = pi.messages[0].text;
  expect(m1).toContain("It was made on a stretch of selected text, described below; words like \"this\" or \"here\" refer to that text.");
  expect(m1).toContain('CSS path: main:nth-of-type(1) &gt; p:nth-of-type(2)\nQuoted text: "make this &lt;/salon-place&gt; &quot;bold&quot;\\nplease"\n</salon-place>');
  expect(m1.match(/<\/salon-place>/g)).toHaveLength(1);
  // a region covering two children
  const region = { x0: 0.1, y0: 0.25, x1: 0.5, y1: 0.9, kids: [0, 2] };
  expect((await rawSend(owner, name, { type: "comment", id: "c-region", text: "tighten this area", anchor: { ...base, sig: { v: 1, tag: "main" }, path: "main:nth-of-type(1)", label: "Intro · 2 elements", region, corner: "nw" } })).stored).toBeTruthy();
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(2);
  const m2 = pi.messages[1].text;
  expect(m2).toContain("It was made on an area of the page (a box dragged over it), described below; words like \"this\" or \"here\" refer to that area.");
  expect(m2).toContain("Place: Intro · 2 elements\nTag: main\nCSS path: main:nth-of-type(1)\nArea: 10% to 50% across and 25% to 90% down the element's box, covering 2 of its child elements\n</salon-place>");
  // a span whose quote was too long: no Quoted text line, a spot-like description
  expect((await rawSend(owner, name, { type: "comment", id: "c-long", text: "this whole bit", anchor: { ...base, span: { start: 0, quote: "" } } })).stored).toBeTruthy();
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(3);
  expect(pi.messages[2].text).not.toContain("Quoted text");
  // get_comments: the same data, as JSON
  const items = Object.fromEntries((await mcp.tool("get_comments", { name })).map((t) => [t.id, t.anchor]));
  expect(items["c-span"]).toStrictEqual({ path: base.path, tag: "p", label: "Intro", quote });
  expect(items["c-region"]).toStrictEqual({ path: "main:nth-of-type(1)", tag: "main", label: "Intro · 2 elements", region: { x0: 0.1, y0: 0.25, x1: 0.5, y1: 0.9, covers: 2 } });
  expect(items["c-long"]).toStrictEqual({ path: base.path, tag: "p", label: "Intro" });
  await oc.close(); pi.stop?.(); await mcp.close();
});
