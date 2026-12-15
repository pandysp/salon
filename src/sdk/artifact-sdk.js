// artifact-sdk.js: the only way an artifact talks to the platform. Plain JS, no framework, served by the content host at
// /_sdk/artifact-sdk.js; load it with a classic <script> before your app script. It talks to the shell (the trusted page that
// embeds the artifact) over a MessageChannel; the shell decides what is allowed. The artifact has no network access (CSP).
//
//   artifact.ready                  Promise, resolves once the shell answered (viewer is known)
//   artifact.viewer                 { id, kind: "owner" | "guest" | "link", name } (null until ready). "link" = a link
//                                   visitor (only the link, no grant; id and name null): it receives the room, but
//                                   room.send does nothing, so hide inputs then (R10)
//     .canWrite                     true if room.send reaches the room: show inputs (e.g. vote buttons) only then. Link visitors
//                                   get true while the owner's switch "link visitors may write" is on; each browser is then one
//                                   `from` ("v:…"), but one vote per phone is best effort (a new browser = a new id). (R11)
//   artifact.room                   the artifact's shared room, same shape as the bake-off room-client:
//     .send(obj)                    obj: a JSON object; `type` must not start with "$". The server stamps seq, ts and `from`.
//                                   A version that declares viewer tools has a read-only room (DoD 6: one viewer's data must
//                                   not reach another); a send closes the socket (4003).
//     .onMessage(cb) -> unsubscribe cb({ type: "history", messages }) first (and again after every reconnect or rollback),
//                                   then every message as the room broadcasts it
//     .onStatus(cb)  -> unsubscribe cb("connecting" | "connected" | "closed"), called at once with the current status
//   artifact.tools.call(name, args) Promise<{ ok, result? , error?, message? }>; only tools declared in the manifest work.
//                                   result = the MCP result ({ content: [{ type: "text", text }], structuredContent? }).
//                                   Owner tools take no args (pinned in the manifest). error (chunk 3):
//                                   "declined" (the viewer said no to this page's tools), "not_connected" (the shell shows a
//                                   connect link), "owner_not_connected" (an owner query whose server the owner has not connected), "consent_required", "not_declared", "args_pinned", "not_read_only",
//                                   "unknown_tool", "upstream_error", "view_only" (link visitors; R10)
//
// Comment mode: the shell may switch the page into comment mode ("comment.mode"
// over the port). Then the SDK frames the hovered element and a click picks it instead of acting: it sends the shell
// { kind: "comment.pick", anchor, rect }, never HTML. anchor = where the comment was made (path, sig, label, pin, …; built by
// ./anchor.js, shape checked by checkAnchor in src/worker/comments.js), rect = the picked element's box in frame coordinates,
// only to place the composer. A click on the page background gives an anchor without an element (path ""). Mark an element
// with data-comment-target to have clicks inside it pick the whole element. Pages need no code for this.
// (anchor and data-comment-target:, ec-impl)
// Markers (ec-impl, chunk 2; protocol by the lead): the shell sends
// { kind: "comment.locate", anchors: [{ id, anchor }] } (the whole set, replacing the previous one; may be empty) while comment mode
// is on; turning comment mode off drops the set and stops watching the page (markers show only in comment mode). The SDK finds
// each anchor on the page as it is now (./anchor.js resolveAnchor) and answers { kind: "comment.located", at: [{ id, x, y } |
// { id, hidden: true }] }, x/y = the marker point in frame viewport coordinates. It answers after every locate, and again when
// the page changes (DOM mutations, resize, scroll), at most once per animation frame and only when an entry changed.
// This file is an ES module only for the build: scripts/build.mjs bundles it with ./anchor.js into one classic script.
//
// Pages are single-page apps: navigating the frame to another origin is blocked (the shell's CSP frame-src), and a reload or
// a navigation within the content host loses the SDK connection. Use buttons and keyboard handlers, not <form> submission
// (the sandbox blocks form submission).
import { commentTarget, cornerOf, markerPoint, pickAnchor, pickRangeOnce, pickRegion, pickSelection, regionDragAllowed, resolveSpan, sameRange } from "./anchor.js";

