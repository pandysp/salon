// Trusted shell on the app host: renders home, sign-in, invite and viewer pages.
// The viewer embeds the sandboxed artifact iframe (content host), owns room WebSockets, renders
// comments/markers/dictation and brokers SDK requests (artifact-sdk.js).
// Server-supplied boot data arrives in <script type="application/json" id="boot">.
import { createSignal, createMemo, For, Show, untrack, onSettled } from "solid-js";
import { render } from "@solidjs/web";
import { startRegistration, startAuthentication } from "@simplewebauthn/browser";
import { connectRoom } from "./room-socket.js";
import { threads, agentItems, checkAnchor, lastChange, MAX_TEXT } from "../worker/comments.js";
import { MAX_DICTATION_BYTES } from "../worker/dictation.js";

const boot = JSON.parse(document.getElementById("boot").textContent);
const K = new URLSearchParams(location.search).get("k"); // link token forwarded on every artifact request
const withK = (p) => (K ? `${p}${p.includes("?") ? "&" : "?"}k=${encodeURIComponent(K)}` : p);
const api = async (path, body) => {
  const r = await fetch(path, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error ?? data.message ?? `HTTP ${r.status}`), { status: r.status, data });
  return data;
};

const Brand = () => <a href="/" class="brand" title="All artifacts">Artifacts</a>;
function Account() {
  const v = boot.viewer;
  const signOut = async () => { await api("/api/signout", {}); location.href = "/"; };
  return (
    <>
      <span class="who" data-testid="viewer">
        {v.kind === "owner" ? `${v.name} (owner)` : v.kind === "guest" ? v.name : boot.page === "viewer" ? "anonymous viewer (link)" : "not signed in"}
      </span>
      <Show when={v.kind === "guest"}><button type="button" class="ghost" data-testid="signout" onClick={signOut}>Sign out</button></Show>
      <Show when={v.kind === "public"}><a class="signin" href={`/signin?return=${encodeURIComponent(location.pathname)}`} data-testid="signin-link">Sign in</a></Show>
    </>
  );
}
function Header() {
  return <header class="top"><Brand /><span class="spacer" /><Account /></header>;
}

function Home() {
  const [items, setItems] = createSignal([]);
  if (boot.viewer.kind === "owner" || boot.viewer.kind === "guest") api("/api/artifacts").then(setItems);
  return (
    <main class="page">
      <h1>Artifacts</h1>
      <Show when={boot.viewer.kind === "owner" || boot.viewer.kind === "guest"} fallback={<p>Sign in with the passkey you created from an invite link.</p>}>
        <ul class="list" data-testid="artifact-list">
          <For each={items()}>{(a) => <li><a href={`/v/${a.name}`}>{a.name}</a> <small>v{a.version} · {a.sharing}</small></li>}</For>
        </ul>
      </Show>
    </main>
  );
}

function SignIn() {
  const [error, setError] = createSignal("");
  // Resolve `return` with the browser URL parser so "/\host" and similar tricks cannot leave this origin (R6).
  const back = () => {
    const u = URL.parse(new URLSearchParams(location.search).get("return") ?? "/", location.origin);
    location.href = u?.origin === location.origin ? u.href : "/";
  };
  const go = async () => {
    setError("");
    try {
      const { flow, options } = await api("/api/signin/options", {});
      await api("/api/signin/verify", { flow, response: await startAuthentication({ optionsJSON: options }) });
      back();
    } catch (e) { setError(e.message); }
  };
  const owner = async () => { setError(""); try { await api("/api/signin/owner", {}); back(); } catch (e) { setError(e.message); } };
  return (
    <main class="page narrow">
      <h1>Sign in</h1>
      <button type="button" data-testid="signin" onClick={go}>Sign in with passkey</button>
      <p class="hint">{boot.ownerName}, on a device in your tailnet: <button type="button" class="ghost" data-testid="signin-owner" onClick={owner}>Sign in as owner</button></p>
      <Show when={error()}><p class="error" data-testid="signin-error">{error()}</p></Show>
    </main>
  );
}

function Invite() {
  const [info, setInfo] = createSignal(null), [error, setError] = createSignal(""), [busy, setBusy] = createSignal(false);
  let nameInput;
  api(`/api/invites/${encodeURIComponent(boot.token)}`).then(setInfo, (e) => setError(e.message));
  const register = async () => {
    setBusy(true); setError("");
    try {
      const base = `/api/invites/${encodeURIComponent(boot.token)}`;
      if (boot.viewer.kind === "guest") { const r = await api(`${base}/accept`, {}); location.href = `/v/${r.artifact}`; return; }
      const { flow, options } = await api(`${base}/options`, {});
      const response = await startRegistration({ optionsJSON: options });
      const r = await api(`${base}/verify`, { flow, response, name: nameInput.value });
      location.href = `/v/${r.artifact}`;
    } catch (e) { setError(e.message); setBusy(false); }
  };
  return (
    <main class="page narrow">
      <h1>Invitation</h1>
      <Show when={info()} fallback={<Show when={error()} fallback={<p>Checking the invite…</p>}><p class="error" data-testid="invite-error">{error()}</p></Show>}>
        <p data-testid="invite-info">You were invited to <b>{info().artifact}</b>.</p>
        <Show when={boot.viewer.kind !== "guest"} fallback={<p>You are signed in as {boot.viewer.name}.</p>}>
          <label>Your name <input ref={(el) => { nameInput = el; el.value = info().label; }} data-testid="invite-name" /></label>
          <p class="hint">Your device creates a passkey for this site. Next time you sign in with it; no password.</p>
        </Show>
        <button type="button" data-testid="invite-accept" disabled={busy()} onClick={register}>
          {boot.viewer.kind === "guest" ? "Accept invite" : "Create passkey and open"}
        </button>
        <Show when={error()}><p class="error" data-testid="invite-error">{error()}</p></Show>
      </Show>
    </main>
  );
}

