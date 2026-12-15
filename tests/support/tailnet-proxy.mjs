// Test-only stand-in for Tailscale Serve/Funnel in front of workerd (never used in production).
// Mirrors Tailscale v1.104.7 ipn/ipnlocal/serve.go:
// - terminates TLS, strips the identity headers listed below and forwards plain HTTP
// - sets X-Forwarded-Host, X-Forwarded-Proto and X-Forwarded-For from the incoming connection
// - sets Tailscale-User-Login for requests carrying the per-run secret header (or arriving on tailnetPort),
//   and Tailscale-Funnel-Request: ?1 for all other traffic
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tls } from "./tls.mjs";

const IDENTITY = ["tailscale-user-login", "tailscale-user-name", "tailscale-user-profile-pic", "tailscale-funnel-request", "tailscale-headers-info"];
export const MARKER = "x-test-tailnet";

// The second listener lets pi and the bridge use the app host without sending the test marker.
// Rewrite its Host port to the main listener before setting forwarded headers.
export function startTailnetProxy({ port, upstreamPort, ownerLogin, secret, tailnetPort, log = () => {} }) {
  const rewrite = (req) => {
    const h = { ...req.headers };
    for (const k of IDENTITY) delete h[k];
    const viaTailnetPort = tailnetPort && req.socket.localPort === tailnetPort;
    const tailnet = viaTailnetPort || h[MARKER] === secret;
    delete h[MARKER];
    if (viaTailnetPort) h.host = String(h.host).replace(/:\d+$/, `:${port}`);
    h["x-forwarded-host"] = h.host;
    h["x-forwarded-proto"] = "https";
    h["x-forwarded-for"] = req.socket.remoteAddress;
    if (tailnet) { h["tailscale-user-login"] = ownerLogin; h["tailscale-user-name"] = "Owner (test)"; }
    else h["tailscale-funnel-request"] = "?1";
    log(`${tailnet ? "tailnet" : "funnel "} ${req.method} ${req.headers.host}${req.url}`);
    return h;
  };
  const { key, cert } = tls();
  const server = https.createServer({ key, cert }, (req, res) => {
    const up = http.request({ host: "127.0.0.1", port: upstreamPort, method: req.method, path: req.url, headers: rewrite(req) }, (r) => {
      res.writeHead(r.statusCode, r.rawHeaders);
      r.pipe(res);
    });
    // the upstream may answer early (413) and then cut the upload: the answer is already on its way, so only close (B1)
    up.on("error", (e) => { if (res.headersSent) return res.destroy(); res.writeHead(502); res.end("proxy: upstream error " + e.message); });
    req.pipe(up);
  });
  server.on("upgrade", (req, sock, head) => {
    const h = rewrite(req);
    const up = net.connect(upstreamPort, "127.0.0.1", () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [k, v] of Object.entries(h)) for (const x of [].concat(v)) lines.push(`${k}: ${x}`);
      up.write(lines.join("\r\n") + "\r\n\r\n");
      if (head?.length) up.write(head);
      up.pipe(sock); sock.pipe(up);
    });
    const end = () => { up.destroy(); sock.destroy(); };
    up.on("error", end); sock.on("error", end);
  });
  // the tailnet port hands its sockets to the same server, so both ports share handlers and close()/closeAllConnections()
  const tailnetDoor = tailnetPort && net.createServer((sock) => server.emit("connection", sock));
  if (tailnetDoor) server.on("close", () => tailnetDoor.close());
  const listen = (srv, p) => new Promise((resolve) => srv.listen(p, "127.0.0.1", resolve));
  return Promise.all([listen(server, port), tailnetDoor && listen(tailnetDoor, tailnetPort)]).then(() => server);
}
