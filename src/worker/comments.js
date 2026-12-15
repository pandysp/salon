// The comments room's rules: what each identity may append, and the gate for pi. Pure functions over the room's stored
// messages (oldest first, each stamped { seq, ts, from } by the room), used by room.js for sockets and by the MCP tools.
//
// Messages (the room stamps seq, ts, from; anything else a client sends is dropped by checkComment):
//   { type: "comment", id, text, version?, forPi?, anchor? }  owner or invited guest (via the shell); forPi: false (owner only) keeps it from pi;
//                                             anchor: where on the page it was made (checkAnchor)
//                                             until forwarded
//   { type: "forward", comment, reply?, seen }  owner only (seen: the target's lastChange() the owner saw, review 4 H1): hands a guest's comment to pi; with `reply`: one reply (a guest's, or the
//                                             owner's kept from pi) in a thread pi already has; a guest's edit or move of a forwarded comment or
//                                             reply clears its forward, so it is forwarded again (review 3 H1)
//   { type: "reply", comment, id, text, forPi? }  the owner or an invited guest on any thread (they see them all), pi (MCP
//                                             reply_comment) on a thread pi can see; forPi: false (owner only) keeps it from pi.
//                                             A reply pi gets is new work for pi, like a comment (replies to pi like Claude's
//                                             sent to pi per reply: lead 99633fab, 2026-12-07)
//   { type: "resolve", comment }              same writers; a repeat resolve is a no-op (checkComment returns null: nothing
//                                             stored, socket kept), so concurrent "Resolve all"s (one per open thread) never clash
//                                             (people reply and resolve like in Claude:, for lead 99633fab)
//
// The gate (spec): only comments whose `from` is the owner (unless sent with forPi: false), or that the owner forwarded, reach pi, by push and by get_comments
// alike. agentItems() is that gate; both paths call it, nothing else decides what pi sees.
import { UserError } from "./errors.ts"; // shared by the shell and the Room's RPC methods, Codex 01a274f1 · 2026-12-14T17:27:03Z
export const MAX_TEXT = 4000;

