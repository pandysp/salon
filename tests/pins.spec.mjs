// Comment pins: the owner switches comment mode on, clicks an
// element inside the sandboxed frame, and the pinned composer's comment (with the element's anchor; 2026-12-07) lands in the comments
// room; a link visitor (no comment right) gets no comment mode.
import { test, expect } from "@playwright/test";
import { roomHistory } from "./support/comments-room.mjs";
import path from "node:path";
import { APP, ROOT, uniq, publish, ownerApi, ownerContext, frame, EVIDENCE, OWNER_NAME, openComments } from "./support/env.mjs";
import { startBridge, mcpClient } from "./support/pi-harness.mjs";

test("comment pins: owner picks an element in the frame, the anchored comment lands in the room; a link visitor has no comment mode", async ({ browser }) => {
  const name = uniq("pins");
  await publish(name, "tests/fixtures/hello", "pins v1");
  const url = (await ownerApi(`/api/artifacts/${name}/sharing`, { mode: "link" })).body.url;

  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const O = frame(owner);
  await expect(O.getByTestId("heading")).toHaveText("Hello World");
  await expect(owner.getByTestId("comment-pin")).toHaveCount(0);

  // comment mode on: the SDK in the frame frames what the mouse is over; a click picks it instead of acting
  await owner.getByTestId("comment-mode").click();
  await expect(owner.getByTestId("comment-mode")).toHaveAttribute("aria-pressed", "true");
  await O.getByTestId("heading").hover();
  // the SDK's hover frame sits on the heading (2 px outside it)
  const hb = await O.getByTestId("heading").boundingBox();
  await expect.poll(async () => { const f = await O.locator("html > div[aria-hidden]").boundingBox(); return f && [f.x - hb.x, f.y - hb.y, f.width - hb.width, f.height - hb.height].map(Math.round); }).toEqual([-2, -2, 4, 4]);
  await owner.screenshot({ path: `${EVIDENCE}/comment-pins-hover.png` });
  await O.getByTestId("heading").click();
  const pin = owner.getByTestId("comment-pin");
  await expect(pin).toBeVisible();
  await expect(pin.getByTestId("comment-pin-location")).toBeVisible(); // the anchor's label, Claude-style; its exact text is the anchor vectors' job
  await expect(pin.getByTestId("comment-pin-agent")).toBeChecked(); // default on: The owner's comments reach pi unless he unticks it (test below)
  // pinned at the element: just below the heading, inside the frame's area
  const [h, p] = [await O.getByTestId("heading").boundingBox(), await pin.boundingBox()];
  expect(Math.abs(p.y - (h.y + h.height + 6))).toBeLessThan(4);
  expect(Math.abs(p.x - h.x)).toBeLessThan(4);
  // the controls as in Claude: a round send arrow, no Cancel (Escape closes it, tests/pins.spec "remembers")
  await expect(pin.getByRole("button", { name: "Comment" })).toHaveClass(/send/);
  await expect(pin.getByRole("button", { name: "Cancel" })).toHaveCount(0);
  // composer details like Claude's (2026-12-08): while its field has focus the card has a thin blue frame; the send arrow is plain (no
  // filled circle) and grey while the field is empty (dark once there is text is inferred, not pinned)
  const css = (loc, ...props) => loc.evaluate((el, ps) => ps.map((p) => getComputedStyle(el)[p]), props);
  const send = pin.getByTestId("comment-pin-send");
  await expect(pin.getByTestId("comment-pin-input")).toBeFocused();
  expect(await css(pin, "borderTopColor")).toStrictEqual(["rgb(37, 99, 235)"]);
  expect(await css(send, "color", "backgroundColor")).toStrictEqual(["rgb(201, 197, 188)", "rgba(0, 0, 0, 0)"]);
  await pin.getByTestId("comment-pin-input").fill("make the heading bigger");
  await pin.getByTestId("comment-pin-input").evaluate((t) => t.blur());
  expect(await css(pin, "borderTopColor")).toStrictEqual(["rgb(231, 228, 221)"]); // no focus inside: the usual line
  await pin.getByTestId("comment-pin-input").focus();
  // the focused field has no border and no focus ring, like Claude's (an orange ring read like an error; lead, 2026-12-08)
  await expect(pin.getByTestId("comment-pin-input")).toBeFocused();
  expect(await pin.getByTestId("comment-pin-input").evaluate((t) => { const c = getComputedStyle(t); return [c.outlineStyle, c.borderTopWidth, c.borderBottomWidth]; })).toStrictEqual(["none", "0px", "0px"]);
  await owner.screenshot({ path: `${EVIDENCE}/comment-pins-composer.png` });
  await pin.getByTestId("comment-pin-send").click();

  // it lands in the comments room with its anchor (path, sig, label, …); the text is only the person's words
  await expect(owner.getByTestId("comment-pin")).toHaveCount(0);
  await expect(owner.getByTestId("comment-mode")).toHaveAttribute("aria-pressed", "false");
  await expect(owner.getByTestId("thread-author").last()).toHaveText(OWNER_NAME); // author line, then the words with the @pi chip
  await expect(owner.getByTestId("comment").last()).toHaveText("@pi make the heading bigger");
  await expect(owner.locator('[data-testid="thread"]').last()).toHaveAttribute("data-for-pi", "true");
  await owner.waitForTimeout(300); // the panel's slide-in, for the screenshot
  await owner.screenshot({ path: `${EVIDENCE}/comment-pins-sent.png` });
  const stored = (await roomHistory(owner, name)).filter((m) => m.type === "comment");
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({ type: "comment", from: "owner", text: "make the heading bigger", version: 1,
    anchor: { sig: { tag: "h1" } } });
  expect(Object.keys(stored[0]).sort()).toEqual(["anchor", "from", "id", "seq", "text", "ts", "type", "version"]);

  // comment mode is off again: the page's own clicks act normally (no frame, no pick)
  await O.getByTestId("heading").click();
  await expect(owner.getByTestId("comment-pin")).toHaveCount(0);

  // the thread menu's Edit field looks like the composer's (as in Claude, 2026-12-08): a plain field, the thin blue frame while focused
  await owner.locator('[data-testid="thread"]').last().getByTestId("thread-card-menu").click();
  await owner.locator('[data-testid="thread"]').last().getByTestId("thread-menu-edit").click();
  const editField = owner.locator('[data-testid="thread"]').last().getByTestId("thread-edit-input");
  await expect(editField).toBeFocused();
  expect(await editField.evaluate((t) => { const c = getComputedStyle(t), f = getComputedStyle(t.closest(".edit-box")); return [c.outlineStyle, c.borderTopWidth, f.borderTopColor]; }))
    .toStrictEqual(["none", "0px", "rgb(37, 99, 235)"]);
  await owner.screenshot({ path: `${EVIDENCE}/menu-edit.png` });
  await owner.keyboard.press("Escape");

  // a link visitor has no comment right: no comment mode, no comments
  const vc = await browser.newContext(), visitor = await vc.newPage();
  await visitor.goto(url);
  await expect(frame(visitor).getByTestId("heading")).toHaveText("Hello World");
  await expect(visitor.getByTestId("comment-mode")).toHaveCount(0);
  await expect(visitor.getByTestId("comments-toggle")).toHaveCount(0);
  await visitor.screenshot({ path: `${EVIDENCE}/comment-pins-visitor.png` });
  await Promise.all([oc.close(), vc.close()]);
});