// ---------------- viewer page ----------------
function Viewer() {
  const [version, setVersion] = createSignal(null);
  const [roomWrite, setRoomWrite] = createSignal(false);
  const [status, setStatus] = createSignal("connecting");
  const [consent, setConsent] = createSignal(null), [connectNeeded, setConnectNeeded] = createSignal(null), [approval, setApproval] = createSignal(null);
  let decided = null, decide = () => {}; // resolved when the viewer answers the consent dialog
  let host, frame = null, port = null, log = [];

  const room = connectRoom(withK(`/api/rooms/${encodeURIComponent(boot.artifact)}/app`), {
    onStatus: (s) => {
      setStatus(s); port?.postMessage({ kind: "room.status", status: s });
      // Every new version closes app sockets (4012), so re-reading /api/view on reconnect drives live swaps (T16).
      if (s === "connected" && version() !== null) loadVersion();
    },
    onMessage: (m) => {
      if (m.type === "history") log = m.messages.slice(); else log.push(m);
      port?.postMessage({ kind: "room.message", msg: m });
    },
  });

  const mount = (src) => {
    frame?.remove(); port?.close(); port = null;
    const f = document.createElement("iframe");
    f.setAttribute("sandbox", "allow-scripts allow-same-origin");
    f.setAttribute("referrerpolicy", "no-referrer");
    f.dataset.testid = "artifact-frame";
    f.src = src; // shell CSP frame-src restricts navigation to CONTENT_ORIGIN
    frame = f;
    host.replaceChildren(f);
  };
  const loadVersion = async () => {
    const v = await api(withK(`/api/view/${encodeURIComponent(boot.artifact)}`));
    setApproval(v.approval ?? null);
    if (v.people) { named = v.people; setPeople(named); }
    // Reload link visitors when link-write toggles so GET /v/ sets or skips __Host-visitor before connecting (R11).
    if (version() !== null && !boot.canWrite && v.roomWrite !== roomWrite()) return location.reload();
    setRoomWrite(v.roomWrite);
    if (v.version === version()) return;
    setVersion(v.version);
    setConsent(v.consent);
    decided = !v.consent ? Promise.resolve(true) : !v.consent.needed ? Promise.resolve(true) : new Promise((r) => (decide = r));
    mount(v.src);
  };

  addEventListener("message", (e) => {
    if (!frame || e.source !== frame.contentWindow || e.origin !== boot.contentOrigin || e.data?.sdk !== "hello") return;
    port?.close();
    const ch = new MessageChannel();
    port = ch.port1;
    port.onmessage = ({ data: m }) => handle(m);
    const viewer = { ...(boot.canWrite ? boot.viewer : { kind: "link", id: null, name: null }), canWrite: roomWrite() };
    frame.contentWindow.postMessage({ sdk: "init", viewer }, boot.contentOrigin, [ch.port2]);
    port.postMessage({ kind: "room.status", status: status() });
    port.postMessage({ kind: "room.message", msg: { type: "history", messages: log.slice() } });
    if (modeOn) { port.postMessage({ kind: "comment.mode", on: true }); locate(true); }
  });

  // Closed SDK broker: binds each tool call and its result to the requesting frame's port so a
  // republish cannot leak v1's result or connect prompt into v2 (X2).
  const handle = async (m) => {
    const asker = port, shown = () => asker === port;
    if (m?.kind === "room.send" && !roomWrite()) return console.warn("this viewer cannot write to the room: room.send dropped");
    if (m?.kind === "room.send" && m.msg && typeof m.msg === "object" && !Array.isArray(m.msg)) return room.send(m.msg);
    if (m?.kind === "tools.call" && Number.isInteger(m.id) && typeof m.tool === "string") {
      let result;
      const isViewerTool = consent()?.tools.some((t) => t.name === m.tool);
      if (isViewerTool && !(await decided)) result = { ok: false, error: "declined", message: "the viewer did not allow this page to use their accounts" };
      else {
        if (!shown()) return console.warn("tools.call from a frame no longer shown: not started");
        try { result = await api(withK(`/api/tools/${encodeURIComponent(boot.artifact)}/${encodeURIComponent(m.tool)}`), m.args ?? {}); }
        catch (e) { result = e.data && typeof e.data === "object" ? e.data : { ok: false, error: e.message }; }
      }
      if (!shown()) return console.warn("tools.result for a frame no longer shown: dropped");
      if (result.error === "not_connected") setConnectNeeded(result.server);
      asker.postMessage({ kind: "tools.result", id: m.id, result });
      return;
    }
    if (m?.kind === "comment.pick") return pick(m);
    if (m?.kind === "comment.located") return located(m);
    if (m?.kind === "comment.box") return box(m);
    console.warn("artifact sent an unsupported message; dropped", m?.kind);
  };

  // clog mirrors cmsgs synchronously for callbacks that run before Solid flushes signal writes.
  const [cmsgs, setCmsgs] = createSignal([]), [people, setPeople] = createSignal({});
  let comments_room = null, commentInput, clog = [], named = {}, naming = null;
  const learnNames = (ms) => { // fetch /api/view once when a comment arrives from a newly invited guest
    const unknown = ms.map((m) => m.from).filter((f) => f?.startsWith("g:") && f !== boot.viewer.id && !(f in named));
    if (naming || !unknown.length) return;
    naming = api(withK(`/api/view/${encodeURIComponent(boot.artifact)}`)).then((v) => {
      named = { ...Object.fromEntries(unknown.map((f) => [f, undefined])), ...v.people };
      setPeople(named);
    }).finally(() => (naming = null));
  };
  // Track one in-flight submission per composer, frozen until settled by the room's echo, a refusal
  // (4003/4008/4009) on its connection, or absence from a newer connection's history (C10).
  const subs = new Map(); // composer key -> { match, forward, gen, stored, forwarded, done, partial, failed }
  // Edits have no id, so match a same-viewer edit stored strictly after submit time (`seq > after`).
  const echoOf = (msg, after) => msg.type === "edit"
    ? (m) => m.type === "edit" && m.seq > after && m.from === boot.viewer.id && m.comment === msg.comment && m.reply === msg.reply &&
      (msg.anchor ? JSON.stringify(m.anchor) === JSON.stringify(msg.anchor) : m.text === msg.text)
    : (m) => (m.type === "comment" || m.type === "reply") && m.id === msg.id;
  const [busy, setBusy] = createSignal(new Set()), [roomError, setRoomError] = createSignal("");
  const finish = (key, outcome, why) => { const sub = subs.get(key); subs.delete(key); setBusy(new Set(subs.keys())); sub[outcome](why); };
  const submit = (key, msg, on) => {
    if (subs.has(key)) return; // one in flight per composer
    const sub = { match: echoOf(msg, Math.max(0, ...clog.map((m) => m.seq ?? 0))), forward: on.forward ?? null, gen: null, stored: false, forwarded: false, ...on };
    subs.set(key, sub); setBusy(new Set(subs.keys())); setRoomError("");
    comments_room.send(msg, (g) => (sub.gen = g));
    if (sub.forward) comments_room.send({ type: "forward", comment: sub.forward, seen: lastChange(clog, sub.forward) });
  };
  const settle = (ms, gen, history) => {
    for (const [key, sub] of [...subs]) {
      for (const m of ms) {
        if (sub.match(m)) { sub.stored = true; sub.storedSeq = m.seq; }
        // Require the forward to be stored after the reply so a prior cleared forward cannot confirm it (X12).
        if (m.type === "forward" && m.comment === sub.forward && m.reply === undefined && sub.stored && m.seq > sub.storedSeq) sub.forwarded = true;
      }
      if (sub.stored && (!sub.forward || sub.forwarded)) finish(key, "done");
      else if (history && sub.gen !== null && gen > sub.gen)
        finish(key, sub.stored ? "partial" : "failed", sub.stored ? "Reply saved; not sent to pi" : "Not confirmed: it may not have been stored, or someone deleted it. Check before sending again.");
    }
  };
  if (boot.canComment) comments_room = connectRoom(`/api/rooms/${encodeURIComponent(boot.artifact)}/comments`, {
    onStatus: () => {},
    onMessage: (m, gen) => { // settle before locate so a stored pin leaves comment mode first
      const ms = m.type === "history" ? m.messages : [m];
      clog = m.type === "history" ? m.messages : [...clog, m]; setCmsgs(clog); settle(ms, gen, m.type === "history"); locate(false); learnNames(ms);
    },
    onClose: (e, gen) => {
      if (![4003, 4008, 4009].includes(e.code)) return;
      const why = e.code === 4009 ? "the comments are full" : e.code === 4008 ? "too many messages at once" : e.reason.replace(/^invalid message: (comments: )?/, "");
      let claimed = false;
      for (const [key, sub] of [...subs]) {
        if (sub.gen !== gen) continue;
        claimed = true;
        finish(key, sub.stored ? "partial" : "failed", sub.stored ? `Reply saved; not sent to pi (${why})` : `Not sent: ${why}`);
      }
      if (!claimed) setRoomError(`Not done: ${why}`);
    },
  });
  // Bind consent answer to the version whose dialog was answered so a republish keeps its own dialog (X2).
  const answer = async (yes) => {
    const asked = version(), answered = decide;
    if (yes) await api(`/api/consent/${encodeURIComponent(boot.artifact)}`, { version: asked });
    if (version() === asked) setConsent((c) => ({ ...c, needed: false, declined: !yes }));
    answered(yes);
  };
  const connect = async (server) => {
    const r = await api(`/api/connect/${encodeURIComponent(server)}/start`, { return: location.pathname + location.search });
    location.href = r.authorize_url;
  };
  // Remember the owner's last "Send to agent" choice for new comments (initially checked, C9).
  const AGENT_KEY = `salon:send-to-agent:${boot.viewer.id}`;
  const [agentDefault, setAgentDefault] = createSignal(localStorage.getItem(AGENT_KEY) !== "false");
  let panelAgent, pinAgent;
  const sendComment = (key, text, agentBox, anchor, on) => {
    if (agentBox) { localStorage.setItem(AGENT_KEY, String(agentBox.checked)); setAgentDefault(agentBox.checked); }
    submit(key, { type: "comment", id: crypto.randomUUID(), text,
      ...(version() !== null ? { version: version() } : {}), ...(agentBox && !agentBox.checked ? { forPi: false } : {}), ...(anchor ? { anchor } : {}) }, on);
  };
  const [panelError, setPanelError] = createSignal("");
  const addComment = () => {
    const text = commentInput.value.trim();
    if (!text) return;
    setPanelError("");
    sendComment("panel", text, panelAgent, undefined, { done: () => (commentInput.value = ""), failed: setPanelError, partial: setPanelError });
  };
  // The frame supplies picks. The shell validates each anchor with checkAnchor before opening a composer.
  const [commentMode, setCommentMode] = createSignal(false), [pinned, setPinned] = createSignal(null), [pinError, setPinError] = createSignal("");
  let stageEl, pinInput, modeOn = false; // synchronous mirror of commentMode()
  const setMode = (on) => {
    modeOn = on; setCommentMode(on); port?.postMessage({ kind: "comment.mode", on });
    if (on) locate(true); else { stopDictation(); setMoving(null); setPinned(null); draftAnchor = null; setDraftRects([]); setLocated([]); setHighlight(null); setLiveBox(null); }
  };
  // Turning comment mode on also asks the frame to pick any active text selection (C8).
  const commentButton = () => { const on = !commentMode(); setMode(on); if (on) port?.postMessage({ kind: "comment.pickSelection" }); };
  // Untrusted frame messages must match exact keys and finite numbers; anything else drops loudly.
  const fin = (v) => typeof v === "number" && Number.isFinite(v);
  const exact = (o, ks) => !!o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).length === ks.length && ks.every((k) => Object.hasOwn(o, k));
  const rectOk = (r, positive) => exact(r, ["top", "left", "width", "height"]) && [r.top, r.left, r.width, r.height].every(fin) && (positive ? r.width > 0 && r.height > 0 : r.width >= 0 && r.height >= 0);
  const CORNERS = ["nw", "ne", "sw", "se"];
  const [liveBox, setLiveBox] = createSignal(null);
  const box = (m) => {
    if (!modeOn) return console.warn("comment.box dropped: comment mode is off");
    if (!exact(m, ["kind", "box"])) return console.warn("comment.box dropped: malformed");
    if (m.box === null) return setLiveBox(null);
    if (!exact(m.box, ["rect", "corner"]) || !rectOk(m.box.rect, false) || !CORNERS.includes(m.box.corner)) return console.warn("comment.box dropped: malformed box");
    setLiveBox({ ...m.box.rect, corner: m.box.corner });
  };
  const [locatedAt, setLocated] = createSignal([]), [hovered, setHovered] = createSignal(null);
  let lastLocate = "", asked = new Set();
  // Reserved draft id shared with src/sdk/artifact-sdk.js; comment ids cannot contain ":" (E16, C10).
  const DRAFT = "draft:pin";
  let draftAnchor = null;
  const [draftRects, setDraftRects] = createSignal([]);
  const locate = (force) => {
    if (!modeOn || !port) return;
    const anchors = threads(clog).filter((t) => !t.resolved && t.anchor).map((t) => ({ id: t.id, anchor: t.anchor }));
    if (draftAnchor) anchors.push({ id: DRAFT, anchor: draftAnchor });
    const s = JSON.stringify(anchors);
    if (!force && s === lastLocate) return;
    lastLocate = s; asked = new Set(anchors.map((a) => a.id));
    port.postMessage({ kind: "comment.locate", anchors });
  };
  const located = (m) => {
    if (!modeOn) return console.warn("comment.located dropped: comment mode is off");
    if (!Array.isArray(m.at)) return console.warn("comment.located dropped: at must be an array");
    const w = host.clientWidth, h = host.clientHeight, out = [];
    const keys = (p, ks) => Object.keys(p).length === ks.length && ks.every((k) => Object.hasOwn(p, k));
    const spanOk = (s) => exact(s, ["mode", "rects"]) && ["exact", "requote", "element"].includes(s.mode) && Array.isArray(s.rects) && s.rects.length <= 64 && s.rects.every((r) => rectOk(r, true));
    const seen = new Set();
    for (const p of m.at) {
      if (!p || typeof p !== "object" || !asked.has(p.id) || seen.has(p.id)) { console.warn("comment.located: entry for a thread not asked about (or twice), dropped", p?.id); continue; }
      seen.add(p.id);
      if (keys(p, ["id", "hidden"]) && p.hidden === true) continue;
      if (!(keys(p, ["id", "x", "y"]) || (keys(p, ["id", "x", "y", "span"]) && spanOk(p.span)) || (keys(p, ["id", "x", "y", "region"]) && rectOk(p.region, true))) || ![p.x, p.y].every((v) => typeof v === "number" && Number.isFinite(v))) { console.warn("comment.located: malformed entry, dropped", p.id); continue; }
      // Place a span marker at the end of its quote rects so it stays attached across resizes and republishes (C8).
      const rects = p.span ? p.span.rects.map((r) => ({ ...r })) : [], last = rects.at(-1);
      if (p.id === DRAFT) { setDraftRects(rects); continue; }
      const [x, y] = last ? [last.left + last.width, last.top] : [p.x, p.y];
      out.push({ id: p.id, x, y, inView: x >= 0 && y >= 0 && x <= w && y <= h, rects, ...(p.region ? { box: { ...p.region } } : {}) });
    }
    setLocated(out);
  };
  const pick = (m) => {
    let anchor;
    try { anchor = checkAnchor(m.anchor); } catch (e) { return console.warn("comment.pick dropped:", e.message); }
    if (!commentMode()) return console.warn("comment.pick dropped: comment mode is off");
    const r = m.rect;
    if (!r || ![r.top, r.left, r.width, r.height].every((v) => typeof v === "number" && Number.isFinite(v))) return console.warn("comment.pick dropped: rect");
    const f = host.getBoundingClientRect(), s = stageEl.getBoundingClientRect();
    const draft = { x: anchor.x * f.width, y: anchor.y * f.height };
    const [cl, ct] = anchor.region ? [draft.x + 18, draft.y - 24] : anchor.span ? [draft.x - 20, draft.y + 16] : [r.left, r.top + r.height + 6];
    const left = Math.max(8, Math.min(f.left - s.left + cl, s.width - 328)), top = Math.max(8, Math.min(f.top - s.top + ct, s.height - 220));
    const g = anchor.region, regionBox = g && { left: r.left + g.x0 * r.width, top: r.top + g.y0 * r.height, width: (g.x1 - g.x0) * r.width, height: (g.y1 - g.y0) * r.height, corner: anchor.corner };
    setLiveBox(null);
    // Move pin proposes the spot in the composer; the user confirms via "Move here" because picks come from page code (C10).
    const move = moving();
    setPinned({ anchor, left, top, regionBox, draft, ...(move !== null ? { move } : {}) });
    const had = !!draftAnchor;
    draftAnchor = anchor.span?.quote ? anchor : null; setDraftRects([]);
    if (had || draftAnchor) locate(true);
    queueMicrotask(() => (move !== null ? moveButton : pinInput)?.focus());
  };
  const closePin = () => { if (!pinned()) return; setPinned(null); if (draftAnchor) { draftAnchor = null; setDraftRects([]); locate(true); } };
  const sendPinned = () => {
    const body = pinInput.value.trim();
    if (!body) return;
    stopDictation("pin");
    setPinError("");
    const pin = pinned(); // bind outcome to this pin instance
    sendComment("pin", body, pinAgent, pin.anchor, {
      done: () => { if (pinned() === pin) { setMode(false); setCommentsOpen(true); setShareOpen(false); } },
      failed: (why) => (pinned() === pin ? setPinError(why) : setRoomError(why)), partial: setRoomError });
  };
  const forPi = createMemo(() => new Map(agentItems(cmsgs()).map((t) => [t.id, t])));
  const forward = (id, reply) => comments_room.send({ type: "forward", comment: id, ...(reply ? { reply } : {}), seen: lastChange(clog, id, reply) });
  const piHasReply = (id, r) => r.from !== "agent" && !!r.id && !!forPi().get(id)?.replies.some((x) => x.id === r.id);
  const piWorking = (id) => { const t = forPi().get(id); return !!t && !t.resolved && t.seq > Math.max(0, ...t.replies.filter((r) => r.from === "agent").map((r) => r.seq)); };
  const who = (from) => (from === "owner" ? boot.ownerName : from === "agent" ? "pi" : from === boot.viewer.id ? boot.viewer.name : people()[from] ?? from);
  const initials = (name) => name.replace(/^g:/, "").split(/\s+/).map((w) => w[0] ?? "").join("").slice(0, 2).toUpperCase();
  // Owner replies default "Send to agent" on in threads pi sees and off elsewhere; ticking it in a
  // thread pi lacks sends the reply then forwards the thread so pi receives one message (C7).
  const reply = (id, el, toPi, setError, mic) => {
    const text = el.value.trim();
    if (!text) return;
    stopDictation(mic);
    setError("");
    submit(`reply:${id}`, { type: "reply", comment: id, id: crypto.randomUUID(), text, ...(toPi === false ? { forPi: false } : {}) },
      { forward: toPi && !forPi().has(id) ? id : null, done: () => (el.value = ""), failed: setError, partial: (why) => { el.value = ""; setError(why); } });
  };
  const resolve = (id) => comments_room.send({ type: "resolve", comment: id });
  const resolveAll = () => { for (const t of threads(clog)) if (!t.resolved) resolve(t.id); };
  const [now, setNow] = createSignal(Date.now());
  setInterval(() => setNow(Date.now()), 30_000);
  const age = (ts) => {
    const s = Math.max(0, (now() - ts) / 1000);
    return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : s < 604800 ? `${Math.floor(s / 86400)}d` : `${Math.floor(s / 604800)}w`;
  };
  const [expanded, setExpanded] = createSignal(new Set()), [highlight, setHighlight] = createSignal(null);
  const expand = (id, on) => setExpanded((s) => { const n = new Set(s); (on ?? !n.has(id)) ? n.add(id) : n.delete(id); return n; });
  const focusThread = (id) => {
    if (!modeOn) setMode(true);
    setHighlight(id);
    if (matchMedia("(max-width: 640px)").matches) setCommentsOpen(false);
  };
  const openThread = (id) => setHighlight(id);
  addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (moving() !== null) { cancelMove(); e.preventDefault(); return; }
    if (highlight() !== null) setHighlight(null);
  });
  const [moving, setMoving] = createSignal(null);
  const startMove = (id) => { setHighlight(null); closePin(); if (!modeOn) setMode(true); setMoving(id); };
  const cancelMove = () => { setMoving(null); if (pinned()?.move !== undefined) closePin(); };
  let moveButton;
  const confirmMove = () => {
    const pin = pinned();
    if (pin?.move === undefined) return;
    setPinError("");
    submit("pin", { type: "edit", comment: pin.move, anchor: pin.anchor }, {
      done: () => { if (pinned() === pin) { closePin(); setMoving(null); setHighlight(pin.move); } },
      failed: (why) => (pinned() === pin ? setPinError(why) : setRoomError(why)), partial: setRoomError });
  };

  const [shareOpen, setShareOpen] = createSignal(false), [commentsOpen, setCommentsOpen] = createSignal(false);
  const [showResolved, setShowResolved] = createSignal(false);
  let filterEl;
  const [filterOpen, setFilterOpen] = createSignal(false);
  addEventListener("pointerdown", (e) => filterOpen() && !filterEl?.contains(e.target) && setFilterOpen(false));
  const all = createMemo(() => threads(cmsgs()));
  // Shared popover positioning for hover previews and open thread cards (flips left near frame edge).
  const popoverAt = (p, width) => ({ left: `${p.x + 32 + width > host.clientWidth ? Math.max(4, p.x - width - 8) : p.x + 32}px`,
    top: `${Math.max(4, Math.min(p.y - 30, host.clientHeight - 200))}px` });
  const markers = createMemo(() => {
    const open = new Map(all().filter((t) => !t.resolved).map((t) => [t.id, t]));
    return locatedAt().filter((p) => open.has(p.id)).map((p) => ({ ...p, t: open.get(p.id) }));
  });
  const resolvedCount = () => all().filter((t) => t.resolved).length;
  // A second mic click or the size threshold sends the clip for transcription (C10).
  // Sending, closing or hiding the field, or starting another recording, aborts both
  // capture and transcription so late text cannot land in a different draft.
  const canRecord = !!(boot.dictation && navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  const [dictating, setDictating] = createSignal(null); // { key, finishing }
  let rec = null; // { key, over, finishing, ctl, seen, stream, recorder }
  const release = (cur) => cur.stream?.getTracks().forEach((t) => t.stop());
  const unbind = (cur) => { release(cur); if (rec === cur) { rec = null; setDictating(null); cur.seen.disconnect(); } };
  const endDictation = (gently) => {
    const cur = rec;
    if (!cur) return;
    if (gently) { cur.finishing = true; setDictating({ key: cur.key, finishing: true }); if (cur.recorder?.state === "recording") cur.recorder.stop(); return; }
    end(cur);
  };
  const end = (cur) => { cur.over = true; unbind(cur); cur.ctl.abort(); if (cur.recorder?.state === "recording") cur.recorder.stop(); };
  const stopDictation = (key) => { if (rec && (key === undefined || rec.key === key)) endDictation(false); };
  const dictate = async (key, el, setError) => {
    if (rec?.key === key) return rec.finishing ? undefined : endDictation(true);
    if (el.readOnly) return;
    stopDictation();
    const cur = { key, over: false, finishing: false, ctl: new AbortController(), seen: new ResizeObserver(() => { if (!el.getClientRects().length) stopDictation(key); }) };
    rec = cur; setDictating({ key, finishing: false }); setError("");
    cur.seen.observe(el);
    const fail = (why) => {
      if (!cur.over) setError(`Dictation: ${why}`);
      end(cur);
    };
    const tooLarge = `the recording is over ${MAX_DICTATION_BYTES / 1024 / 1024} MB; not sent`;
    try { cur.stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) { return fail(e.message || e.name); }
    if (cur.over || cur.finishing) return unbind(cur);
    const chunks = [];
    let bytes = 0;
    try { cur.recorder = new MediaRecorder(cur.stream, { audioBitsPerSecond: 32_000 }); } catch (e) { return fail(e.message || e.name); }
    cur.recorder.onerror = (e) => fail(e.error?.message || "the recording failed");
    cur.recorder.ondataavailable = (e) => {
      chunks.push(e.data); bytes += e.data.size;
      if (bytes > MAX_DICTATION_BYTES) return fail(tooLarge);
      // Leave 64 KiB of headroom for the final chunk and container trailer.
      if (bytes >= MAX_DICTATION_BYTES - 64 * 1024 && rec === cur && !cur.finishing) endDictation(true);
    };
    cur.recorder.onstop = async () => {
      release(cur);
      if (cur.over) return;
      const clip = new Blob(chunks, { type: cur.recorder.mimeType });
      if (clip.size > MAX_DICTATION_BYTES) return fail(tooLarge);
      let said;
      try {
        const r = await fetch(withK(`/api/artifacts/${encodeURIComponent(boot.artifact)}/dictate`),
          { method: "POST", headers: { "content-type": clip.type }, body: clip, signal: cur.ctl.signal });
        const data = await r.json().catch(() => null);
        if (!r.ok) throw new Error(data?.error ?? `HTTP ${r.status}`);
        if (typeof data?.text !== "string") throw new Error("the server's reply had no text");
        said = data.text.trim();
      } catch (e) { return fail(e.message); }
      if (cur.over) return;
      if (el.readOnly) return fail(`the field is being sent; not added: "${said.length > 80 ? said.slice(0, 80) + "…" : said}"`);
      unbind(cur);
      if (!said) return setError("Dictation: no speech heard");
      const sep = el.value ? " " : "", room = MAX_TEXT - el.value.length - sep.length;
      if (said.length <= room) { el.value += sep + said; return; }
      const fit = said.slice(0, Math.max(0, room)), cut = fit.length < said.length && fit.lastIndexOf(" ") > 0 && !/\s/.test(said[fit.length]) ? fit.slice(0, fit.lastIndexOf(" ")) : fit;
      if (cut) el.value += sep + cut;
      const rest = said.slice(cut.length).trim();
      setError(`Dictation: the field is full (${MAX_TEXT} characters); not added: "${rest.length > 80 ? rest.slice(0, 80) + "…" : rest}"`);
    };
    try { cur.recorder.start(1000); } catch (e) { return fail(e.message || e.name); }
  };
  const Mic = (props) => {
    onSettled(() => () => stopDictation(props.key));
    const mine = () => (dictating()?.key === props.key ? dictating() : null);
    const label = () => (mine() ? (mine().finishing ? "Transcribing…" : "Stop dictation") : "Dictate");
    return (
      <Show when={canRecord}>
        <Show when={mine()?.finishing}><span class="mic-status" data-testid="mic-status" role="status">Transcribing…</span></Show>
        <button type="button" class="mic" data-testid="mic" aria-pressed={String(!!mine() && !mine().finishing)} disabled={!!mine()?.finishing || !!props.sending?.()}
          title={label()}
          onClick={() => dictate(props.key, props.input(), props.setError)}>
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="5.5" y="1.5" width="5" height="8" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.5" /><path d="M3 7.5a5 5 0 0 0 10 0M8 12.5V15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
          <span class="sr">{label()}</span>
        </button>
      </Show>
    );
  };
  // Shared thread row used by both the Comments panel (card = false) and the marker popover card (card = true).
  const Thread = (t, card = false) => {
    const id = t().id;
    let replyInput;
    const [menuOpen, setMenuOpen] = createSignal(false);
    const header = () => { const a = t().anchor; return !a ? null : a.span?.quote ? { quote: a.span.quote } : a.region ? { text: "Selected area" } : a.label ? { text: a.label } : null; };
    const canForward = () => boot.viewer.kind === "owner" && !forPi().has(id);
    const mine = (from) => from === boot.viewer.id, mayManage = () => mine(t().from) || boot.viewer.kind === "owner";
    const hasMenu = () => mine(t().from) || mayManage() || (card && canForward());
    // Editing target: null, "root", or "reply:<id>" (legacy replies without an id stay read-only).
    const [editing, setEditing] = createSignal(null), [editError, setEditError] = createSignal("");
    const [confirmDelete, setConfirmDelete] = createSignal(false);
    const editKey = `edit:${id}`, editBusy = () => busy().has(editKey);
    let editInput;
    const openEditor = (which) => { setEditError(""); setEditing(which); };
    const closeEditor = () => { if (!editBusy()) setEditing(null); };
    const saveEdit = (reply) => {
      const text = editInput.value.trim();
      if (!text) return;
      setEditError("");
      submit(editKey, { type: "edit", comment: id, ...(reply ? { reply } : {}), text }, { done: () => setEditing(null), failed: setEditError, partial: setEditError });
    };
    // Read initial value untracked so incoming room updates do not reset an active edit draft.
    const editor = (value, reply) => (<>
      <div class="edit-box">
        <textarea ref={(el) => { editInput = el; el.value = untrack(value); queueMicrotask(() => el.focus()); }} data-testid="thread-edit-input" maxLength={MAX_TEXT} rows="2" readOnly={editBusy()}
          onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); closeEditor(); } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) saveEdit(reply); }} />
        <div class="row"><span class="spacer" />
          <button type="button" class="ghost small" data-testid="thread-edit-cancel" disabled={editBusy()} onClick={closeEditor}>Cancel</button>
          <button type="button" class="small" data-testid="thread-edit-save" disabled={editBusy()} onClick={() => saveEdit(reply)}>Save</button>
        </div>
      </div>
      <Show when={editError()}><p class="error" role="alert" data-testid="thread-edit-error">{editError()}</p></Show>
    </>);
    const [replyError, setReplyError] = createSignal("");
    const n = () => t().replies.length;
    const [toPiChoice, setToPi] = createSignal(null);
    const toPi = () => boot.viewer.kind === "owner" ? toPiChoice() ?? forPi().has(id) : undefined;
    const micKey = `${card ? "card" : "reply"}:${id}`; // separate dictation keys for card and panel fields
    const send = () => reply(id, replyInput, toPi(), setReplyError, micKey);
    const agentBox = () => (
      <label class="check hint reply-agent" title="Send this reply to pi; unticked, it stays a note for people (you can forward it later)">
        <input type="checkbox" data-testid="thread-reply-agent" checked={toPi()} onChange={(e) => setToPi(e.currentTarget.checked)} /> Send to agent
      </label>
    );
    return (
      <li class="thread" data-testid={card ? "thread-card" : "thread"} data-id={id} data-resolved={String(t().resolved)} data-for-pi={String(forPi().has(id))} hidden={!card && t().resolved && !showResolved()}
        data-highlight={highlight() === id ? "" : undefined} title={card ? undefined : "Show it on the page"}
        onClick={(e) => !card && !e.target.closest("button, textarea, input, label, a") && focusThread(id)}>
        <Show when={card && header()}>{(h) => (
          <div class="card-header" data-testid="thread-card-header">{h().quote ? <blockquote class="pin-quote">{h().quote}</blockquote> : h().text}</div>
        )}</Show>
        <div class="by">
          <span class="avatar" aria-hidden="true" data-from={t().from === "agent" ? "agent" : undefined}>{initials(who(t().from))}</span>
          <b data-testid="thread-author">{who(t().from)}</b>
          <time data-testid="thread-age" datetime={new Date(t().ts).toISOString()} title={new Date(t().ts).toLocaleString()}>{age(t().ts)}</time>
          <span class="spacer" />
          <Show when={!t().resolved}>
            <button type="button" class="ghost icon small" data-testid="thread-resolve" title="Resolve" onClick={() => resolve(id)}>
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
              <span class="sr">Resolve</span>
            </button>
          </Show>
          <Show when={hasMenu()}>
            <div class="card-menu">
              <button type="button" class="ghost icon small" data-testid="thread-card-menu" aria-haspopup="menu" aria-expanded={String(menuOpen())} title="More" onClick={() => setMenuOpen(!menuOpen())}>…</button>
              <div class="menu" role="menu" hidden={!menuOpen()}>
                <Show when={mine(t().from)}><button type="button" role="menuitem" data-testid="thread-menu-edit" onClick={() => { setMenuOpen(false); openEditor("root"); }}>Edit</button></Show>
                <Show when={mayManage()}><button type="button" role="menuitem" data-testid="thread-menu-move" onClick={() => { setMenuOpen(false); startMove(id); }}>Move pin</button></Show>
                <Show when={card && canForward()}><button type="button" role="menuitem" data-testid="thread-card-forward" onClick={() => { setMenuOpen(false); forward(id); }}>Forward to pi</button></Show>
                <Show when={mayManage()}><button type="button" role="menuitem" class="danger" data-testid="thread-menu-delete" onClick={() => { setMenuOpen(false); setConfirmDelete(true); }}>Delete thread</button></Show>
              </div>
            </div>
          </Show>
          <Show when={card}>
            <button type="button" class="ghost icon small" data-testid="thread-card-close" title="Close" onClick={() => setHighlight(null)}>×</button>
          </Show>
        </div>
        <Show when={confirmDelete()}>
          <div class="confirm" role="alertdialog" data-testid="thread-delete-confirm">
            <span>Delete this thread for everyone?</span><span class="spacer" />
            <button type="button" class="ghost small" onClick={() => setConfirmDelete(false)}>Cancel</button>
            <button type="button" class="small danger" data-testid="thread-delete-yes" onClick={() => { setConfirmDelete(false); comments_room.send({ type: "delete", comment: id }); if (highlight() === id) setHighlight(null); }}>Delete</button>
          </div>
        </Show>
        <Show when={editing() === "root"} fallback={
          <p data-testid="comment"><Show when={forPi().has(id)}><span class="chip" data-testid="thread-agent-chip" title="Sent to pi">@pi</span> </Show>{t().text}<Show when={t().edited}> <span class="edited" data-testid="thread-edited">(edited)</span></Show></p>
        }>{editor(() => t().text)}</Show>
        <div class="meta" hidden={card}>
          <button type="button" class="link" data-testid="thread-replies-toggle" aria-expanded={String(expanded().has(id))} onClick={() => expand(id)}>
            {n() ? `${n()} ${n() === 1 ? "reply" : "replies"}` : "Reply"}
          </button>
          <Show when={t().resolved}><span class="badge done" data-testid="thread-resolved">resolved</span></Show>
          <Show when={boot.viewer.kind === "owner" && !forPi().has(id)}>
            <button type="button" class="ghost small" data-testid="comment-forward" onClick={() => forward(id)}>Forward to pi</button>
          </Show>
        </div>
        <Show when={piWorking(id)}>
          <p class="working" data-testid="thread-working" role="status"><span class="dot" aria-hidden="true" />pi is working…</p>
        </Show>
        <div class="replies" data-testid="thread-replies" hidden={!card && !expanded().has(id)}>
          {/* Keyed by reply id (or seq for legacy replies) so an active editor survives incoming room messages. */}
          <For each={t().replies} keyed={(r) => r.id ?? `seq:${r.seq}`}>{(r) => {
            const rid = r().id, mineKey = `reply:${rid}`;
            return (
              <div class="reply" data-testid="reply-row" data-reply-id={rid ?? ""} data-for-pi={String(piHasReply(id, r()))}>
                <Show when={rid && editing() === mineKey} fallback={<p data-testid="thread-reply"><b>{who(r().from)}</b> {r().text}<Show when={r().edited}> <span class="edited">(edited)</span></Show></p>}>{editor(() => r().text, rid)}</Show>
                <Show when={rid && mine(r().from) && editing() !== mineKey}><button type="button" class="link" data-testid="reply-edit" onClick={() => openEditor(mineKey)}>Edit</button></Show>
                <Show when={piHasReply(id, r())}><span class="chip" data-testid="reply-agent-chip" title="Sent to pi">@pi</span></Show>
                <Show when={boot.viewer.kind === "owner" && forPi().has(id) && r().from !== "agent" && rid && !piHasReply(id, r())}>
                  <button type="button" class="ghost small" data-testid="reply-forward" onClick={() => forward(id, rid)}>Forward to pi</button>
                </Show>
                <time title={new Date(r().ts).toLocaleString()}>{age(r().ts)}</time>
              </div>
            );
          }}</For>
          <div class="reply-box">
            <textarea ref={(el) => (replyInput = el)} data-testid="thread-reply-input" maxLength={MAX_TEXT} readOnly={busy().has(`reply:${id}`)} placeholder={toPi() ? "What do you want to edit?" : "Add your comment"} rows="1"
              onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && send()} />
            <Show when={card} fallback={<><Mic key={micKey} input={() => replyInput} setError={setReplyError} sending={() => busy().has(`reply:${id}`)} /><button type="button" class="small" data-testid="thread-reply-send" disabled={busy().has(`reply:${id}`)} onClick={send}>Reply</button></>}>
              <div class="row">
                <Show when={boot.viewer.kind === "owner"}>{agentBox()}</Show>
                <span class="spacer" />
                <Mic key={micKey} input={() => replyInput} setError={setReplyError} sending={() => busy().has(`reply:${id}`)} />
                <button type="button" class="send" data-testid="thread-reply-send" aria-label="Reply" disabled={busy().has(`reply:${id}`)} onClick={send}>
                  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg>
                </button>
              </div>
            </Show>
          </div>
          <Show when={replyError()}><p class="error" role="alert" data-testid="thread-reply-error">{replyError()}</p></Show>
          <Show when={!card && boot.viewer.kind === "owner"}>{agentBox()}</Show>
        </div>
      </li>
    );
  };

  return (
    <main class="viewer">
      <header class="bar">
        <Brand /><span class="sep" aria-hidden="true">/</span>
        <h1 data-testid="artifact-title" title={boot.title}>{boot.title}</h1>
        <span data-testid="artifact-version" hidden>{version() === null ? "" : `v${version()}`}</span>{/* kept hidden for test selectors */}
        <span class="status" data-testid="room-status" data-status={status()} title={`live: ${status()}`}><span class="sr">{status()}</span></span>
        <span class="spacer" />
        <Account />
        <Show when={boot.viewer.kind === "owner"}>
          <button type="button" class="toggle primary" data-testid="share-toggle" aria-expanded={String(shareOpen())} aria-controls="share-panel"
            data-attention={approval()?.waiting ? "approval" : undefined} title={approval()?.waiting ? "A version waits for your approval" : undefined}
            onClick={() => { setShareOpen(!shareOpen()); setCommentsOpen(false); }}>{lock()}Share</button>
        </Show>
        <Show when={boot.canComment}>
          <button type="button" class="toggle icon" data-testid="comment-mode" aria-pressed={String(commentMode())} title={commentMode() ? "Leave comment mode" : "Comment on an element of the page"}
            onClick={commentButton}><span aria-hidden="true">💬</span><span class="sr">Comment mode</span></button>
          <button type="button" class="toggle" data-testid="comments-toggle" aria-expanded={String(commentsOpen())} aria-controls="comments-panel"
            onClick={() => { setCommentsOpen(!commentsOpen()); setShareOpen(false); }}>Comments</button>
        </Show>
        <Show when={boot.viewer.kind === "owner"}>
          <OwnerPanel open={shareOpen()}>
            <Show when={approval()?.waiting}>
              <div class="notice" data-testid="approval">
                v{approval().waiting.version} waits for your approval. Guests see {approval().guestsSee ? `v${approval().guestsSee}` : "nothing yet"}.
                Its tools: {approval().waiting.tools.map((t) => `${t.server}/${t.name} (${t.binding}${t.binding === "owner" ? " " + JSON.stringify(t.args) : ""})`).join(", ") || "none"}
                <button type="button" data-testid="approve" onClick={async () => { await api(`/api/artifacts/${encodeURIComponent(boot.artifact)}/versions/${approval().waiting.version}/approve`, {}); await loadVersion(); }}>Approve for guests</button>
              </div>
            </Show>
          </OwnerPanel>
        </Show>
      </header>
      <Show when={connectNeeded()}>
        <div class="notice" data-testid="connect-needed">
          This page shows your own data from <b>{connectNeeded()}</b>. <button type="button" data-testid="connect" onClick={() => connect(connectNeeded())}>Connect {connectNeeded()}</button>
        </div>
      </Show>
      <Show when={roomError()}><div class="notice" data-testid="comments-error" role="alert">{roomError()}<button type="button" class="ghost small" onClick={() => setRoomError("")}>Dismiss</button></div></Show>
      <Show when={consent()?.declined}><div class="notice" data-testid="consent-declined">You chose not to share your data with this page. Reload to decide again.</div></Show>
      <div class="stage" ref={(el) => (stageEl = el)} data-comment-mode={commentMode() ? "on" : undefined}>
        <Show when={moving()}><div class="move-bar" data-testid="move-bar" role="status">Click a new spot for this comment. <button type="button" class="ghost small" data-testid="move-cancel" onClick={cancelMove}>Cancel</button></div></Show>
        <Show when={pinned()}>
          <div class="pin" data-testid="comment-pin" role="dialog" aria-label={pinned().move !== undefined ? "Move the comment here" : "Comment on this element"} style={{ left: `${pinned().left}px`, top: `${pinned().top}px` }}
            onKeyDown={(e) => e.key === "Escape" && closePin()}>
            <Show when={pinned().anchor.region && pinned().anchor.label}>{(l) => <div class="pin-region-label" data-testid="comment-pin-region-label">{l()}</div>}</Show>
            <Show when={pinned().anchor.region ? "Selected area" : pinned().anchor.label}>{(l) => <div class="pin-location" data-testid="comment-pin-location">{l()}</div>}</Show>
            <Show when={pinned().anchor.span?.quote}><blockquote class="pin-quote" data-testid="comment-pin-quote">{pinned().anchor.span.quote}</blockquote></Show>
            <Show when={pinned().move === undefined} fallback={<>
              <Show when={pinError()}><p class="error" role="alert" data-testid="comment-pin-error">{pinError()}</p></Show>
              <div class="row"><span class="spacer" />
                <button type="button" class="small" data-testid="comment-pin-move" ref={(el) => (moveButton = el)} disabled={busy().has("pin")} onClick={confirmMove}>Move here</button>
              </div>
            </>}>
              <textarea ref={(el) => (pinInput = el)} data-testid="comment-pin-input" maxLength={MAX_TEXT} readOnly={busy().has("pin")} placeholder="Add a comment"
                onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && sendPinned()} />
              <Show when={pinError()}><p class="error" role="alert" data-testid="comment-pin-error">{pinError()}</p></Show>
              <div class="row">
                <Show when={boot.viewer.kind === "owner"} fallback={<span class="hint">{boot.ownerName} decides what goes to pi</span>}>
                  <label class="check hint" title="Untick to keep this comment from pi; you can forward it later"><input type="checkbox" ref={(el) => (pinAgent = el)} data-testid="comment-pin-agent" checked={agentDefault()} /> Send to agent</label>
                </Show>
                <span class="spacer" />
                <Mic key="pin" input={() => pinInput} setError={setPinError} sending={() => busy().has("pin")} />
                <button type="button" class="send" data-testid="comment-pin-send" disabled={busy().has("pin")} aria-label="Comment" title="Comment (Ctrl/⌘ + Enter)" onClick={sendPinned}>
                  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg>
                </button>
              </div>
            </Show>
          </div>
        </Show>
        <Show when={consent()?.needed}>
          <div class="consent" data-testid="consent" role="dialog" aria-label="Allow this page to use your accounts?">
            <h2>Allow this page to read your data?</h2>
            <p>This page (v{version()}) wants to call these tools <b>with your own accounts</b>, read-only:</p>
            <ul><For each={consent().tools}>{(t) => <li><code>{t.name}</code> on <b>{t.server}</b></li>}</For></ul>
            <p class="hint">The page never sees your sign-in. You can say no; it then shows without your data.</p>
            <button type="button" data-testid="consent-allow" onClick={() => answer(true)}>Allow</button>{" "}
            <button type="button" class="ghost" data-testid="consent-decline" onClick={() => answer(false)}>Not now</button>
          </div>
        </Show>
        <div class="frame-wrap">
          <div class="frame" ref={(el) => { host = el; queueMicrotask(loadVersion); }} />
          <div class="markers" data-testid="comment-markers" hidden={!commentMode()}>
            <Show when={liveBox()}>{(b) => <div class="region-box" data-testid="comment-live-box" data-corner={b().corner} style={{ left: `${b().left}px`, top: `${b().top}px`, width: `${b().width}px`, height: `${b().height}px` }} />}</Show>
            <Show when={pinned()?.regionBox}>{(b) => <div class="region-box" data-testid="comment-pin-region" data-corner={b().corner} style={{ left: `${b().left}px`, top: `${b().top}px`, width: `${b().width}px`, height: `${b().height}px` }} />}</Show>
            <For each={draftRects()}>{(r) => <div class="span-highlight draft" data-testid="comment-draft-highlight" style={{ left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` }} />}</For>
            <Show when={pinned()?.draft}>{(d) => <span class="marker draft" data-testid="comment-draft-marker" aria-hidden="true" style={{ left: `${d().x}px`, top: `${d().y}px` }}>{initials(boot.viewer.name ?? "")}</span>}</Show>
            <For each={markers().filter((p) => p.id === highlight())} keyed={(p) => p.id}>{(p) => (<>
              <Show when={p().box}>{(b) => <div class="region-box saved" data-testid="comment-region-box" data-id={p().id} style={{ left: `${b().left}px`, top: `${b().top}px`, width: `${b().width}px`, height: `${b().height}px` }} />}</Show>
              <For each={p().rects}>{(r) => <div class="span-highlight" data-testid="comment-highlight" data-id={p().id}
                style={{ left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` }} onClick={() => openThread(p().id)} />}</For>
            </>)}</For>
            <For each={markers().filter((p) => p.inView)} keyed={(p) => p.id}>{(p) => (
              <button type="button" class="marker" data-testid="comment-marker" data-id={p().id} data-highlight={highlight() === p().id ? "" : undefined}
                style={{ left: `${p().x}px`, top: `${p().y}px` }} onClick={() => openThread(p().id)}
                onMouseEnter={() => setHovered(p().id)} onMouseLeave={() => setHovered(null)}>
                <span aria-hidden="true">{initials(who(p().t.from))}</span><span class="sr">Comment by {who(p().t.from)}: {p().t.text}</span>
              </button>
            )}</For>
            <Show when={markers().find((p) => p.inView && p.id === hovered() && p.id !== highlight())}>{(p) => (
              <div class="marker-preview" data-testid="comment-preview" data-id={p().id} style={popoverAt(p(), 240)}>
                <div class="by"><span class="avatar" aria-hidden="true">{initials(who(p().t.from))}</span><b>{who(p().t.from)}</b><time>{age(p().t.ts)}</time></div>
                <p>{p().t.text}</p>
              </div>
            )}</Show>
          </div>
          {/* Keep the open thread card mounted (hidden when off-screen) and construct Thread outside tracked JSX so drafts survive scrolling. */}
          <For each={commentMode() ? markers().filter((p) => p.id === highlight()) : []} keyed={(p) => p.id}>{(p) => {
            const row = Thread(() => all().find((x) => x.id === p().id) ?? p().t, true);
            return <div class="thread-card" hidden={!p().inView} style={popoverAt(p(), 320)}><ul>{row}</ul></div>;
          }}</For>
        </div>
        <Show when={boot.canComment}>
          <aside class="comments panel" id="comments-panel" data-testid="comments" hidden={!commentsOpen()}>
            <div class="head">
              <h2>All comments</h2>
              <span class="spacer" />
              <button type="button" class="ghost small" data-testid="comments-resolve-all" disabled={!all().some((t) => !t.resolved)} onClick={resolveAll}>Resolve all</button>
              <div class="filter" ref={(el) => (filterEl = el)} onKeyDown={(e) => e.key === "Escape" && setFilterOpen(false)}>
                <button type="button" class="ghost icon" data-testid="comments-filter" title="Filter comments" aria-haspopup="menu" aria-expanded={String(filterOpen())}
                  onClick={() => setFilterOpen(!filterOpen())}>
                  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2 4h12M4.5 8h7M7 12h2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
                  <span class="sr">Filter comments</span>
                </button>
                <div class="menu" role="menu" data-testid="comments-filter-menu" hidden={!filterOpen()}>
                  <button type="button" role="menuitemcheckbox" data-testid="comments-show-resolved" aria-checked={String(showResolved())} aria-controls="comments-threads"
                    onClick={() => setShowResolved(!showResolved())}><span class="tick" aria-hidden="true">{showResolved() ? "✓" : ""}</span>Show resolved ({resolvedCount()})</button>
                </div>
              </div>
            </div>
            <div class="threads">
              {/* Single keyed list (open first) so an unsent reply draft survives a remote resolve. */}
              <ul id="comments-threads" data-testid="comments-threads"><For each={[...all().filter((t) => !t.resolved), ...all().filter((t) => t.resolved)]} keyed={(t) => t.id}>{Thread}</For></ul>
            </div>
            <textarea ref={(el) => (commentInput = el)} data-testid="comment-input" maxLength={MAX_TEXT} readOnly={busy().has("panel")} placeholder="Comment on this page" />
            <Show when={panelError()}><p class="error" role="alert" data-testid="comment-error">{panelError()}</p></Show>
            <Show when={boot.viewer.kind === "owner"}>
              <label class="check hint" title="Untick to keep this comment from pi; you can forward it later"><input type="checkbox" ref={(el) => (panelAgent = el)} data-testid="comment-agent" checked={agentDefault()} /> Send to agent</label>
            </Show>
            <button type="button" data-testid="comment-send" disabled={busy().has("panel")} onClick={addComment}>Comment</button>
          </aside>
        </Show>
      </div>
    </main>
  );
}

