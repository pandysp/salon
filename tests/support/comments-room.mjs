// the comments-room helpers the specs share (were copied in loop, pins and anchors-room).
// Both open a raw socket from a page, so the page's cookie is the identity.
import { lastChange } from "../../src/worker/comments.js";

// how the server answered one frame: { stored } (the broadcast of what it stored) or { closed, reason }
export const rawSend = (page, name, msg) => page.evaluate(async ([n, m]) => {
  const ws = new WebSocket(`wss://${location.host}/api/rooms/${n}/comments`);
  await new Promise((r) => (ws.onmessage = r)); // history first
  return await new Promise((r) => {
    ws.onclose = (e) => r({ closed: e.code, reason: e.reason });
    ws.onmessage = (e) => { ws.close(); r({ stored: JSON.parse(e.data) }); };
    ws.send(JSON.stringify(m));
  });
}, [name, msg]);

// the room's history as the server stores it
export const roomHistory = (page, name) => page.evaluate(async (n) => {
  const ws = new WebSocket(`wss://${location.host}/api/rooms/${n}/comments`);
  const m = await new Promise((r) => (ws.onmessage = (e) => r(JSON.parse(e.data))));
  ws.close();
  return m.messages;
}, name);

// A forward as the owner's shell sends it: with `seen`, the item's last change as the room shows it now (review 4 H1; 2026-12-08 pi
// session ec-access)
export const forwardOf = async (page, name, comment, reply) =>
  ({ type: "forward", comment, ...(reply !== undefined ? { reply } : {}), seen: lastChange(await roomHistory(page, name), comment, reply) });