// Element anchors (element comments like Claude): a comment made by clicking an element in
// comment mode carries where it was made. The SDK builds the anchor inside the artifact frame, so every field is page-controlled,
// untrusted data: this is the one validator (the shell runs it on every pick, the room on every comment) and it keeps only the
// known fields. Shape (click): { path, sig?: { v: 1, tag, h? }, label?, pin: {x,y} in 0..1, doc: {x,y}, x, y, view?, span? {start, quote}, region? {x0, y0, x1, y1, kids?} + corner }; path "" = background.
// The element's box (rect) is not part of the stored anchor (Claude doesn't store it either); the pick carries it next to the anchor.
const ANCHOR_PATH_MAX = 1000, ANCHOR_LABEL_MAX = 1000; // labels: Claude never cuts a long heading (up to 384 chars seen; ec-anchors report)
const fin = (v) => typeof v === "number" && Number.isFinite(v);
const unit = (v) => fin(v) && v >= 0 && v <= 1;
export function checkAnchor(a) {
  const bad = (why) => { throw new UserError(400, `comments: anchor ${why}`); };
  if (a === null || typeof a !== "object" || Array.isArray(a)) bad("must be an object");
  if (typeof a.path !== "string" || a.path.length > ANCHOR_PATH_MAX) bad(`path must be at most ${ANCHOR_PATH_MAX} chars`);
  // path "" = the page background (sent with coordinates only), so no element and no sig
  const bg = a.path === "", s = a.sig;
  if (bg && s !== undefined) bad("a background anchor has no sig");
  // an element whose tag name doesn't fit (e.g. a long custom element) has no sig, as in Claude; it is still an element anchor
  if (!bg && s !== undefined && (s.v !== 1 || typeof s.tag !== "string" || !/^[a-z][a-z0-9-]{0,23}$/.test(s.tag))) bad("sig must be {v:1, tag}");
  if (!bg && s !== undefined && s.h !== undefined && (typeof s.h !== "string" || !/^[0-9a-f]{16}$/.test(s.h))) bad("sig.h must be 16 hex chars");
  if (a.label !== undefined && (typeof a.label !== "string" || a.label.length > ANCHOR_LABEL_MAX)) bad(`label must be at most ${ANCHOR_LABEL_MAX} chars`);
  if (!bg && (!a.pin || !unit(a.pin.x) || !unit(a.pin.y))) bad("pin must be {x,y} in 0..1");
  if (!a.doc || !fin(a.doc.x) || !fin(a.doc.y)) bad("doc must be {x,y}");
  if (!fin(a.x) || !fin(a.y)) bad("x and y must be numbers");
  if (a.view !== undefined && (typeof a.view !== "string" || !/^[0-9a-f]{8}$/.test(a.view))) bad("view must be 8 hex chars");
  // text range (span) and region comments (chunk 3): one or the other, never on a background anchor
  const span = a.span, region = a.region, corner = a.corner;
  if (span !== undefined) {
    if (bg) bad("a background anchor has no span");
    if (!span || !Number.isInteger(span.start) || span.start < 0 || span.start > 16777216) bad("span.start must be an integer 0..16777216");
    if (typeof span.quote !== "string" || span.quote.length > 512 || new TextEncoder().encode(span.quote).length > 512) bad("span.quote must be at most 512 units and 512 bytes");
  }
  if ((region === undefined) !== (corner === undefined)) bad("region and corner come together");
  if (region !== undefined) {
    if (bg || span !== undefined) bad("a region is not on a background anchor or a span");
    if (!region || ![region.x0, region.y0, region.x1, region.y1].every(unit) || !(region.x0 < region.x1) || !(region.y0 < region.y1)) bad("region needs x0 < x1 and y0 < y1, all in 0..1"); // the SDK rounds to 3 decimals
    if (region.kids !== undefined && (!Array.isArray(region.kids) || region.kids.length > 8 || !region.kids.every((k) => Number.isInteger(k) && k >= 0))) bad("region.kids must be at most 8 non-negative integers");
    if (!["nw", "ne", "sw", "se"].includes(corner)) bad("corner must be nw, ne, sw or se");
  }
  return {
    path: a.path, ...(bg || s === undefined ? {} : { sig: { v: 1, tag: s.tag, ...(s.h !== undefined ? { h: s.h } : {}) } }), ...(bg ? {} : { pin: { x: a.pin.x, y: a.pin.y } }),
    ...(a.label !== undefined ? { label: a.label } : {}), doc: { x: a.doc.x, y: a.doc.y }, x: a.x, y: a.y,
    ...(a.view !== undefined ? { view: a.view } : {}),
    ...(span !== undefined ? { span: { start: span.start, quote: span.quote } } : {}),
    ...(region !== undefined ? { region: { x0: region.x0, y0: region.y0, x1: region.x1, y1: region.y1, ...(region.kids !== undefined ? { kids: [...region.kids] } : {}) }, corner } : {}),
  };
}

const who = (from) => (from === "owner" ? "owner" : from === "agent" ? "agent" : "guest"); // only these hold a writing socket (R10)
const text = (v) => typeof v === "string" && v.trim().length > 0 && v.length <= MAX_TEXT;
const ref = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);

