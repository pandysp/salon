// Shell restyle: one bar, Share and Comments as collapsed panels; no behaviour change.
// Chunk 3: consent dialog for viewer tools, connect prompt, approval bar and share warning for the owner.
// Comments like Claude's: people reply and resolve (per thread and Resolve all),
// age instead of the version, the @pi chip, collapsed replies, and markers on the page while comment mode is on.
// The shell: the trusted page on the app host. Renders home / sign-in / invite pages and the viewer page, which embeds the
// artifact (content host, sandboxed iframe), owns the room sockets and brokers everything the artifact may do through the
// SDK port (artifact-sdk.js). Boot data comes from the server in <script type="application/json" id="boot">.
import { createSignal, createMemo, For, Show, untrack, onSettled } from "solid-js";
import { render } from "@solidjs/web";
import { startRegistration, startAuthentication } from "@simplewebauthn/browser";
import { connectRoom } from "./room-socket.js";
import { threads, agentItems, checkAnchor, lastChange, MAX_TEXT } from "../worker/comments.js";
import { MAX_DICTATION_BYTES } from "../worker/dictation.js"; // the one clip limit, the Worker's too

const boot = JSON.parse(document.getElementById("boot").textContent);
const K = new URLSearchParams(location.search).get("k"); // link token: sent with every request about this artifact
const withK = (p) => (K ? `${p}${p.includes("?") ? "&" : "?"}k=${encodeURIComponent(K)}` : p);
const api = async (path, body) => {
  const r = await fetch(path, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error ?? data.message ?? `HTTP ${r.status}`), { status: r.status, data });
  return data;
};

