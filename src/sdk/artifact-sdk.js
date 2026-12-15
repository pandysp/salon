// artifact-sdk.js: the sole interface between an artifact iframe and the Salon shell.
// Served as a classic script at /_sdk/artifact-sdk.js on the content host (bundled with ./anchor.js
// by scripts/build.mjs). The shell handles room and tool requests over a private MessageChannel.
// CSP blocks fetch and WebSockets. For WebRTC exposure see docs/ARCHITECTURE.md, risk 1.
//
//   artifact.ready                  Promise resolving once the shell sends init (viewer is known)
//   artifact.viewer                 { id, kind: "owner" | "guest" | "link", name, canWrite }
//                                   "link" = link visitor (id and name null). Show write inputs only
//                                   when canWrite is true (false for view-only link visitors and
//                                   personal viewer-tool versions, R10/R11/T16).
//   artifact.room                   shared app room:
//     .send(obj)                    JSON object whose `type` does not start with "$". Server stamps
//                                   seq, ts and from. The shell warns and drops read-only sends.
//                                   A write directly to a read-only socket closes it with 4003.
//     .onMessage(cb) -> unsub       receives { type: "history", messages } on connect/rollback, then
//                                   each broadcast message
//     .onStatus(cb)  -> unsub       "connecting" | "connected" | "closed" (called immediately too)
//   artifact.tools.call(name, args) Promise<{ ok, result?, error?, message? }> for manifest-declared
//                                   tools. Owner tools take no client args (pinned in manifest).
//                                   Errors: declined, not_connected, owner_not_connected,
//                                   consent_required, not_declared, args_pinned, not_read_only,
//                                   unknown_tool, upstream_error, view_only.
//
// Comment mode:
// - The shell toggles picking via `comment.mode { on }`. Clicks, text selections and region drags
//   emit `comment.pick { anchor, rect }` (never raw HTML); `data-comment-target` groups clicks inside
//   an element onto that container.
// - While comment mode is on, `comment.locate { anchors }` requests current positions; the SDK replies
//   with `comment.located { at }` (frame viewport coords) and re-emits at most once per animation
//   frame when layout or DOM changes move a marker. Turning comment mode off stops all observers.
//
// Artifacts are single-page apps: frame navigation to other origins is blocked by CSP, same-origin
// navigation drops the SDK channel, and sandbox blocks <form> submission (use buttons/key handlers).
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
  // ---- comment mode: hover outline, click/range/region picks ----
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
  const target = (e) => (e.target instanceof Element && e.target !== document.documentElement && e.target !== document.body ? commentTarget(e.target) : null);
  // Keep the hover outline hidden after a pick until the pointer moves >= 1 px (ignores synthetic
  // layout mousemoves and sub-pixel differences between mouse and pointer events, E11).
  let pointer = null, heldAt = null;
  const track = (e) => { pointer = { x: e.clientX, y: e.clientY }; };
  const onMove = (e) => {
    track(e);
    if (heldAt && Math.abs(heldAt.x - e.clientX) < 1 && Math.abs(heldAt.y - e.clientY) < 1) return;
    heldAt = null;
    if (!drag) frameOf(target(e));
  };
  // Suppress the trailing click after a text selection or region drag already emitted a pick.
  let swallowClick = false;
  const pickOut = (pick) => {
    if (!pick) return;
    post({ kind: "comment.pick", anchor: pick.anchor, rect: pick.rect });
    frameOf(null);
    heldAt = pointer ?? { x: NaN, y: NaN };
    if (pick.anchor.span) veil(pick.anchor);
  };
  // Hide (do not clear) the native selection while the shell highlights the draft range so Escape
  // restores the selection. Unveils when comment.locate drops DRAFT, on interaction, or on selectionchange (E12, E16).
  let veiled = null, veilStyle = null;
  const DRAFT = "draft:pin"; // reserved draft id shared with src/shell/main.jsx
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
  const block = (e) => { e.preventDefault(); e.stopImmediatePropagation(); };
  const hide = (e) => e.stopImmediatePropagation(); // stop page handlers while allowing native text selection

  // ---- text ranges: a press that creates or changes a selection picks it on pointerup ----
  let selAtDown = null;
  const currentRange = () => { const sel = getSelection(); return sel && sel.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null; };

  // ---- region drags: press on empty space (or Shift) and drag; shell renders the live box ----
  let drag = null, boxSent = null, boxQueued = false; // drag: { sx, sy (doc), x, y (viewport), target, live }
  const dragBox = () => {
    const sx = drag.sx - scrollX, sy = drag.sy - scrollY;
    return { rect: { top: Math.min(sy, drag.y), left: Math.min(sx, drag.x), width: Math.abs(drag.x - sx), height: Math.abs(drag.y - sy) }, corner: cornerOf(sx, sy, drag.x, drag.y) };
  };
  const sendBox = () => {
    boxQueued = false;
    if (!drag?.live) return;
    const b = dragBox(), key = JSON.stringify(b);
    if (key !== boxSent) { boxSent = key; post({ kind: "comment.box", box: b }); }
  };
  const moved = () => {
    if (!drag.live) { const { width, height } = dragBox().rect; drag.live = Math.hypot(width, height) > 5; }
    if (drag.live && !boxQueued) { boxQueued = true; requestAnimationFrame(sendBox); }
  };
  const endDrag = () => {
    const live = drag?.live === true;
    drag = null;
    if (boxSent !== null) post({ kind: "comment.box", box: null });
    boxSent = null;
    return live;
  };
  const cancelDrag = () => { if (drag && endDrag()) swallowClick = true; };
  const onDown = (e) => {
    e.stopImmediatePropagation();
    unveil();
    swallowClick = false;
    selAtDown = currentRange()?.cloneRange() ?? null;
    if (drag || e.pointerType !== "mouse" || e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey) return;
    if (!regionDragAllowed(e.target, e.clientX, e.clientY, e.shiftKey)) return; // press on text selects text instead
    e.preventDefault(); // blocks selection, focus change and mousedown during region drag (E8, E9)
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
      return; // a press that stayed under the 5 px threshold falls through to onClick
    }
    const range = currentRange();
    if (range && !sameRange(range, selAtDown)) { swallowClick = true; pickOut(pickRangeOnce(range, e.clientX, e.clientY)); }
  };
  const onKey = (e) => { unveil(); if (drag && e.key === "Escape") { block(e); cancelDrag(); } };
  const onScroll = (e) => { // page scroll stretches the box; scrolling a container around the start cancels it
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
    if (!on) { cancelDrag(); swallowClick = false; frameOf(null); locate([]); }
  };

  // ---- marker tracking: report on every locate and on layout/DOM changes while watching ----
  let anchors = [], lastAt = null, scheduled = false, watching = false;
  const locateAll = () => anchors.map(({ id, anchor }) => {
    const p = markerPoint(anchor);
    if (!p) return { id, hidden: true };
    const span = anchor.span ? resolveSpan(anchor) : null;
    return { id, x: p.x, y: p.y, ...(span ? { span: { mode: span.mode, rects: span.rects } } : {}), ...(p.region ? { region: p.region } : {}) };
  });
  const report = (always) => {
    const at = locateAll(), key = JSON.stringify(at);
    if (!always && key === lastAt) return;
    lastAt = key;
    post({ kind: "comment.located", at });
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => { scheduled = false; if (watching) report(false); });
  };
  const observer = new MutationObserver(schedule);
  // Catch layout shifts without DOM mutations (e.g. late images or fonts); body covers fixed-height html too (E14).
  const sizes = new ResizeObserver(schedule);
  const watch = (on) => {
    if (on === watching) return;
    watching = on;
    if (on) {
      observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      sizes.observe(document.body ?? document.documentElement);
    } else { observer.disconnect(); sizes.disconnect(); }
    // Capture-phase load on document covers late resources inside fixed-height bodies (load does not bubble to window, E17).
    (on ? document.addEventListener : document.removeEventListener).call(document, "load", schedule, true);
    const f = on ? addEventListener : removeEventListener;
    f("resize", schedule); f("scroll", schedule, true); // capture catches scrollable inner containers
  };
  const locate = (list) => {
    if (!Array.isArray(list)) throw new TypeError("comment.locate expects anchors: [{ id, anchor }]");
    if (veiled && !list.some(({ id, anchor }) => id === DRAFT && anchor && samePick(anchor, veiled.anchor))) unveil();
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
        if (port) cb({ type: "history", messages: log.slice() }); // replay current state to late subscribers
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
  parent.postMessage({ sdk: "hello", v: 1 }, "*"); // no sensitive data; shell replies only to its own iframe with a MessagePort
})();