// Returns the message to store (only the known fields), null for a no-op (a repeat resolve), or throws an Error with status 400
// saying why it is refused.
export function checkComment(from, msg, messages) {
  const by = who(from);
  const refuse = (why) => { throw new UserError(400, `comments: ${why}`); };
  const gone = new Set(messages.filter((m) => m.type === "delete").map((m) => m.comment)); // deleted threads take no more messages
  const all = new Map(messages.filter((m) => m.type === "comment" && !gone.has(m.id)).map((m) => [m.id, m])); // live threads: targets
  const used = new Set(messages.filter((m) => m.type === "comment").map((m) => m.id)); // every id ever, deleted ones too (review 3 M5)
  const piHas = (id) => agentItems(messages).some((x) => x.id === id && !x.deleted);
  switch (msg.type) {
    case "comment":
      if (by !== "owner" && by !== "guest") refuse(`${by} cannot comment`);
      if (!ref(msg.id) || used.has(msg.id)) refuse("comment id must be new, 1-64 chars [A-Za-z0-9_-]");
      if (!text(msg.text)) refuse(`text must be 1-${MAX_TEXT} chars`);
      if (msg.version !== undefined && !Number.isInteger(msg.version)) refuse("version must be an integer");
      if (msg.forPi !== undefined && (by !== "owner" || typeof msg.forPi !== "boolean")) refuse("forPi is the owner's boolean");
      // stored only when false, so a comment for pi keeps today's shape
      return { type: "comment", id: msg.id, text: msg.text, ...(msg.version !== undefined ? { version: msg.version } : {}), ...(msg.forPi === false ? { forPi: false } : {}),
        ...(msg.anchor !== undefined ? { anchor: checkAnchor(msg.anchor) } : {}) };
    case "forward": {
      if (by !== "owner") refuse("only the owner forwards comments to pi");
      // the owner approves the revision he saw: an edit stored since (e.g. while the forward was on its way) is not approved (review 4 H1)
      const saw = () => { const now = lastChange(messages, msg.comment, msg.reply); if (msg.seen !== now) refuse(`it changed since you looked (seen ${msg.seen}, now ${now}): review it, then forward again`); };
      if (msg.reply !== undefined) { // one reply, in a thread pi has
        const r = messages.find((m) => m.type === "reply" && m.id === msg.reply && m.comment === msg.comment);
        if (!r || r.from === "agent" || (r.from === "owner" && r.forPi !== false)) refuse("forward needs a reply pi does not have yet");
        if (!piHas(msg.comment)) refuse("forward the comment first: pi does not have this thread");
        // forwarded again only after a guest's edit cleared the forward (review 3 H1)
        if (allThreads(messages).find((t) => t.id === msg.comment)?.replies.find((x) => x.id === msg.reply)?.forwarded) refuse("already forwarded");
        saw();
        return { type: "forward", comment: msg.comment, reply: msg.reply };
      }
      const c = all.get(msg.comment);
      if (!c || (c.from === "owner" && c.forPi !== false)) refuse("forward needs a comment pi does not have yet");
      if (allThreads(messages).find((t) => t.id === msg.comment)?.forwarded) refuse("already forwarded");
      saw();
      return { type: "forward", comment: msg.comment };
    }
    case "reply":
    case "resolve": {
      // people (owner, invited guests) see every thread; pi acts only on threads it can see (the gate)
      const t = by === "agent" ? (piHas(msg.comment) || null) : all.get(msg.comment);
      if (!t) refuse(by === "agent" ? `no comment ${msg.comment} visible to pi` : `no comment ${msg.comment}`);
      if (msg.type === "resolve") {
        if (messages.some((m) => m.type === "resolve" && m.comment === msg.comment)) return null; // already resolved: nothing to do (lead, 2026-12-07)
        return { type: "resolve", comment: msg.comment };
      }
      if (!ref(msg.id) || messages.some((m) => m.type === "reply" && m.id === msg.id)) refuse("reply id must be new, 1-64 chars [A-Za-z0-9_-]");
      if (!text(msg.text)) refuse(`text must be 1-${MAX_TEXT} chars`);
      if (msg.forPi !== undefined && (by !== "owner" || typeof msg.forPi !== "boolean")) refuse("forPi is the owner's boolean");
      return { type: "reply", comment: msg.comment, id: msg.id, text: msg.text, ...(msg.forPi === false ? { forPi: false } : {}) };
    }
    // the thread menu (2026-12-08, Claude parity; the lead's permission rule): Edit (text of one's own comment or reply) and Move pin
    // (the thread's anchor, by its author or the owner) share one message; Delete thread (its author or the owner). pi may do none
    case "edit": {
      if (by === "agent") refuse("pi cannot edit or move comments");
      const c = all.get(msg.comment);
      if (!c) refuse(`no comment ${msg.comment}`);
      if ((msg.text === undefined) === (msg.anchor === undefined)) refuse("an edit carries either text or anchor");
      if (msg.anchor !== undefined) {
        if (msg.reply !== undefined) refuse("a reply has no pin");
        if (from !== c.from && by !== "owner") refuse("only the thread's author or the owner moves its pin");
        return { type: "edit", comment: msg.comment, anchor: checkAnchor(msg.anchor) };
      }
      if (!text(msg.text)) refuse(`text must be 1-${MAX_TEXT} chars`);
      const target = msg.reply === undefined ? c : messages.find((m) => m.type === "reply" && m.id === msg.reply && m.comment === msg.comment);
      if (!target) refuse(`no reply ${msg.reply}`);
      if (target.from !== from) refuse("only its author edits a comment or reply");
      return { type: "edit", comment: msg.comment, ...(msg.reply !== undefined ? { reply: msg.reply } : {}), text: msg.text };
    }
    case "delete": {
      if (by === "agent") refuse("pi cannot delete threads");
      const c = all.get(msg.comment);
      if (!c) refuse(`no comment ${msg.comment}`);
      if (from !== c.from && by !== "owner") refuse("only the thread's author or the owner deletes it");
      return { type: "delete", comment: msg.comment };
    }
    default:
      return refuse(`unknown message type ${JSON.stringify(msg.type)}`);
  }
}

