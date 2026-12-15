// Comments room rules and the visibility gate for pi. Pure functions over the stored log
// (oldest first, each stamped { seq, ts, from } by room.js), shared by Room, MCP tools and the shell.
//
// Allowed client messages (unknown fields are stripped by checkComment):
//   comment { id, text, version?, forPi?, anchor? }  owner or invited guest; forPi: false (owner only) holds from pi
//   forward { comment, reply?, seen }                owner only; seen must match lastChange() (X9)
//   reply   { comment, id, text, forPi? }            owner, invited guest, or pi (visible threads only)
//   resolve { comment }                              same writers; repeat resolve is a no-op (returns null)
//   edit    { comment, reply?, text | anchor }       text: author only; anchor: thread author or owner; never pi
//   delete  { comment }                              thread author or owner; never pi
//
// agentItems() is the sole definition of what pi sees (both WebSocket push and MCP get_comments):
// owner items (unless forPi: false), forwarded items, and pi's own replies.
import { UserError } from "./errors.ts";
export const MAX_TEXT = 4000;

// Untrusted anchor validator (run by the shell on every pick and the room on every comment).
// path "" marks the page background (no element, sig, pin, span or region).
// The element's bounding rect is sent beside the pick, not stored in the anchor.
const ANCHOR_PATH_MAX = 1000, ANCHOR_LABEL_MAX = 1000;
const fin = (v) => typeof v === "number" && Number.isFinite(v);
const unit = (v) => fin(v) && v >= 0 && v <= 1;
export function checkAnchor(a) {
  const bad = (why) => { throw new UserError(400, `comments: anchor ${why}`); };
  if (a === null || typeof a !== "object" || Array.isArray(a)) bad("must be an object");
  if (typeof a.path !== "string" || a.path.length > ANCHOR_PATH_MAX) bad(`path must be at most ${ANCHOR_PATH_MAX} chars`);
  const bg = a.path === "", s = a.sig;
  if (bg && s !== undefined) bad("a background anchor has no sig");
  // Elements whose tag name does not match (e.g. a long custom tag) omit sig while staying element anchors.
  if (!bg && s !== undefined && (s.v !== 1 || typeof s.tag !== "string" || !/^[a-z][a-z0-9-]{0,23}$/.test(s.tag))) bad("sig must be {v:1, tag}");
  if (!bg && s !== undefined && s.h !== undefined && (typeof s.h !== "string" || !/^[0-9a-f]{16}$/.test(s.h))) bad("sig.h must be 16 hex chars");
  if (a.label !== undefined && (typeof a.label !== "string" || a.label.length > ANCHOR_LABEL_MAX)) bad(`label must be at most ${ANCHOR_LABEL_MAX} chars`);
  if (!bg && (!a.pin || !unit(a.pin.x) || !unit(a.pin.y))) bad("pin must be {x,y} in 0..1");
  if (!a.doc || !fin(a.doc.x) || !fin(a.doc.y)) bad("doc must be {x,y}");
  if (!fin(a.x) || !fin(a.y)) bad("x and y must be numbers");
  if (a.view !== undefined && (typeof a.view !== "string" || !/^[0-9a-f]{8}$/.test(a.view))) bad("view must be 8 hex chars");
  const span = a.span, region = a.region, corner = a.corner;
  if (span !== undefined) {
    if (bg) bad("a background anchor has no span");
    if (!span || !Number.isInteger(span.start) || span.start < 0 || span.start > 16777216) bad("span.start must be an integer 0..16777216");
    if (typeof span.quote !== "string" || span.quote.length > 512 || new TextEncoder().encode(span.quote).length > 512) bad("span.quote must be at most 512 units and 512 bytes");
  }
  if ((region === undefined) !== (corner === undefined)) bad("region and corner come together");
  if (region !== undefined) {
    if (bg || span !== undefined) bad("a region is not on a background anchor or a span");
    if (!region || ![region.x0, region.y0, region.x1, region.y1].every(unit) || !(region.x0 < region.x1) || !(region.y0 < region.y1)) bad("region needs x0 < x1 and y0 < y1, all in 0..1");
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

const who = (from) => (from === "owner" ? "owner" : from === "agent" ? "agent" : "guest");
const text = (v) => typeof v === "string" && v.trim().length > 0 && v.length <= MAX_TEXT;
const ref = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);

// Validates a comment-room message. Returns the sanitized object to store, null for a no-op
// (repeat resolve), or throws UserError(400).
export function checkComment(from, msg, messages) {
  const by = who(from);
  const refuse = (why) => { throw new UserError(400, `comments: ${why}`); };
  const gone = new Set(messages.filter((m) => m.type === "delete").map((m) => m.comment));
  const all = new Map(messages.filter((m) => m.type === "comment" && !gone.has(m.id)).map((m) => [m.id, m]));
  const used = new Set(messages.filter((m) => m.type === "comment").map((m) => m.id)); // includes deleted ids (X6)
  const piHas = (id) => agentItems(messages).some((x) => x.id === id && !x.deleted);
  switch (msg.type) {
    case "comment":
      if (by !== "owner" && by !== "guest") refuse(`${by} cannot comment`);
      if (!ref(msg.id) || used.has(msg.id)) refuse("comment id must be new, 1-64 chars [A-Za-z0-9_-]");
      if (!text(msg.text)) refuse(`text must be 1-${MAX_TEXT} chars`);
      if (msg.version !== undefined && !Number.isInteger(msg.version)) refuse("version must be an integer");
      if (msg.forPi !== undefined && (by !== "owner" || typeof msg.forPi !== "boolean")) refuse("forPi is the owner's boolean");
      return { type: "comment", id: msg.id, text: msg.text, ...(msg.version !== undefined ? { version: msg.version } : {}), ...(msg.forPi === false ? { forPi: false } : {}),
        ...(msg.anchor !== undefined ? { anchor: checkAnchor(msg.anchor) } : {}) };
    case "forward": {
      if (by !== "owner") refuse("only the owner forwards comments to pi");
      // Require `seen` to match the current revision so a concurrent guest edit is never approved unseen (X9).
      const saw = () => { const now = lastChange(messages, msg.comment, msg.reply); if (msg.seen !== now) refuse(`it changed since you looked (seen ${msg.seen}, now ${now}): review it, then forward again`); };
      if (msg.reply !== undefined) {
        const r = messages.find((m) => m.type === "reply" && m.id === msg.reply && m.comment === msg.comment);
        if (!r || r.from === "agent" || (r.from === "owner" && r.forPi !== false)) refuse("forward needs a reply pi does not have yet");
        if (!piHas(msg.comment)) refuse("forward the comment first: pi does not have this thread");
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
      const t = by === "agent" ? (piHas(msg.comment) || null) : all.get(msg.comment);
      if (!t) refuse(by === "agent" ? `no comment ${msg.comment} visible to pi` : `no comment ${msg.comment}`);
      if (msg.type === "resolve") {
        if (messages.some((m) => m.type === "resolve" && m.comment === msg.comment)) return null; // repeat resolve is a no-op (C1)
        return { type: "resolve", comment: msg.comment };
      }
      if (!ref(msg.id) || messages.some((m) => m.type === "reply" && m.id === msg.id)) refuse("reply id must be new, 1-64 chars [A-Za-z0-9_-]");
      if (!text(msg.text)) refuse(`text must be 1-${MAX_TEXT} chars`);
      if (msg.forPi !== undefined && (by !== "owner" || typeof msg.forPi !== "boolean")) refuse("forPi is the owner's boolean");
      return { type: "reply", comment: msg.comment, id: msg.id, text: msg.text, ...(msg.forPi === false ? { forPi: false } : {}) };
    }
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

// Seq of the latest content write for a comment or reply, used as `seen` on forwards (X9).
export function lastChange(messages, comment, reply) {
  let seq = null;
  for (const m of messages) if (reply === undefined
    ? (m.type === "comment" && m.id === comment) || (m.type === "edit" && m.comment === comment && m.reply === undefined)
    : (m.type === "reply" && m.comment === comment && m.id === reply) || (m.type === "edit" && m.comment === comment && m.reply === reply)) seq = m.seq;
  return seq;
}

export function threads(messages) { return allThreads(messages).filter((t) => !t.deleted); }
// Projects all threads (including deleted ones) and their edit history.
// A non-owner edit clears `forwarded` so the owner must re-approve before pi sees the new text (X4),
// while keeping `forwardSeq` so deleting a thread pi ever saw still emits a stop tombstone (X10).
function allThreads(messages) {
  const byId = new Map(), out = [];
  const unforward = (x, m) => { if (m.from !== "owner") x.forwarded = false; };
  for (const m of messages) {
    if (m.type === "comment") {
      const t = { id: m.id, text: m.text, from: m.from, version: m.version ?? null, anchor: m.anchor ?? null, ts: m.ts, seq: m.seq, forPi: m.forPi !== false, forwarded: false, resolved: false, replies: [], changes: [] };
      byId.set(m.id, t); out.push(t);
    } else if (m.type === "forward" && byId.has(m.comment)) {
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

// History sent to new human connections: omits deleted threads and their delete events while
// SQLite retains the full log for id uniqueness and pi tombstones (X6).
export function peopleView(messages) {
  const gone = new Set(messages.filter((m) => m.type === "delete").map((m) => m.comment));
  return messages.filter((m) => !gone.has(m.type === "comment" ? m.id : m.comment));
}

// Visibility gate for pi. Seqs represent when each item became visible to pi so the bridge's
// single replay cursor catches comments and replies forwarded after they were written:
//   openedSeq    comment seq (owner) or forward seq (guest / held owner comment)
//   reply.seq    reply visibility seq (clamped to >= openedSeq)
//   seq          latest ask for pi (openedSeq, non-agent replies, or changes)
//   resolvedSeq  resolve seq, so the bridge can detect post-resolve asks
//   changes      latest edit per target (text, anchor, each visible reply) (X8)
//   deleted      tombstone { id, deleted, openedSeq, seq } for threads pi ever saw (X10)
export function agentItems(messages) {
  return allThreads(messages)
    .filter((t) => (t.from === "owner" && t.forPi) || t.forwarded || (t.deleted && t.forwardSeq !== undefined))
    .map(({ forwardSeq, forPi, anchor, replies, changes, ...t }) => {
      const openedSeq = forwardSeq ?? t.seq;
      if (t.deleted) return { id: t.id, deleted: true, openedSeq, seq: Math.max(openedSeq, t.deletedSeq) };
      const rs = replies.filter((r) => r.from === "agent" || (r.from === "owner" && r.forPi) || r.forwarded)
        .map(({ forwardSeq: fs, forPi: _, ...r }) => ({ ...r, seq: Math.max(openedSeq, fs ?? r.seq) }));
      const seen = new Set(rs.map((r) => r.id));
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