// "Send to agent": the owner unticks the pin's box, the comment
// stays out of pi's view (bridge push and get_comments) and can be forwarded later; a ticked one reaches pi as before.
test("pin agent toggle: an unticked owner comment does not reach pi until forwarded; a ticked one does", async ({ browser }) => {
  const name = uniq("pinagent");
  await publish(name, "tests/fixtures/hello", "pin agent v1");
  const pi = await startBridge({ stateFile: path.join(ROOT, "test-results", `${name}.state.json`) });
  expect(await pi.follow(name)).toBe(`following ${name}`);
  const mcp = await mcpClient();
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const O = frame(owner);
  await expect(O.getByTestId("heading")).toHaveText("Hello World");
  await expect.poll(() => pi.statuses.at(-1)).toMatch(/following/);
  const pinComment = async (text, agent) => {
    await owner.getByTestId("comment-mode").click();
    await O.getByTestId("heading").click();
    const pin = owner.getByTestId("comment-pin");
    // the box starts with the owner's last choice (first use: checked; chunk 3)
    if (agent) await pin.getByTestId("comment-pin-agent").check(); else await pin.getByTestId("comment-pin-agent").uncheck();
    await pin.getByTestId("comment-pin-input").fill(text);
    if (!agent) await owner.screenshot({ path: `${EVIDENCE}/pin-agent-unticked.png` });
    await pin.getByTestId("comment-pin-send").click();
    return owner.locator('[data-testid="thread"]', { hasText: text });
  };

  // unticked: stored with forPi: false, not for pi in the shell, nothing pushed, nothing in get_comments
  const held = await pinComment("HELD: just a note to self", false);
  await expect(held).toHaveAttribute("data-for-pi", "false");
  await expect(held.getByTestId("comment-forward")).toBeVisible();
  const stored = (await roomHistory(owner, name)).filter((m) => m.type === "comment");
  expect(stored).toMatchObject([{ from: "owner", forPi: false, text: "HELD: just a note to self", anchor: { sig: { tag: "h1" } } }]); // no quote since anchors (ec-impl)
  await owner.waitForTimeout(1000);
  expect(pi.messages.length).toBe(0);
  expect(await mcp.tool("get_comments", { name })).toEqual([]);
  // the Comments panel's box works the same way (the panel is open after a pinned comment); it starts with the last choice: unchecked
  await expect(owner.getByTestId("comment-agent")).not.toBeChecked();
  await owner.getByTestId("comment-input").fill("PANEL: also just for me");
  await owner.getByTestId("comment-send").click();
  await expect(owner.locator('[data-testid="thread"]', { hasText: "PANEL: also just for me" })).toHaveAttribute("data-for-pi", "false");

  // ticked: reaches pi as today
  const sent = await pinComment("SENT: make it blue", true);
  await expect(sent).toHaveAttribute("data-for-pi", "true");
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(1);
  expect(pi.messages[0].text).toContain("SENT: make it blue");
  expect(pi.messages[0].text).not.toMatch(/HELD|PANEL/);

  // the held one can be forwarded later, like a guest's; then pi gets it (by the owner: the bridge names no one)
  await held.getByTestId("comment-forward").click();
  await expect(held).toHaveAttribute("data-for-pi", "true");
  await expect.poll(() => pi.messages.length, { timeout: 5000 }).toBe(2);
  expect(pi.messages[1].text).toContain("Written by the owner, on v1.");
  expect(pi.messages[1].text).toContain("> HELD: just a note to self");
  expect((await mcp.tool("get_comments", { name })).map((c) => c.text)).toEqual(["SENT: make it blue", "HELD: just a note to self"]);
  await owner.screenshot({ path: `${EVIDENCE}/pin-agent-forwarded.png` });
  pi.stop();
  await Promise.all([mcp.close(), oc.close()]);
});