// The seq of the last change to an item's content (its comment or reply message, or an edit of its text or pin): what a forward
// approves. The shell sends the value it saw as `seen`; the room refuses a forward whose item changed since (review 4 H1, DECISIONS X9).
export function lastChange(messages, comment, reply) {
  let seq = null;
  for (const m of messages) if (reply === undefined
    ? (m.type === "comment" && m.id === comment) || (m.type === "edit" && m.comment === comment && m.reply === undefined)
    : (m.type === "reply" && m.comment === comment && m.id === reply) || (m.type === "edit" && m.comment === comment && m.reply === reply)) seq = m.seq;
  return seq;
}

// Every thread in the room, for the shell (owner and guests see all comments of the artifact).
export function threads(messages) { return allThreads(messages).filter((t) => !t.deleted); }
// every thread, deleted ones included (with deleted and deletedSeq), and what changed in it: edits of its text, of its replies' text
// and of its anchor (changes: [{kind: "text" | "reply" | "anchor", seq, reply?}]), so the gate can tell pi (2026-12-08).
// A guest's edit or move of a forwarded comment or reply clears its forward (review 3 H1, DECISIONS X4): the owner approved what he
// forwarded, not what the guest writes later, so pi loses the item until the owner forwards it again (the Forward button shows again).
function allThreads(messages) {
  const byId = new Map(), out = [];
  const unforward = (x, m) => { if (m.from !== "owner") x.forwarded = false; }; // forwardSeq stays: pi had it (a deletion still tells pi, review 4 M3)
  for (const m of messages) {
    if (m.type === "comment") {
      const t = { id: m.id, text: m.text, from: m.from, version: m.version ?? null, anchor: m.anchor ?? null, ts: m.ts, seq: m.seq, forPi: m.forPi !== false, forwarded: false, resolved: false, replies: [], changes: [] };
      byId.set(m.id, t); out.push(t);
    } else if (m.type === "forward" && byId.has(m.comment)) {
      // a forward hands pi the comment, or (with `reply`) one reply; forwardSeq = when pi got it
      const t = byId.get(m.comment), x = m.reply === undefined ? t : t.replies.find((r) => r.id === m.reply);
      if (x) { x.forwarded = true; x.forwardSeq = m.seq; }
    }
    else if (m.type === "reply" && byId.has(m.comment)) byId.get(m.comment).replies.push({ id: m.id ?? null, from: m.from, text: m.text, ts: m.ts, seq: m.seq, forPi: m.forPi !== false, forwarded: false });
    else if (m.type === "resolve" && byId.has(m.comment)) Object.assign(byId.get(m.comment), { resolved: true, resolvedSeq: m.seq });
    else if (m.type === "edit" && byId.has(m.comment)) {
      const t = byId.get(m.comment);
      if (m.anchor !== undefined) { t.anchor = m.anchor; t.moved = true; t.changes.push({ kind: "anchor", seq: m.seq }); unforward(t, m); }
      else if (m.reply === undefined) { t.text = m.text; t.edited = true; t.changes.push({ kind: "text", seq: m.seq }); unforward(t, m); }
      else { const r = t.replies.find((x) => x.id === m.reply); if (r) { r.text = m.text; r.edited = true; t.changes.push({ kind: "reply", reply: m.reply, seq: m.seq }); unforward(r, m); } }
    }
    else if (m.type === "delete" && byId.has(m.comment)) Object.assign(byId.get(m.comment), { deleted: true, deletedSeq: m.seq });
  }
  return out;
}