const lock = () => <svg class="lock" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.6" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></svg>;
const ACCESS = { private: "Only you can open this page", invited: "Only you and invited guests can open this page", link: "Anyone with the link can open this page" };
function OwnerPanel(props) {
  const [sharing, setSharing] = createSignal(boot.sharing), [invite, setInvite] = createSignal(""), [error, setError] = createSignal("");
  const [link, setLink] = createSignal(""), [warning, setWarning] = createSignal(""), [linkWrite, setLinkWrite] = createSignal(false);
  let label;
  const base = `/api/artifacts/${encodeURIComponent(boot.artifact)}`;
  const share = async (mode) => { try { const r = await api(`${base}/sharing`, { mode }); setSharing(r.sharing); setLink(r.url ?? ""); setWarning(r.warning ?? ""); setLinkWrite(r.link_write); } catch (e) { setError(e.message); } };
  api(base).then((d) => { setLink(d.link ?? ""); setLinkWrite(d.link_write); }, (e) => setError(e.message));
  const toggleLinkWrite = async (on) => { setError(""); try { setLinkWrite((await api(`${base}/link-write`, { on })).link_write); } catch (e) { setError(e.message); setLinkWrite(!on); } };
  const [copied, setCopied] = createSignal(false);
  let copiedTimer;
  const copyLink = async () => { setError(""); try { await navigator.clipboard.writeText(link()); setCopied(true); clearTimeout(copiedTimer); copiedTimer = setTimeout(() => setCopied(false), 2000); } catch (e) { setError(`Copy failed: ${e.message}`); } };
  const makeInvite = async () => { try { setInvite((await api(`${base}/invites`, { label: label.value })).url); } catch (e) { setError(e.message); } };
  return (
    <div class="owner share panel" id="share-panel" role="dialog" aria-label="Share" hidden={!props.open}>
      <h2 title={boot.title}>{boot.title}</h2>
      {props.children}
      <div class="row">
        <input ref={(el) => (label = el)} data-testid="invite-label" placeholder="Invite a guest by name" />
        <button type="button" data-testid="invite-create" onClick={makeInvite}>Invite</button>
      </div>
      <Show when={invite()}><input readonly class="invite-url" data-testid="invite-url" value={invite()} title="Invite link: send it to the guest" /></Show>
      <section>
        <span class="field">People with access</span>
        <div class="person">
          <span class="avatar" aria-hidden="true">{boot.viewer.name.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase()}</span>
          <span class="name">{boot.viewer.name} <span class="hint">(you)</span></span>
          <span class="role">Owner</span>
        </div>
      </section>
      <section>
        <span class="field">General access</span>
        <div class="person">
          <span class="avatar icon">{lock()}</span>
          <select data-testid="sharing" aria-label="General access" value={sharing()} onChange={(e) => share(e.currentTarget.value)}>
            <option value="private">Only you</option><option value="invited">Invited guests</option><option value="link">Anyone with the link</option>
          </select>
        </div>
        <label class="check hint" title="Visitors with the link can then send to the page's room (e.g. vote). They still cannot comment or use tools. Only with sharing 'anyone with the link'.">
          <input type="checkbox" data-testid="link-write" checked={linkWrite()} disabled={sharing() !== "link"} onChange={(e) => toggleLinkWrite(e.currentTarget.checked)} />
          {" "}link visitors may write to the room{sharing() === "link" ? "" : " (only with 'anyone with the link')"}
        </label>
        <Show when={link()}><input readonly class="invite-url" data-testid="link-url" value={link()} /></Show>
        <Show when={warning()}><p class="warning" data-testid="share-warning">⚠️ {warning()}</p></Show>
      </section>
      <Show when={error()}><p class="error">{error()}</p></Show>
      <footer>
        <span class="hint">{ACCESS[sharing()]}</span>
        <Show when={link()}>
          <button type="button" onClick={copyLink}>{copied() ? "Copied" : "Copy link"}</button>
        </Show>
      </footer>
    </div>
  );
}

const pages = {
  home: Home, signin: SignIn, invite: Invite, viewer: Viewer,
  noaccess: () => <main class="page narrow"><h1 data-testid="noaccess">Not found</h1><p>This page does not exist, or you have no access to it.</p></main>,
  notfound: () => <main class="page narrow"><h1>Not found</h1></main>,
};
const Page = pages[boot.page];
render(() => <>{boot.page === "viewer" ? null : <Header />}<Page /></>, document.getElementById("root"));
