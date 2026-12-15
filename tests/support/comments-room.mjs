// Shared comments-room WebSocket helpers. Each opens a raw socket from a page using its session cookie.
import { lastChange } from "../../src/worker/comments.js";

// Sends one frame and resolves to { stored } (the broadcast) or { closed, reason }.
export const rawSend = (page, name, msg) => page.evaluate(async ([n, m]) => {
  const ws = new WebSocket(`wss://${location.host}/api/rooms/${n}/comments`);
  await new Promise((r) => (ws.onmessage = r)); // wait for initial history
  return await new Promise((r) => {
    ws.onclose = (e) => r({ closed: e.code, reason: e.reason });
    ws.onmessage = (e) => { ws.close(); r({ stored: JSON.parse(e.data) }); };
    ws.send(JSON.stringify(m));
  });
}, [name, msg]);

export const roomHistory = (page, name) => page.evaluate(async (n) => {
  const ws = new WebSocket(`wss://${location.host}/api/rooms/${n}/comments`);
  const m = await new Promise((r) => (ws.onmessage = (e) => r(JSON.parse(e.data))));
  ws.close();
  return m.messages;
}, name);

// Builds a forward payload with `seen` set to the item's current lastChange() (X9).
export const forwardOf = async (page, name, comment, reply) =>
  ({ type: "forward", comment, ...(reply !== undefined ? { reply } : {}), seen: lastChange(await roomHistory(page, name), comment, reply) });
