// Shell-side room WebSocket: reconnects every 500 ms and queues sends while disconnected; the server
// sends full history on every connect. Each connection gets an incrementing generation number (`gen`);
// a history frame from a later generation is authoritative for writes sent on an earlier one.
export function connectRoom(path, { onMessage, onStatus, onClose }) {
  let ws, closed = false, gen = 0;
  const queue = [];
  const open = () => {
    onStatus("connecting");
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`);
    ws.onopen = () => { gen++; onStatus("connected"); while (queue.length) { const q = queue.shift(); ws.send(q.s); q.onSent?.(gen); } };
    ws.onmessage = (e) => onMessage(JSON.parse(e.data), gen);
    ws.onclose = (e) => { onStatus("closed"); onClose?.(e, gen); if (!closed) setTimeout(open, 500); };
  };
  open();
  return {
    send(msg, onSent) { const s = JSON.stringify(msg); if (ws.readyState === WebSocket.OPEN) { ws.send(s); onSent?.(gen); } else queue.push({ s, onSent }); },
    close() { closed = true; ws.close(); },
  };
}