// "Send to agent" on new comments remembers the owner's last choice in this browser (observed in Claude: after one comment sent unchecked,
// new composers start unchecked; lead's brief, chunk 3). First use: checked. Reply boxes keep their rule.
test("Send to agent remembers the last choice: first use checked, then the last sent choice, also after a reload; reply boxes keep their rule", async ({ browser }) => {
  const name = uniq("agentpref");
  await publish(name, "tests/fixtures/hello", "agent pref v1");
  const oc = await ownerContext(browser), owner = await oc.newPage();
  await owner.goto(`${APP}/v/${name}`);
  const O = frame(owner);
  await expect(O.getByTestId("heading")).toHaveText("Hello World");
  const openPin = async () => {
    await owner.getByTestId("comment-mode").click();
    await O.getByTestId("heading").click();
    await expect(owner.getByTestId("comment-pin")).toBeVisible();
    return owner.getByTestId("comment-pin-agent");
  };
  const send = async (text) => {
    await owner.getByTestId("comment-pin-input").fill(text);
    await owner.getByTestId("comment-pin-send").click();
    await expect(owner.locator('[data-testid="thread"]', { hasText: text })).toHaveCount(1);
  };
  const box = await openPin();
  await expect(box).toBeChecked(); // first use
  await box.uncheck();
  await send("first, kept from pi");
  await expect(owner.getByTestId("comment-agent")).not.toBeChecked(); // the panel composer follows
  await expect(await openPin()).not.toBeChecked(); // the next pin starts unchecked
  await owner.keyboard.press("Escape"); // no Cancel button (as in Claude): Escape closes the composer
  await expect(owner.getByTestId("comment-pin")).toHaveCount(0);
  await owner.getByTestId("comment-mode").click();
  await owner.reload();
  await expect(O.getByTestId("heading")).toHaveText("Hello World");
  const again = await openPin();
  await expect(again).not.toBeChecked(); // kept in this browser
  await again.check();
  await send("second, for pi");
  await owner.reload();
  await expect(O.getByTestId("heading")).toHaveText("Hello World");
  await expect(await openPin()).toBeChecked();
  await owner.keyboard.press("Escape");
  await expect(owner.getByTestId("comment-pin")).toHaveCount(0);
  await owner.getByTestId("comment-mode").click();
  // the reply box keeps its own rule: checked in a thread pi has, whatever the last choice was
  await owner.evaluate((k) => localStorage.setItem(k, "false"), "salon:send-to-agent:owner");
  await owner.reload();
  await openComments(owner);
  const forPi = owner.locator('[data-testid="thread"]', { hasText: "second, for pi" }), held = owner.locator('[data-testid="thread"]', { hasText: "first, kept from pi" });
  await forPi.getByTestId("thread-replies-toggle").click();
  await held.getByTestId("thread-replies-toggle").click();
  await expect(forPi.getByTestId("thread-reply-agent")).toBeChecked();
  await expect(held.getByTestId("thread-reply-agent")).not.toBeChecked();
  await expect(owner.getByTestId("comment-agent")).not.toBeChecked(); // and the panel composer starts from the stored choice
  await oc.close();
});
