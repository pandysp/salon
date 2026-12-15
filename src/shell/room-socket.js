// Shell-side room socket, modelled on the bake-off
// room-client.js: reconnects every 500 ms, queues sends while closed; the server re-sends history on every (re)connect.
// every connection has a generation number; onMessage gets the generation of the
// connection a frame came on, and send(msg, onSent) reports the generation a message actually left on (now, or when the queue is
// flushed after a reconnect). A history frame from a later generation is authoritative for every write sent on an earlier one.
export function connectRoom(path, { onMessage, onStatus, onClose }) {
  let ws, closed = false, gen = 0;
  const queue = [];
  const open = () => {
    onStatus("connecting");
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`);
    ws.onopen = () => { gen++; onStatus("connected"); while (queue.length) { const q = queue.shift(); ws.send(q.s); q.onSent?.(gen); } };
    ws.onmessage = (e) => onMessage(JSON.parse(e.data), gen);
    ws.onclose = (e) => { onStatus("closed"); onClose?.(e, gen); if (!closed) setTimeout(open, 500); }; // onClose: code and reason
  };
  open();
  return {
    send(msg, onSent) { const s = JSON.stringify(msg); if (ws.readyState === WebSocket.OPEN) { ws.send(s); onSent?.(gen); } else queue.push({ s, onSent }); },
    close() { closed = true; ws.close(); },
  };
}