// Shell restyle: one slim top bar. The viewer page puts brand and account into
// its own bar (Viewer); the other pages get this one.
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
  // only back to this origin: resolve `return` like the browser will, then compare origins (browsers read "/\host" as
  // "//host", so a prefix check is not enough; review F6)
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
  // whether the app room takes this viewer's writes (/api/view roomWrite; R11)
  const [roomWrite, setRoomWrite] = createSignal(false);
  const [status, setStatus] = createSignal("connecting");
  // chunk 3: consent for viewer tools (per version), connect prompts, and (owner) the approval state
  const [consent, setConsent] = createSignal(null), [connectNeeded, setConnectNeeded] = createSignal(null), [approval, setApproval] = createSignal(null);
  let decided = null, decide = () => {}; // a promise viewer-tool calls wait on until the viewer answers the consent dialog
  let host, frame = null, port = null, log = [];

  // the app room: one socket per viewer, owned by the shell; the artifact only sees what the shell forwards
  const room = connectRoom(withK(`/api/rooms/${encodeURIComponent(boot.artifact)}/app`), {
    onStatus: (s) => {
      setStatus(s); port?.postMessage({ kind: "room.status", status: s });
      // live version swaps: a new version closes every room socket (Room.versionChanged), so a reconnect is the signal; it also
      // covers a dropped connection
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
    f.src = src; // the frame cannot navigate to any other origin: this page's CSP has frame-src <content origin>
    frame = f;
    host.replaceChildren(f);
  };
  const loadVersion = async () => {
    const v = await api(withK(`/api/view/${encodeURIComponent(boot.artifact)}`));
    setApproval(v.approval ?? null);
    if (v.people) { named = v.people; setPeople(named); }
    // a link visitor whose write right changed (the owner's link-write switch) reloads: the page gets the new viewer, and the /v/ GET
    // gives it its visitor cookie before the room socket opens (R11). Everyone else's write right changes only with the version
    // (DoD 6), and the mount below gives the page the new viewer
    if (version() !== null && !boot.canWrite && v.roomWrite !== roomWrite()) return location.reload();
    setRoomWrite(v.roomWrite);
    if (v.version === version()) return;
    setVersion(v.version);
    // a new version asks again (consent is per version); the frame's viewer-tool calls wait for the answer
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
    // a link visitor (no grant) is kind "link" for the page, with no identity, so pages hide their inputs (R10).
    // canWrite: whether room.send reaches the room (R11: link visitors too while the owner lets them write; nobody on a personal version)
    const viewer = { ...(boot.canWrite ? boot.viewer : { kind: "link", id: null, name: null }), canWrite: roomWrite() };
    frame.contentWindow.postMessage({ sdk: "init", viewer }, boot.contentOrigin, [ch.port2]);
    port.postMessage({ kind: "room.status", status: status() });
    port.postMessage({ kind: "room.message", msg: { type: "history", messages: log.slice() } });
    if (modeOn) { port.postMessage({ kind: "comment.mode", on: true }); locate(true); } // a new version's frame stays in comment mode, with its markers
  });

  // the closed list of what an artifact may ask for; anything else is dropped
  // A tool call is bound to the frame that asked (review 2 H2, DECISIONS X2): a call can wait for
  // consent and its result for a slow server while a republish mounts another version, and `port` is then the new frame's. So the
  // port is captured when the call starts (a replaced frame's port is closed, so it is the asking frame's); the call goes on after
  // the consent wait, and its result (or connect prompt) is posted, only while that port is still the current one; else dropped.
  const handle = async (m) => {
    const asker = port, shown = () => asker === port;
    if (m?.kind === "room.send" && !roomWrite()) return console.warn("this viewer cannot write to the room: room.send dropped"); // the room refuses it too (R10, R11)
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
      if (result.error === "not_connected") setConnectNeeded(result.server); // the shell offers the connect link; the artifact cannot open it
      asker.postMessage({ kind: "tools.result", id: m.id, result });
      return;
    }
    if (m?.kind === "comment.pick") return pick(m);
    if (m?.kind === "comment.located") return located(m);
    if (m?.kind === "comment.box") return box(m);
    console.warn("artifact sent an unsupported message; dropped", m?.kind);
  };

  // comments: a second room, written only by this shell. Threads, pi's replies and the forward button; the room checks every message (comments.js), so this UI is a convenience, not the guard.
  // clog: the same list as a plain value, for code that runs right after a change (Solid 2 shows a write to readers only after the flush)
  const [cmsgs, setCmsgs] = createSignal([]), [people, setPeople] = createSignal({});
  let comments_room = null, commentInput, clog = [], named = {}, naming = null;
  const learnNames = (ms) => { // a guest we can't name yet: ask /api/view once more (one request at a time)
    const unknown = ms.map((m) => m.from).filter((f) => f?.startsWith("g:") && f !== boot.viewer.id && !(f in named));
    if (naming || !unknown.length) return;
    naming = api(withK(`/api/view/${encodeURIComponent(boot.artifact)}`)).then((v) => {
      named = { ...Object.fromEntries(unknown.map((f) => [f, undefined])), ...v.people }; // asked once: an id it can't name stays an id
      setPeople(named);
    }).finally(() => (naming = null));
  };
  // One submission per composer (review finding 5; second review M1-M3). A composer (the panel, the
  // pin, a thread's reply box) submits one snapshot: its write (a comment or reply with a new id) and, for a reply sent to pi in a
  // thread pi lacks, the forward of that thread. While it is in flight the composer is frozen (read-only, no second submit), so an
  // echo can never clear newer text. The room's echo or history settles it:
  //   - the write (and its forward, if any) came back -> done (the composer clears);
  //   - the room refused it (socket closed 4003/4008/4009 on the connection it left on) -> "Not sent: <reason>", the text stays;
  //   - the reply came back but its forward did not -> "Reply saved; not sent to pi" (Forward to pi is the retry);
  //   - it left on an open socket and the next connection's history (authoritative) lacks it -> "Not sent: …", the text stays.
  // Writes with no composer (a standalone forward or resolve) that the room refuses show in one shared room error. No new protocol.
  // An edit (Edit, Move pin; review 3 M1/M3) has no id: its echo is the same edit by this viewer (same thread, reply, text or anchor)
  const subs = new Map(); // composer key -> { match, forward, gen, stored, forwarded, done, partial, failed }
  // (review 4 M1) and only one stored after the submission (seq above the last seq this shell had seen), never an older identical edit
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
    if (sub.forward) comments_room.send({ type: "forward", comment: sub.forward, seen: lastChange(clog, sub.forward) }); // seen: what the owner approves (review 4 H1)
  };
  const settle = (ms, gen, history) => {
    for (const [key, sub] of [...subs]) {
      for (const m of ms) {
        if (sub.match(m)) { sub.stored = true; sub.storedSeq = m.seq; }
        // this submission's forward is one stored after its reply: an older forward of the thread (cleared by a guest's edit) is not it (review 5 finding 2)
        if (m.type === "forward" && m.comment === sub.forward && m.reply === undefined && sub.stored && m.seq > sub.storedSeq) sub.forwarded = true;
      }
      if (sub.stored && (!sub.forward || sub.forwarded)) finish(key, "done");
      else if (history && sub.gen !== null && gen > sub.gen) // a later connection's history: what is not in it was not stored
        finish(key, sub.stored ? "partial" : "failed", sub.stored ? "Reply saved; not sent to pi" : "Not confirmed: it may not have been stored, or someone deleted it. Check before sending again.");
    }
  };
  if (boot.canComment) comments_room = connectRoom(`/api/rooms/${encodeURIComponent(boot.artifact)}/comments`, {
    onStatus: () => {},
    onMessage: (m, gen) => { // settle first: a stored pin comment leaves comment mode before any new locate
      const ms = m.type === "history" ? m.messages : [m];
      clog = m.type === "history" ? m.messages : [...clog, m]; setCmsgs(clog); settle(ms, gen, m.type === "history"); locate(false); learnNames(ms);
    },
    onClose: (e, gen) => {
      if (![4003, 4008, 4009].includes(e.code)) return; // a dropped connection: the next history settles what left on it
      const why = e.code === 4009 ? "the comments are full" : e.code === 4008 ? "too many messages at once" : e.reason.replace(/^invalid message: (comments: )?/, "");
      let claimed = false;
      for (const [key, sub] of [...subs]) {
        if (sub.gen !== gen) continue; // queued, or sent on an earlier connection: not this refusal
        claimed = true;
        finish(key, sub.stored ? "partial" : "failed", sub.stored ? `Reply saved; not sent to pi (${why})` : `Not sent: ${why}`);
      }
      if (!claimed) setRoomError(`Not done: ${why}`); // a forward or resolve without a composer
    },
  });
  // the answer belongs to the version whose dialog was answered: a newer version mounted while the yes was being stored keeps its
  // own dialog, and the old version's waiting calls are not started (handle; review 2 H2)
  const answer = async (yes) => {
    const asked = version(), answered = decide;
    if (yes) await api(`/api/consent/${encodeURIComponent(boot.artifact)}`, { version: asked });
    if (version() === asked) setConsent((c) => ({ ...c, needed: false, declined: !yes }));
    answered(yes);
  };
  const connect = async (server) => {
    const r = await api(`/api/connect/${encodeURIComponent(server)}/start`, { return: location.pathname + location.search });
    location.href = r.authorize_url; // top-level navigation to the MCP server's sign-in page; it sends the browser back here
  };
  // "Send to agent": the owner may keep a comment from pi
  // (forPi: false); it can be forwarded later like a guest's. Guests have no box: theirs wait for the owner's forward anyway.
  // The box on new comments (pin and panel) starts with the owner's last choice, kept in this browser; first use = checked. Observed in
  // Claude (after one comment sent unchecked, new composers start unchecked); where Claude keeps it was not observed (lead's brief,
  // chunk 3). Reply boxes keep their own rule (checked in threads pi has).
  const AGENT_KEY = `salon:send-to-agent:${boot.viewer.id}`;
  const [agentDefault, setAgentDefault] = createSignal(localStorage.getItem(AGENT_KEY) !== "false"); // both composers follow it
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
  // comment pins: the comment button switches the page into comment
  // mode (the SDK in the frame frames the hovered element); a click there sends only the element's text and box, and the shell
  // pins a composer at that spot. Since 2026-12-07 (element comments like Claude) the pick carries an anchor
  // (path, sig, label, …; checkAnchor) that travels with the comment instead of a "> quote" prefix in its text.
  const [commentMode, setCommentMode] = createSignal(false), [pinned, setPinned] = createSignal(null), [pinError, setPinError] = createSignal("");
  let stageEl, pinInput, modeOn = false; // modeOn: commentMode() as a plain value (see clog)
  const setMode = (on) => {
    modeOn = on; setCommentMode(on); port?.postMessage({ kind: "comment.mode", on });
    if (on) locate(true); else { stopDictation(); setMoving(null); setPinned(null); draftAnchor = null; setDraftRects([]); setLocated([]); setHighlight(null); setLiveBox(null); }
  };
  // the comment button: comment mode on, and if text is selected in the page it becomes a text-range comment (the frame answers
  // comment.pickSelection with a pick or nothing; chunk 3; protocol: BRIEF-chunk3 / ARCHITECTURE)
  const commentButton = () => { const on = !commentMode(); setMode(on); if (on) port?.postMessage({ kind: "comment.pickSelection" }); };
  // frame data is checked strictly (it is page code): exact keys, finite numbers; anything else dropped with a warning
  const fin = (v) => typeof v === "number" && Number.isFinite(v);
  const exact = (o, ks) => !!o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).length === ks.length && ks.every((k) => Object.hasOwn(o, k));
  const rectOk = (r, positive) => exact(r, ["top", "left", "width", "height"]) && [r.top, r.left, r.width, r.height].every(fin) && (positive ? r.width > 0 && r.height > 0 : r.width >= 0 && r.height >= 0);
  const CORNERS = ["nw", "ne", "sw", "se"];
  // the live box of a region drag in the frame (comment.box), drawn while it runs
  const [liveBox, setLiveBox] = createSignal(null);
  const box = (m) => {
    if (!modeOn) return console.warn("comment.box dropped: comment mode is off");
    if (!exact(m, ["kind", "box"])) return console.warn("comment.box dropped: malformed");
    if (m.box === null) return setLiveBox(null);
    if (!exact(m.box, ["rect", "corner"]) || !rectOk(m.box.rect, false) || !CORNERS.includes(m.box.corner)) return console.warn("comment.box dropped: malformed box");
    setLiveBox({ ...m.box.rect, corner: m.box.corner });
  };
  // markers: while comment mode is on, the shell asks the SDK in the frame where each open thread's
  // anchor is now (comment.locate) and draws the author's avatar at every point it answers (comment.located). Points are in the
  // frame's viewport, which is the marker layer's box. Each answer is the full set for the last request; an anchor the page can't
  // find comes back hidden, so its thread has no marker but stays in the panel (like Claude).
  const [locatedAt, setLocated] = createSignal([]), [hovered, setHovered] = createSignal(null); // hovered: the marker under the pointer
  let lastLocate = "", asked = new Set();
  // the text range being written gets the saved highlight too (as in Claude): the shell asks the frame to locate it under an id no
  // comment can have (comment ids have no ":"), and draws its rects without a marker (small round)
  const DRAFT = "draft:pin";
  let draftAnchor = null;
  const [draftRects, setDraftRects] = createSignal([]);
  const locate = (force) => {
    if (!modeOn || !port) return;
    const anchors = threads(clog).filter((t) => !t.resolved && t.anchor).map((t) => ({ id: t.id, anchor: t.anchor }));
    if (draftAnchor) anchors.push({ id: DRAFT, anchor: draftAnchor });
    const s = JSON.stringify(anchors);
    if (!force && s === lastLocate) return; // replies and comments without anchors change nothing on the page
    lastLocate = s; asked = new Set(anchors.map((a) => a.id));
    port.postMessage({ kind: "comment.locate", anchors });
  };
  const located = (m) => { // frame data: checked like a pick, dropped loudly
    if (!modeOn) return console.warn("comment.located dropped: comment mode is off");
    if (!Array.isArray(m.at)) return console.warn("comment.located dropped: at must be an array");
    const w = host.clientWidth, h = host.clientHeight, out = [];
    // each entry exactly {id, x, y} (finite numbers), {id, x, y, span: {mode, rects}} for a text-range comment (chunk 3), or
    // {id, hidden: true}; id one the last comment.locate asked about, once; else dropped
    const keys = (p, ks) => Object.keys(p).length === ks.length && ks.every((k) => Object.hasOwn(p, k));
    const spanOk = (s) => exact(s, ["mode", "rects"]) && ["exact", "requote", "element"].includes(s.mode) && Array.isArray(s.rects) && s.rects.length <= 64 && s.rects.every((r) => rectOk(r, true));
    const seen = new Set();
    for (const p of m.at) {
      if (!p || typeof p !== "object" || !asked.has(p.id) || seen.has(p.id)) { console.warn("comment.located: entry for a thread not asked about (or twice), dropped", p?.id); continue; }
      seen.add(p.id);
      if (keys(p, ["id", "hidden"]) && p.hidden === true) continue;
      if (!(keys(p, ["id", "x", "y"]) || (keys(p, ["id", "x", "y", "span"]) && spanOk(p.span)) || (keys(p, ["id", "x", "y", "region"]) && rectOk(p.region, true))) || ![p.x, p.y].every((v) => typeof v === "number" && Number.isFinite(v))) { console.warn("comment.located: malformed entry, dropped", p.id); continue; }
      // the marker only inside the frame's box (else scrolled out of view); a span's highlight is clipped by the layer
      // a text range's marker sits at the end of its quote when the page found the quote (inferred, like the avatar at the end of a
      // selection in Claude's composer): the SDK's x, y keep the pin's fraction of a whole paragraph, which drifts from the quote when
      // the text moves or the frame changes width; without rects (mode element, hidden) it stays at x, y
      const rects = p.span ? p.span.rects.map((r) => ({ ...r })) : [], last = rects.at(-1);
      if (p.id === DRAFT) { setDraftRects(rects); continue; } // the range being written: its highlight only
      const [x, y] = last ? [last.left + last.width, last.top] : [p.x, p.y];
      // a region comment: its saved box re-found on the page (SDK E15), drawn while its thread is open
      out.push({ id: p.id, x, y, inView: x >= 0 && y >= 0 && x <= w && y <= h, rects, ...(p.region ? { box: { ...p.region } } : {}) });
    }
    setLocated(out);
  };
  const pick = (m) => {
    let anchor;
    try { anchor = checkAnchor(m.anchor); } catch (e) { return console.warn("comment.pick dropped:", e.message); }
    if (!commentMode()) return console.warn("comment.pick dropped: comment mode is off");
    const r = m.rect; // the picked element's box in frame coordinates, only to place the composer (not stored)
    if (!r || ![r.top, r.left, r.width, r.height].every((v) => typeof v === "number" && Number.isFinite(v))) return console.warn("comment.pick dropped: rect");
    const f = host.getBoundingClientRect(), s = stageEl.getBoundingClientRect();
    // the pick point (anchor x, y are fractions of the frame's viewport): the draft marker sits there, like Claude's avatar while composing
    const draft = { x: anchor.x * f.width, y: anchor.y * f.height };
    // where the composer goes (as observed in Claude): a click's below the element; a text range's below the end of the selection;
    // a region's beside the drag's end point
    const [cl, ct] = anchor.region ? [draft.x + 18, draft.y - 24] : anchor.span ? [draft.x - 20, draft.y + 16] : [r.left, r.top + r.height + 6];
    const left = Math.max(8, Math.min(f.left - s.left + cl, s.width - 328)), top = Math.max(8, Math.min(f.top - s.top + ct, s.height - 220));
    // a region pick: its box (the element's box and the fractions) stays drawn while the composer is open
    const g = anchor.region, regionBox = g && { left: r.left + g.x0 * r.width, top: r.top + g.y0 * r.height, width: (g.x1 - g.x0) * r.width, height: (g.y1 - g.y0) * r.height, corner: anchor.corner };
    setLiveBox(null);
    // Move pin (review 3 M1): the pick only proposes the new spot in the same composer; "Move here" (a person's click in the shell)
    // stores it, since the pick is page data. A deviation from Claude, where the click itself moves the pin (observed: no confirm)
    const move = moving();
    setPinned({ anchor, left, top, regionBox, draft, ...(move !== null ? { move } : {}) });
    const had = !!draftAnchor;
    draftAnchor = anchor.span?.quote ? anchor : null; setDraftRects([]);
    if (had || draftAnchor) locate(true); // only when the draft changes (a click asks nothing new)
    queueMicrotask(() => (move !== null ? moveButton : pinInput)?.focus());
  };
  // no Cancel button (as in Claude): Escape closes the composer; a click elsewhere in comment mode picks anew (lead, 2026-12-08)
  const closePin = () => { if (!pinned()) return; setPinned(null); if (draftAnchor) { draftAnchor = null; setDraftRects([]); locate(true); } };
  const sendPinned = () => {
    const body = pinInput.value.trim();
    if (!body) return;
    stopDictation("pin"); // sent: its dictation ends (review 3 H2)
    setPinError("");
    const pin = pinned(); // the outcome belongs to this pin, not to whatever is pinned when it arrives (M1)
    sendComment("pin", body, pinAgent, pin.anchor, {
      done: () => { if (pinned() === pin) { setMode(false); setCommentsOpen(true); setShareOpen(false); } },
      failed: (why) => (pinned() === pin ? setPinError(why) : setRoomError(why)), partial: setRoomError });
  };
  // exactly what pi gets (the gate itself), by thread id: its replies say which replies pi has, its seqs whether pi still owes an answer
  const forPi = createMemo(() => new Map(agentItems(cmsgs()).map((t) => [t.id, t])));
  // seen: the item's last change as this page shows it, so a guest's edit that lands first is not approved unseen (review 4 H1, X9)
  const forward = (id, reply) => comments_room.send({ type: "forward", comment: id, ...(reply ? { reply } : {}), seen: lastChange(clog, id, reply) });
  const piHasReply = (id, r) => r.from !== "agent" && !!r.id && !!forPi().get(id)?.replies.some((x) => x.id === r.id);
  // pi owes an answer: the latest thing it was asked (the comment or a reply to it) is newer than its own latest reply
  const piWorking = (id) => { const t = forPi().get(id); return !!t && !t.resolved && t.seq > Math.max(0, ...t.replies.filter((r) => r.from === "agent").map((r) => r.seq)); };
  // authors by name: the room knows only `from`; /api/view names the page's invited guests (people), read again when a comment
  // from a guest it doesn't name yet arrives (a guest invited after this page loaded)
  const who = (from) => (from === "owner" ? boot.ownerName : from === "agent" ? "pi" : from === boot.viewer.id ? boot.viewer.name : people()[from] ?? from);
  const initials = (name) => name.replace(/^g:/, "").split(/\s+/).map((w) => w[0] ?? "").join("").slice(0, 2).toUpperCase();
  // people reply and resolve like in Claude (owner and invited guests; the room checks it: comments.js)
  // replies to pi (lead 99633fab, 2026-12-07; the box as observed in Claude): the owner's "Send to agent" is on in a thread pi has and
  // off in the others. Off, the reply carries forPi: false. On in a thread pi lacks, the shell also forwards the thread (the reply
  // first, then the forward, so pi gets one message: the thread with the reply). toPi: the owner's box; undefined for guests,
  // whose replies wait for the owner's forward like a guest comment.
  const reply = (id, el, toPi, setError, mic) => {
    const text = el.value.trim();
    if (!text) return;
    stopDictation(mic); // sent: its dictation ends (review 3 H2)
    setError("");
    // one snapshot: the reply, and the thread's forward when it goes to pi in a thread pi lacks (M3: both outcomes are watched)
    submit(`reply:${id}`, { type: "reply", comment: id, id: crypto.randomUUID(), text, ...(toPi === false ? { forPi: false } : {}) },
      { forward: toPi && !forPi().has(id) ? id : null, done: () => (el.value = ""), failed: setError, partial: (why) => { el.value = ""; setError(why); } });
  };
  const resolve = (id) => comments_room.send({ type: "resolve", comment: id });
  const resolveAll = () => { for (const t of threads(clog)) if (!t.resolved) resolve(t.id); }; // one resolve per open thread
  // age like Claude ("1h") instead of the version; the version stays in the data
  const [now, setNow] = createSignal(Date.now());
  setInterval(() => setNow(Date.now()), 30_000);
  const age = (ts) => {
    const s = Math.max(0, (now() - ts) / 1000);
    return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : s < 604800 ? `${Math.floor(s / 86400)}d` : `${Math.floor(s / 604800)}w`;
  };
  // replies are collapsed behind "N replies"; a thread clicked in the panel turns comment mode on and lights up its marker;
  // a marker clicked on the page opens its thread in the panel
  const [expanded, setExpanded] = createSignal(new Set()), [highlight, setHighlight] = createSignal(null);
  const expand = (id, on) => setExpanded((s) => { const n = new Set(s); (on ?? !n.has(id)) ? n.add(id) : n.delete(id); return n; });
  const focusThread = (id) => {
    if (!modeOn) setMode(true);
    setHighlight(id);
    if (matchMedia("(max-width: 640px)").matches) setCommentsOpen(false); // on a phone the panel covers the page
  };
  // the open thread shows as a card at its marker (as in Claude, 2026-12-08): a marker or highlight click opens it; × or Escape closes it
  const openThread = (id) => setHighlight(id);
  // Escape: cancels a pin move first, else closes the open card
  addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (moving() !== null) { cancelMove(); e.preventDefault(); return; }
    if (highlight() !== null) setHighlight(null);
  });
  // the thread menu (2026-12-08, Claude parity): Edit, Move pin and Delete thread; the room checks who may (comments.js)
  // Edit and Move pin go through submit (one snapshot, settled by the echo): saveEdit in Thread, confirmMove below
  const [moving, setMoving] = createSignal(null); // the thread whose pin is being moved: the next pick is its new anchor
  const startMove = (id) => { setHighlight(null); closePin(); if (!modeOn) setMode(true); setMoving(id); };
  const cancelMove = () => { setMoving(null); if (pinned()?.move !== undefined) closePin(); };
  let moveButton;
  const confirmMove = () => {
    const pin = pinned();
    if (pin?.move === undefined) return;
    setPinError("");
    submit("pin", { type: "edit", comment: pin.move, anchor: pin.anchor }, {
      done: () => { if (pinned() === pin) { closePin(); setMoving(null); setHighlight(pin.move); } }, // its card opens at the new spot
      failed: (why) => (pinned() === pin ? setPinError(why) : setRoomError(why)), partial: setRoomError });
  };

  // shell restyle: Share (owner panel) and Comments are collapsed by default; both stay mounted and are only hidden
  const [shareOpen, setShareOpen] = createSignal(false), [commentsOpen, setCommentsOpen] = createSignal(false);
  // comment states: resolved threads fold away behind one toggle,
  // like Claude Artifacts; they stay mounted (hidden), so their live state still updates
  const [showResolved, setShowResolved] = createSignal(false);
  // comments filter: "Show resolved" lives in a small filter menu like
  // Claude's 'All comments' card. No "all pages" scope: no route lists comments across pages (only the per-artifact comments room)
  let filterEl;
  const [filterOpen, setFilterOpen] = createSignal(false);
  addEventListener("pointerdown", (e) => filterOpen() && !filterEl?.contains(e.target) && setFilterOpen(false));
  const all = createMemo(() => threads(cmsgs()));
  // the marker popover's place, shared by the hover preview and the open thread's card (the card is the panel's thread row shown in
  // the same popover spot): right of the marker, flipped left near the frame's right edge (inferred), kept inside the frame's height
  const popoverAt = (p, width) => ({ left: `${p.x + 32 + width > host.clientWidth ? Math.max(4, p.x - width - 8) : p.x + 32}px`,
    top: `${Math.max(4, Math.min(p.y - 30, host.clientHeight - 200))}px` });
  const markers = createMemo(() => { // located points of threads still open (a resolve takes its marker away at once)
    const open = new Map(all().filter((t) => !t.resolved).map((t) => [t.id, t]));
    return locatedAt().filter((p) => open.has(p.id)).map((p) => ({ ...p, t: open.get(p.id) }));
  });
  const resolvedCount = () => all().filter((t) => t.resolved).length;
  // one row per thread id (keyed For: t is an accessor), so a reply draft and its focus survive other people's messages
  // Dictation through AssemblyAI (DECISIONS C10; the owner: "okay, let's just start with dictaction"; this engine,
  // replacing the browser's speech recognition, which Helium lacks): Claude's composer and reply fields have a microphone left of the
  // send arrow (observed). The first press records the microphone (MediaRecorder), the second press stops it (or, on its own, the clip nearing
  // MAX_DICTATION_BYTES, the one limit; no timer); the clip goes to the
  // Worker's dictate route, which asks the configured transcription service (src/worker/transcribers.ts); "Transcribing…" until the answer, then the cleaned-up text is added to the field. Nothing is
  // sent on its own. No getUserMedia or MediaRecorder: no button. One dictation at a time; errors show in the field's own error line.
  // A dictation is bound to its field (review 3 H2): it ends when the field is sent, closed (unmounted: Mic's
  // cleanup) or hidden (a ResizeObserver sees it lose its box: a card off screen, the panel or replies folded): the recorder and the
  // microphone stop, the request is aborted, a late answer is dropped. Only the second press ends it gently: the clip is still transcribed.
  // A stopped dictation stays bound to its field until its answer (review 4 L1, `finishing`): it lands while the field is open, and a send,
  // a close, a hide or a new dictation ends it like a recording one, so it can't land in a field already sent.
  // Dictated text keeps to MAX_TEXT like typing; what doesn't fit is named in the error line, not dropped silently (review 3 L1).
  // the deployment's TRANSCRIBER is not "none" (boot.dictation), and the browser can record
  const canRecord = !!(boot.dictation && navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  const [dictating, setDictating] = createSignal(null); // { key, finishing } of the field being dictated into
  let rec = null; // { key, over, finishing, ctl, seen, stream, recorder }
  const release = (cur) => cur.stream?.getTracks().forEach((t) => t.stop()); // the microphone is off
  const unbind = (cur) => { release(cur); if (rec === cur) { rec = null; setDictating(null); cur.seen.disconnect(); } };
  const endDictation = (gently) => {
    const cur = rec;
    if (!cur) return;
    if (gently) { cur.finishing = true; setDictating({ key: cur.key, finishing: true }); if (cur.recorder?.state === "recording") cur.recorder.stop(); return; }
    end(cur);
  };
  // ended for good: nothing more is sent or added, the microphone is off, the request aborted
  const end = (cur) => { cur.over = true; unbind(cur); cur.ctl.abort(); if (cur.recorder?.state === "recording") cur.recorder.stop(); };
  const stopDictation = (key) => { if (rec && (key === undefined || rec.key === key)) endDictation(false); };
  // Review astra: M4 a recorder that cannot start or fails, L4 a clip over the limit, and a field waiting for
  // its send (M5) all end through fail(): nothing is uploaded, the microphone is released, the button resets, the error shows. L2: a reply
  // without a string text is an error, not words.
  const dictate = async (key, el, setError) => {
    if (rec?.key === key) return rec.finishing ? undefined : endDictation(true); // the second press stops it; transcribing, the press waits
    if (el.readOnly) return; // its text is being sent (the button is disabled meanwhile, M5)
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
    if (cur.over || cur.finishing) return unbind(cur); // ended or stopped before the microphone was on: nothing recorded
    const chunks = [];
    let bytes = 0;
    try { cur.recorder = new MediaRecorder(cur.stream, { audioBitsPerSecond: 32_000 }); } catch (e) { return fail(e.message || e.name); }
    cur.recorder.onerror = (e) => fail(e.error?.message || "the recording failed");
    cur.recorder.ondataavailable = (e) => {
      chunks.push(e.data); bytes += e.data.size;
      if (bytes > MAX_DICTATION_BYTES) return fail(tooLarge); // the hard limit, as the chunks come (L4)
      // near the limit it stops on its own; 64 KB is room for the last second's chunk (~4-6 KB) and the container's ending
      if (bytes >= MAX_DICTATION_BYTES - 64 * 1024 && rec === cur && !cur.finishing) endDictation(true);
    };
    cur.recorder.onstop = async () => {
      release(cur);
      if (cur.over) return; // ended, not stopped: nothing is sent
      const clip = new Blob(chunks, { type: cur.recorder.mimeType });
      if (clip.size > MAX_DICTATION_BYTES) return fail(tooLarge); // and the whole clip before the upload, whatever the chunks did (L4; the lead, 2026-12-11)
      let said;
      try {
        const r = await fetch(withK(`/api/artifacts/${encodeURIComponent(boot.artifact)}/dictate`),
          { method: "POST", headers: { "content-type": clip.type }, body: clip, signal: cur.ctl.signal });
        const data = await r.json().catch(() => null);
        if (!r.ok) throw new Error(data?.error ?? `HTTP ${r.status}`);
        if (typeof data?.text !== "string") throw new Error("the server's reply had no text"); // L2
        said = data.text.trim();
      } catch (e) { return fail(e.message); }
      if (cur.over) return; // its field was sent, closed or hidden while it was transcribing: dropped
      if (el.readOnly) return fail(`the field is being sent; not added: "${said.length > 80 ? said.slice(0, 80) + "…" : said}"`); // M5
      unbind(cur);
      if (!said) return setError("Dictation: no speech heard");
      const sep = el.value ? " " : "", room = MAX_TEXT - el.value.length - sep.length;
      if (said.length <= room) { el.value += sep + said; return; } // into the field; sending stays the person's press
      const fit = said.slice(0, Math.max(0, room)), cut = fit.length < said.length && fit.lastIndexOf(" ") > 0 && !/\s/.test(said[fit.length]) ? fit.slice(0, fit.lastIndexOf(" ")) : fit;
      if (cut) el.value += sep + cut;
      const rest = said.slice(cut.length).trim();
      setError(`Dictation: the field is full (${MAX_TEXT} characters); not added: "${rest.length > 80 ? rest.slice(0, 80) + "…" : rest}"`);
    };
    try { cur.recorder.start(1000); } catch (e) { return fail(e.message || e.name); } // a chunk per second, so the size is known while recording
  };
  const Mic = (props) => {
    onSettled(() => () => stopDictation(props.key)); // its field is gone: the dictation ends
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
  // one thread row for both places (2026-12-08, Claude parity): the panel's list (card false) and the card at the marker (card true): same
  // comment, replies, reply box, resolve and one-snapshot send; the card adds Claude's header (quote, "Selected area" or the element's
  // label), a "…" menu with the actions Salon already has, and × to close; its replies are always shown
  const Thread = (t, card = false) => {
    const id = t().id;
    let replyInput;
    const [menuOpen, setMenuOpen] = createSignal(false);
    const header = () => { const a = t().anchor; return !a ? null : a.span?.quote ? { quote: a.span.quote } : a.region ? { text: "Selected area" } : a.label ? { text: a.label } : null; };
    const canForward = () => boot.viewer.kind === "owner" && !forPi().has(id);
    const mine = (from) => from === boot.viewer.id, mayManage = () => mine(t().from) || boot.viewer.kind === "owner"; // the lead's rule
    const hasMenu = () => mine(t().from) || mayManage() || (card && canForward());
    // what is being edited (review 3 M2): null (nothing), "root" (the comment) or "reply:<id>"; replies without an id (stored before
    // replies had ids, e.g. pi's) are read-only
    const [editing, setEditing] = createSignal(null), [editError, setEditError] = createSignal("");
    const [confirmDelete, setConfirmDelete] = createSignal(false);
    const editKey = `edit:${id}`, editBusy = () => busy().has(editKey);
    let editInput;
    const openEditor = (which) => { setEditError(""); setEditing(which); };
    const closeEditor = () => { if (!editBusy()) setEditing(null); };
    // one snapshot like a reply (review 3 M3): frozen while in flight, closed on its echo; refused or lost, it stays open with the error
    const saveEdit = (reply) => {
      const text = editInput.value.trim();
      if (!text) return;
      setEditError("");
      submit(editKey, { type: "edit", comment: id, ...(reply ? { reply } : {}), text }, { done: () => setEditing(null), failed: setEditError, partial: setEditError });
    };
    // value: a getter read once, when the field opens, so a live re-projection of the thread never resets the draft (review 3 M3)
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
    // the owner's "Send to agent" for this thread: their last choice, else on exactly when pi has the thread
    const [toPiChoice, setToPi] = createSignal(null);
    const toPi = () => boot.viewer.kind === "owner" ? toPiChoice() ?? forPi().has(id) : undefined;
    const micKey = `${card ? "card" : "reply"}:${id}`; // the card's field and the panel row's are two fields: two dictation keys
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
        {/* Delete thread asks first (inferred: not seen in Claude); gone for everyone once confirmed */}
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
        {/* pi has the thread (the owner's own, or forwarded) and has not answered the latest comment or reply to it, nor resolved it */}
        <Show when={piWorking(id)}>
          <p class="working" data-testid="thread-working" role="status"><span class="dot" aria-hidden="true" />pi is working…</p>
        </Show>
        <div class="replies" data-testid="thread-replies" hidden={!card && !expanded().has(id)}>
          {/* keyed by the reply's id (by its seq if it has none), so an open editor survives other messages (review 3 M3): r is an accessor */}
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
            {/* placeholders as in Claude: an edit request when it goes to the agent, a plain comment otherwise */}
            <textarea ref={(el) => (replyInput = el)} data-testid="thread-reply-input" maxLength={MAX_TEXT} readOnly={busy().has(`reply:${id}`)} placeholder={toPi() ? "What do you want to edit?" : "Add your comment"} rows="1"
              onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && send()} />
            {/* the owner's box: on in a thread pi has, off elsewhere (ticking it there hands the thread to pi with the reply); guests get none.
                In the card it sits in one row with the microphone and the arrow inside the field's frame, as in Claude; in the panel below */}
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
        <span data-testid="artifact-version" hidden>{version() === null ? "" : `v${version()}`}</span>{/* badge dropped; kept hidden because tests read it. */}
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
            onClick={() => { setCommentsOpen(!commentsOpen()); setShareOpen(false); }}>Comments</button>{/* closing the panel closes the open thread */}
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
      {/* a refused write that no composer owns (a forward or a resolve): one shared, visible room error (review 2, M3) */}
      <Show when={roomError()}><div class="notice" data-testid="comments-error" role="alert">{roomError()}<button type="button" class="ghost small" onClick={() => setRoomError("")}>Dismiss</button></div></Show>
      <Show when={consent()?.declined}><div class="notice" data-testid="consent-declined">You chose not to share your data with this page. Reload to decide again.</div></Show>
      <div class="stage" ref={(el) => (stageEl = el)} data-comment-mode={commentMode() ? "on" : undefined}>
        {/* Move pin (as in Claude): a bar at the top of the page; the next pick is the new spot; Escape or Cancel ends it. No arrow-key
            nudging (a gap) */}
        <Show when={moving()}><div class="move-bar" data-testid="move-bar" role="status">Click a new spot for this comment. <button type="button" class="ghost small" data-testid="move-cancel" onClick={cancelMove}>Cancel</button></div></Show>
        <Show when={pinned()}>
          <div class="pin" data-testid="comment-pin" role="dialog" aria-label={pinned().move !== undefined ? "Move the comment here" : "Comment on this element"} style={{ left: `${pinned().left}px`, top: `${pinned().top}px` }}
            onKeyDown={(e) => e.key === "Escape" && closePin()}>
            {/* the location line: the place (a click's label, a text range's place), or "Selected area" for a region (as in Claude) */}
            {/* a region's label (e.g. "Option · 3 elements") above "Selected area", as in Claude's region composer */}
            <Show when={pinned().anchor.region && pinned().anchor.label}>{(l) => <div class="pin-region-label" data-testid="comment-pin-region-label">{l()}</div>}</Show>
            <Show when={pinned().anchor.region ? "Selected area" : pinned().anchor.label}>{(l) => <div class="pin-location" data-testid="comment-pin-location">{l()}</div>}</Show>
            {/* a text-range comment: the place is the location line, the selected text is shown as the quote (like Claude) */}
            <Show when={pinned().anchor.span?.quote}><blockquote class="pin-quote" data-testid="comment-pin-quote">{pinned().anchor.span.quote}</blockquote></Show>
            {/* Move pin (review 3 M1): the picked spot above, "Move here" stores it; Escape or the bar's Cancel ends the move */}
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
                {/* the owner's comments reach pi unless they untick the box (agentItems); guests' reach pi only when the owner forwards them */}
                <Show when={boot.viewer.kind === "owner"} fallback={<span class="hint">{boot.ownerName} decides what goes to pi</span>}>
                  <label class="check hint" title="Untick to keep this comment from pi; you can forward it later"><input type="checkbox" ref={(el) => (pinAgent = el)} data-testid="comment-pin-agent" checked={agentDefault()} /> Send to agent</label>
                </Show>
                <span class="spacer" />
                <Mic key="pin" input={() => pinInput} setError={setPinError} sending={() => busy().has("pin")} />
                {/* the plain send arrow, as in Claude (no Cancel) */}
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
          {/* markers: only in comment mode; the layer has the frame's box, so a located point is a position in it */}
          <div class="markers" data-testid="comment-markers" hidden={!commentMode()}>
            {/* a region drag in progress, and the picked region while its composer is open */}
            {/* dashed amber, a dot at the corner where the drag started (as in Claude) */}
            <Show when={liveBox()}>{(b) => <div class="region-box" data-testid="comment-live-box" data-corner={b().corner} style={{ left: `${b().left}px`, top: `${b().top}px`, width: `${b().width}px`, height: `${b().height}px` }} />}</Show>
            <Show when={pinned()?.regionBox}>{(b) => <div class="region-box" data-testid="comment-pin-region" data-corner={b().corner} style={{ left: `${b().left}px`, top: `${b().top}px`, width: `${b().width}px`, height: `${b().height}px` }} />}</Show>
            <For each={draftRects()}>{(r) => <div class="span-highlight draft" data-testid="comment-draft-highlight" style={{ left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` }} />}</For>
            <Show when={pinned()?.draft}>{(d) => <span class="marker draft" data-testid="comment-draft-marker" aria-hidden="true" style={{ left: `${d().x}px`, top: `${d().y}px` }}>{initials(boot.viewer.name ?? "")}</span>}</Show>
            {/* text-range comments: the marker always; the yellow over the quote (span.rects) only while its thread is open, as in Claude
                (observed: a saved range shows only its marker, also on hover) */}
            <For each={markers().filter((p) => p.id === highlight())} keyed={(p) => p.id}>{(p) => (<>
              {/* a saved region: the dashed amber box, no start dot (as in Claude) */}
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
            {/* the hover preview of a marker (as in Claude): author, age, the comment; no highlight; a click opens the thread as before */}
            <Show when={markers().find((p) => p.inView && p.id === hovered() && p.id !== highlight())}>{(p) => (
              <div class="marker-preview" data-testid="comment-preview" data-id={p().id} style={popoverAt(p(), 240)}>
                <div class="by"><span class="avatar" aria-hidden="true">{initials(who(p().t.from))}</span><b>{who(p().t.from)}</b><time>{age(p().t.ts)}</time></div>
                <p>{p().t.text}</p>
              </div>
            )}</Show>
          </div>
          {/* the open thread as a card at its marker (only in comment mode, only for a thread with a marker on the page) */}
          {/* its marker scrolled out of view: the card stays mounted, hidden, so an unsent reply survives (review 3 M4) */}
          <For each={commentMode() ? markers().filter((p) => p.id === highlight()) : []} keyed={(p) => p.id}>{(p) => {
            // built once per open card, here in the untracked callback: inside the JSX the call would track p() and rebuild the card
            // (and lose its draft) on every new marker position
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
              {/* one keyed list, open threads first: a thread that gets resolved keeps its row (and an unsent reply draft) while it moves
                  down and hides (review finding 4); resolved rows show only with "Show resolved" */}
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

// share popover like Claude Artifacts: lock on Share; title, invite,
// people with access (the owner only: the shell holds no guest list), general access + link-write, footer with Copy link
const lock = () => <svg class="lock" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.6" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></svg>;
const ACCESS = { private: "Only you can open this page", invited: "Only you and invited guests can open this page", link: "Anyone with the link can open this page" };
function OwnerPanel(props) {
  const [sharing, setSharing] = createSignal(boot.sharing), [invite, setInvite] = createSignal(""), [error, setError] = createSignal("");
  const [link, setLink] = createSignal(""), [warning, setWarning] = createSignal(""), [linkWrite, setLinkWrite] = createSignal(false);
  let label;
  const base = `/api/artifacts/${encodeURIComponent(boot.artifact)}`;
  const share = async (mode) => { try { const r = await api(`${base}/sharing`, { mode }); setSharing(r.sharing); setLink(r.url ?? ""); setWarning(r.warning ?? ""); setLinkWrite(r.link_write); } catch (e) { setError(e.message); } };
  api(base).then((d) => { setLink(d.link ?? ""); setLinkWrite(d.link_write); }, (e) => setError(e.message)); // the live link, to copy again (R2); share warning (T8) above
  // R11: The owner lets link visitors write to the room (e.g. vote); off by default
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
        <Show when={link()}>{/* Copy link */}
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
render(() => <>{boot.page === "viewer" ? null : <Header />}<Page /></>, document.getElementById("root")); // the viewer page has its own bar (shell restyle)