(() => {
  if (window.artifact) return;
  let port = null, status = "connecting", log = [], nextId = 1, readyResolve;
  const queue = [], msgCbs = new Set(), statusCbs = new Set(), pending = new Map();
  const post = (m) => (port ? port.postMessage(m) : queue.push(m));
  const setStatus = (s) => { status = s; statusCbs.forEach((cb) => cb(s)); };
  const deliver = (m) => {
    if (m.type === "history") log = m.messages.slice();
    else log.push(m);
    msgCbs.forEach((cb) => cb(m));
  };
  // ---- comment mode: frame the hovered element; a click sends its anchor and box to the shell ----
  let picking = false, box = null;
  const frameOf = (el) => {
    if (!box) {
      box = document.createElement("div");
      box.setAttribute("aria-hidden", "true");
      box.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #2563eb;border-radius:4px;background:rgba(37,99,235,.08);box-sizing:border-box";
    }
    if (!el) return box.remove();
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { left: `${r.left - 2}px`, top: `${r.top - 2}px`, width: `${r.width + 4}px`, height: `${r.height + 4}px` });
    document.documentElement.appendChild(box);
  };
  // the element a click would pick (the page background is not framed)
  const target = (e) => (e.target instanceof Element && e.target !== document.documentElement && e.target !== document.body ? commentTarget(e.target) : null);
  // After a pick the frame stays away (the shell's composer is open) until the pointer really moves: Chrome also sends
  // mousemove without movement (e.g. after layout changes), so a move to the same point does not bring it back. The point
  // comes from the release too (no mousemove during a region drag); mouse events have whole pixels, hence "under 1 px".
  // (ec-impl; as in Claude: no frame while the composer is open)
  let pointer = null, heldAt = null;
  const track = (e) => { pointer = { x: e.clientX, y: e.clientY }; };
  const onMove = (e) => {
    track(e);
    if (heldAt && Math.abs(heldAt.x - e.clientX) < 1 && Math.abs(heldAt.y - e.clientY) < 1) return;
    heldAt = null;
    if (!drag) frameOf(target(e));
  };
  // A click picks the element under it, unless a text selection or a region drag just ended there (its pick is made already).
  let swallowClick = false;
  const pickOut = (pick) => {
    if (!pick) return;
    post({ kind: "comment.pick", anchor: pick.anchor, rect: pick.rect });
    frameOf(null);
    heldAt = pointer ?? { x: NaN, y: NaN };
    if (pick.anchor.span) veil(pick.anchor);
  };
  // After a text-range pick the frame's own selection is hidden, not cleared (as in Claude: while the composer is open the page
  // shows only the shell's highlight; after Escape the selection is there as before). It shows again on the next press or key
  // in the frame, when the selection changes, or when the shell's comment.locate no longer asks for the picked anchor (it asks
  // while it draws the draft's highlight; comment mode off drops the whole set). (ec-impl)
  let veiled = null, veilStyle = null; // veiled: { range, anchor } of the pick
  // the id under which the shell locates the pick it is composing (its draft); a saved thread with the same range does not count
  // (second review L1, 2026-12-08)
  const DRAFT = "draft:pin";
  const veil = (anchor) => {
    const range = currentRange();
    if (!range) return;
    veilStyle ??= Object.assign(document.createElement("style"), { textContent: "::selection{background-color:transparent!important}" });
    (document.head ?? document.documentElement).appendChild(veilStyle);
    veiled = { range: range.cloneRange(), anchor };
  };
  const unveil = () => { if (veiled) { veiled = null; veilStyle.remove(); } };
  const samePick = (a, b) => a.path === b.path && a.span?.start === b.span?.start && a.span?.quote === b.span?.quote;
  const onSelectionChange = () => { if (veiled && !sameRange(currentRange(), veiled.range)) unveil(); };
  const onClick = (e) => {
    e.preventDefault(); e.stopImmediatePropagation();
    if (swallowClick) { swallowClick = false; return; }
    if (!(e.target instanceof Element)) return;
    pickOut(pickAnchor(e.target, e.clientX, e.clientY));
  };
  const block = (e) => { e.preventDefault(); e.stopImmediatePropagation(); }; // the page's own handlers must not act on the pick
  const hide = (e) => e.stopImmediatePropagation(); // the page's handlers don't get the press; its default (selecting text) may run

  // ---- text ranges (chunk 3, ec-impl): a press that makes or changes a selection picks it on release
  let selAtDown = null;
  const currentRange = () => { const sel = getSelection(); return sel && sel.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null; };

  // ---- region drags (chunk 3): press on empty space (or with Shift) and drag; the host draws the live box ----
  let drag = null, boxSent = null, boxQueued = false; // drag: { sx, sy (document coords of the start), x, y (pointer, viewport), target, live }
  const dragBox = () => {
    const sx = drag.sx - scrollX, sy = drag.sy - scrollY;
    return { rect: { top: Math.min(sy, drag.y), left: Math.min(sx, drag.x), width: Math.abs(drag.x - sx), height: Math.abs(drag.y - sy) }, corner: cornerOf(sx, sy, drag.x, drag.y) };
  };
  const sendBox = () => { // at most once per frame, only when the box changed
    boxQueued = false;
    if (!drag?.live) return;
    const b = dragBox(), key = JSON.stringify(b);
    if (key !== boxSent) { boxSent = key; post({ kind: "comment.box", box: b }); }
  };
  const moved = () => {
    if (!drag.live) { const { width, height } = dragBox().rect; drag.live = Math.hypot(width, height) > 5; }
    if (drag.live && !boxQueued) { boxQueued = true; requestAnimationFrame(sendBox); }
  };
  const endDrag = () => { // released or cancelled: the host's live box goes away; returns whether the drag was live
    const live = drag?.live === true;
    drag = null;
    if (boxSent !== null) post({ kind: "comment.box", box: null });
    boxSent = null;
    return live;
  };
  const cancelDrag = () => { if (drag && endDrag()) swallowClick = true; }; // a cancelled live drag is no click either
  const onDown = (e) => {
    e.stopImmediatePropagation();
    unveil();
    swallowClick = false;
    selAtDown = currentRange()?.cloneRange() ?? null;
    if (drag || e.pointerType !== "mouse" || e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey) return;
    if (!regionDragAllowed(e.target, e.clientX, e.clientY, e.shiftKey)) return; // on text: the press selects text instead
    e.preventDefault(); // no text selection, no focus change; Chrome then sends no mousedown either
    drag = { sx: e.clientX + scrollX, sy: e.clientY + scrollY, x: e.clientX, y: e.clientY, target: e.target, live: false };
    frameOf(null);
    focus();
  };
  const onPointerMove = (e) => {
    if (!drag) return;
    if ((e.buttons & 1) === 0) return cancelDrag();
    drag.x = e.clientX; drag.y = e.clientY;
    moved();
  };
  const onUp = (e) => {
    e.stopImmediatePropagation();
    track(e);
    if (drag) {
      drag.x = e.clientX; drag.y = e.clientY;
      const b = drag.live ? dragBox() : null;
      if (endDrag()) { swallowClick = true; pickOut(pickRegion(b.rect, b.corner)); }
      return; // a press that never became a box is an ordinary click
    }
    const range = currentRange();
    if (range && !sameRange(range, selAtDown)) { swallowClick = true; pickOut(pickRangeOnce(range, e.clientX, e.clientY)); }
  };
  const onKey = (e) => { unveil(); if (drag && e.key === "Escape") { block(e); cancelDrag(); } };
  const onScroll = (e) => { // scrolling the page stretches the box; scrolling a box around the start cancels the drag
    if (!drag) return;
    if (e.target instanceof Element && e.target.contains(drag.target)) cancelDrag();
    else moved();
  };

  const LISTENERS = [["click", onClick], ["pointerdown", onDown], ["mousedown", hide], ["pointermove", onPointerMove], ["pointerup", onUp],
    ["mouseup", hide], ["dblclick", block], ["keydown", onKey], ["scroll", onScroll]];
  const setPicking = (on) => {
    if (on === picking) return;
    picking = on;
    const f = on ? addEventListener : removeEventListener;
    f("mousemove", onMove, true);
    for (const [t, h] of LISTENERS) f(t, h, true);
    (on ? document.addEventListener : document.removeEventListener).call(document, "selectionchange", onSelectionChange);
    f("blur", cancelDrag);
    document.documentElement.style.cursor = on ? "crosshair" : "";
    if (!on) { cancelDrag(); swallowClick = false; frameOf(null); locate([]); } // markers live only in comment mode: drop the set, stop watching the page
  };

  // ---- markers: where the shell's anchors are now; answered after every locate and whenever the page changes ----
  let anchors = [], lastAt = null, scheduled = false, watching = false;
  const locateAll = () => anchors.map(({ id, anchor }) => {
    const p = markerPoint(anchor);
    if (!p) return { id, hidden: true };
    const span = anchor.span ? resolveSpan(anchor) : null; // a text-range comment also gets its quote's rects to highlight
    // a region comment also gets its region's rect, re-found on this page (2026-12-08, as observed in Claude)
    return { id, x: p.x, y: p.y, ...(span ? { span: { mode: span.mode, rects: span.rects } } : {}), ...(p.region ? { region: p.region } : {}) };
  });
  const report = (always) => {
    const at = locateAll(), key = JSON.stringify(at);
    if (!always && key === lastAt) return;
    lastAt = key;
    post({ kind: "comment.located", at });
  };
  const schedule = () => { // at most one answer per animation frame
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => { scheduled = false; if (watching) report(false); });
  };
  const observer = new MutationObserver(schedule);
  // layout changes without a DOM change (an image that loads late, a font) move markers too: the page's size changes. The body
  // is enough (<html> follows it, or has a fixed size while the body still grows). (ec-impl;
  // as observed in Claude)
  const sizes = new ResizeObserver(schedule);
  const watch = (on) => {
    if (on === watching) return;
    watching = on;
    if (on) {
      observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      sizes.observe(document.body ?? document.documentElement);
    } else { observer.disconnect(); sizes.disconnect(); }
    // a resource that loads late (an image) can move content without changing the body's size (a fixed-height body): loads don't
    // bubble, so they are caught on the way down, on the document (a load never reaches window) (second review M5, 2026-12-08)
    (on ? document.addEventListener : document.removeEventListener).call(document, "load", schedule, true);
    const f = on ? addEventListener : removeEventListener;
    f("resize", schedule); f("scroll", schedule, true); // capture: scrolling inner containers moves markers too
  };
  const locate = (list) => {
    if (!Array.isArray(list)) throw new TypeError("comment.locate expects anchors: [{ id, anchor }]");
    if (veiled && !list.some(({ id, anchor }) => id === DRAFT && anchor && samePick(anchor, veiled.anchor))) unveil(); // the shell no longer shows the pick
    anchors = list.map(({ id, anchor }) => ({ id, anchor }));
    watch(anchors.length > 0);
    if (picking) report(true);
  };

  const api = {
    viewer: null,
    ready: new Promise((r) => (readyResolve = r)),
    room: {
      send(obj) {
        if (obj === null || typeof obj !== "object" || Array.isArray(obj)) throw new TypeError("room.send expects a JSON object");
        post({ kind: "room.send", msg: JSON.parse(JSON.stringify(obj)) });
      },
      onMessage(cb) {
        msgCbs.add(cb);
        if (port) cb({ type: "history", messages: log.slice() }); // late subscribers get the current state first
        return () => msgCbs.delete(cb);
      },
      onStatus(cb) { statusCbs.add(cb); cb(status); return () => statusCbs.delete(cb); },
    },
    tools: {
      call(name, args = {}) {
        const id = nextId++;
        return new Promise((resolve) => { pending.set(id, resolve); post({ kind: "tools.call", id, tool: String(name), args }); });
      },
    },
  };
  addEventListener("message", (e) => {
    if (port || e.source !== parent || e.data?.sdk !== "init" || !e.ports[0]) return;
    port = e.ports[0];
    api.viewer = e.data.viewer;
    port.onmessage = ({ data: m }) => {
      if (m.kind === "room.message") deliver(m.msg);
      else if (m.kind === "room.status") setStatus(m.status);
      else if (m.kind === "tools.result") { pending.get(m.id)?.(m.result); pending.delete(m.id); }
      else if (m.kind === "comment.mode") setPicking(m.on === true);
      else if (!picking && typeof m.kind === "string" && m.kind.startsWith("comment.")) console.warn(`${m.kind} dropped: comment mode is off`);
      else if (m.kind === "comment.locate") locate(m.anchors);
      else if (m.kind === "comment.pickSelection") pickOut(pickSelection());
    };
    while (queue.length) port.postMessage(queue.shift());
    readyResolve(api);
  });
  window.artifact = api;
  parent.postMessage({ sdk: "hello", v: 1 }, "*"); // carries no data; the shell answers only its own iframe, with a private port
})();
