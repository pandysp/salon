// Frozen comments implementation for H3 (X5). Its history lacks openedSeq and changes.
// Keep the legacy shape so a bridge upgrade must still reject it without moving the cursor.
export const MAX_TEXT = 4000;

const who = (from) => (from === "owner" ? "owner" : from === "agent" ? "agent" : "guest");
const text = (v) => typeof v === "string" && v.trim().length > 0 && v.length <= MAX_TEXT;
const ref = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);

export function checkComment(from, msg, messages) {
  const by = who(from);
  const refuse = (why) => { throw Object.assign(new Error(`comments: ${why}`), { status: 400 }); };
  const all = new Map(messages.filter((m) => m.type === "comment").map((m) => [m.id, m]));
  switch (msg.type) {
    case "comment":
      if (by !== "owner" && by !== "guest") refuse(`${by} cannot comment`);
      if (!ref(msg.id) || all.has(msg.id)) refuse("comment id must be new, 1-64 chars [A-Za-z0-9_-]");
      if (!text(msg.text)) refuse(`text must be 1-${MAX_TEXT} chars`);
      if (msg.version !== undefined && !Number.isInteger(msg.version)) refuse("version must be an integer");
      if (msg.forPi !== undefined && (by !== "owner" || typeof msg.forPi !== "boolean")) refuse("forPi is the owner's boolean");
      return { type: "comment", id: msg.id, text: msg.text, ...(msg.version !== undefined ? { version: msg.version } : {}), ...(msg.forPi === false ? { forPi: false } : {}) };
    case "forward": {
      if (by !== "owner") refuse("only the owner forwards comments to pi");
      const c = all.get(msg.comment);
      if (!c || (c.from === "owner" && c.forPi !== false)) refuse("forward needs a comment pi does not have yet");
      if (messages.some((m) => m.type === "forward" && m.comment === msg.comment)) refuse("already forwarded");
      return { type: "forward", comment: msg.comment };
    }
    case "reply":
    case "resolve": {
      if (by !== "agent") refuse(`only pi can ${msg.type} (via MCP)`);
      const t = agentItems(messages).find((x) => x.id === msg.comment);
      if (!t) refuse(`no comment ${msg.comment} visible to pi`);
      if (msg.type === "resolve") return { type: "resolve", comment: msg.comment };
      if (!text(msg.text)) refuse(`text must be 1-${MAX_TEXT} chars`);
      return { type: "reply", comment: msg.comment, text: msg.text };
    }
    default:
      return refuse(`unknown message type ${JSON.stringify(msg.type)}`);
  }
}

export function threads(messages) {
  const byId = new Map(), out = [];
  for (const m of messages) {
    if (m.type === "comment") {
      const t = { id: m.id, text: m.text, from: m.from, version: m.version ?? null, ts: m.ts, seq: m.seq, forPi: m.forPi !== false, forwarded: false, resolved: false, replies: [] };
      byId.set(m.id, t); out.push(t);
    } else if (m.type === "forward" && byId.has(m.comment)) { byId.get(m.comment).forwarded = true; byId.get(m.comment).forwardSeq = m.seq; }
    else if (m.type === "reply" && byId.has(m.comment)) byId.get(m.comment).replies.push({ from: m.from, text: m.text, ts: m.ts, seq: m.seq });
    else if (m.type === "resolve" && byId.has(m.comment)) byId.get(m.comment).resolved = true;
  }
  return out;
}

export function agentItems(messages) {
  return threads(messages)
    .filter((t) => (t.from === "owner" && t.forPi) || t.forwarded)
    .map(({ forwardSeq, forPi, ...t }) => ({ ...t, seq: forwardSeq ?? t.seq, replies: t.replies.filter((r) => r.from === "owner" || r.from === "agent") }))
    .sort((a, b) => a.seq - b.seq);
}