// What a new people's connection gets in its history (review 3 M6, DECISIONS X6): the stored log without deleted threads, their
// delete events included: "Delete for everyone" leaves nothing for a new connection; live clients got the delete event when it
// happened. The room keeps the whole log (ids stay used, M5; pi's gate keeps a tombstone for a thread pi had).
export function peopleView(messages) {
  const gone = new Set(messages.filter((m) => m.type === "delete").map((m) => m.comment));
  return messages.filter((m) => !gone.has(m.type === "comment" ? m.id : m.comment));
}

// What pi may see: the owner's threads (except those sent with forPi: false) and forwarded ones, with the resolved state and the
// replies pi may see: its own, the owner's (except those sent with forPi: false) and forwarded ones; a guest's words reach pi only
// through the owner's forward. Seqs say when something became visible to pi, so the bridge's "last delivered seq" also covers
// a comment or reply forwarded long after it was written:
//   openedSeq  the thread (the comment for the owner's, the forward for a guest's or a held one)
//   reply.seq  each reply (its own seq or its forward's; never before the thread)
//   seq        the latest thing pi was asked: openedSeq or a newer reply that is not pi's own (pi's replies are no work for pi)
//   resolvedSeq  when the thread was resolved (resolved threads only), so the bridge can tell a request made after it (review finding 3)
//   changes    edits pi should hear about, one per target (the latest): the thread's text or anchor, and the text of replies it sees,
//              each at the seq it became visible to pi
//   deleted    a deleted thread pi had is only a tombstone {id, deleted, openedSeq, seq}: no text, nothing to act on (MCP get_comments
//              leaves it out); the bridge tells pi to stop
export function agentItems(messages) {
  return allThreads(messages)
    // a deleted thread pi ever had (also one whose forward a guest's edit cleared) keeps its tombstone, so pi hears "stop" (review 4 M3)
    .filter((t) => (t.from === "owner" && t.forPi) || t.forwarded || (t.deleted && t.forwardSeq !== undefined))
    // pi gets the anchor's essentials: where (path), what (tag) and the readable location (label); for a text range the
    // selected text (quote, when kept), for a region its box within the element and how many children it covers (chunk 3,
    //); the rest only places markers
    .map(({ forwardSeq, forPi, anchor, replies, changes, ...t }) => {
      const openedSeq = forwardSeq ?? t.seq;
      if (t.deleted) return { id: t.id, deleted: true, openedSeq, seq: Math.max(openedSeq, t.deletedSeq) };
      const rs = replies.filter((r) => r.from === "agent" || (r.from === "owner" && r.forPi) || r.forwarded)
        .map(({ forwardSeq: fs, forPi: _, ...r }) => ({ ...r, seq: Math.max(openedSeq, fs ?? r.seq) }));
      const seen = new Set(rs.map((r) => r.id));
      // one change per target (the text, the anchor, each reply), the latest: the item already carries the current values, so earlier
      // edits of the same target add nothing (review 3 L2)
      const latest = new Map();
      for (const c of changes) if (c.kind !== "reply" || seen.has(c.reply)) latest.set(c.kind === "reply" ? `reply:${c.reply}` : c.kind, { ...c, seq: Math.max(openedSeq, c.seq) });
      const cs = [...latest.values()].sort((a, b) => a.seq - b.seq);
      return { ...t, anchor: anchor && { path: anchor.path, ...(anchor.sig ? { tag: anchor.sig.tag } : {}), ...(anchor.label !== undefined ? { label: anchor.label } : {}),
          ...(anchor.span?.quote ? { quote: anchor.span.quote } : {}),
          ...(anchor.region ? { region: { x0: anchor.region.x0, y0: anchor.region.y0, x1: anchor.region.x1, y1: anchor.region.y1, covers: anchor.region.kids?.length ?? 0 } } : {}) },
        openedSeq, seq: Math.max(openedSeq, ...rs.filter((r) => r.from !== "agent").map((r) => r.seq), ...cs.map((c) => c.seq)), replies: rs, changes: cs };
    })
    .sort((a, b) => a.seq - b.seq);
}
