// WebRTC exfiltration probe: runs a UDP TURN stub on :8343 and loads tests/probes/rtc (or argv[2]).
import dgram from "node:dgram";
import { chromium } from "@playwright/test";
import { tls } from "../support/tls.mjs";
import { APP } from "../support/env.mjs";
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // the test proxy's self-signed cert
import { bundleArtifact } from "../../lib/bundle-artifact.mjs";
import { startTailnetProxy } from "../support/tailnet-proxy.mjs";
const secret = "dbg" + Math.random();
const proxy = await startTailnetProxy({ port: 8340, upstreamPort: 8341, ownerLogin: "owner@test.example", secret });
const got = [], usernames = []; const u = dgram.createSocket("udp4");
// minimal TURN: answer every Allocate (0x0003) without USERNAME with 401 + REALM + NONCE, so the client retries with USERNAME
const attr = (type, val) => { const pad = (4 - (val.length % 4)) % 4; const h = Buffer.alloc(4); h.writeUInt16BE(type, 0); h.writeUInt16BE(val.length, 2); return Buffer.concat([h, val, Buffer.alloc(pad)]); };
u.on("message", (m, rinfo) => {
  got.push(m);
  const type = m.readUInt16BE(0); let off = 20; const attrs = {};
  while (off + 4 <= m.length) { const t = m.readUInt16BE(off), l = m.readUInt16BE(off + 2); attrs[t] = m.subarray(off + 4, off + 4 + l); off += 4 + l + ((4 - (l % 4)) % 4); }
  if (attrs[0x0006]) usernames.push(attrs[0x0006].toString());
  if (type === 0x0003 && !attrs[0x0006]) {
    const body = Buffer.concat([attr(0x0009, Buffer.concat([Buffer.from([0, 0, 4, 1]), Buffer.from("Unauthorized")])), attr(0x0014, Buffer.from("x")), attr(0x0015, Buffer.from("nonce123"))]);
    const hdr = Buffer.alloc(20); hdr.writeUInt16BE(0x0113, 0); hdr.writeUInt16BE(body.length, 2); m.copy(hdr, 4, 4, 20);
    u.send(Buffer.concat([hdr, body]), rinfo.port, rinfo.address);
  }
}); await new Promise((r) => u.bind(8343, "127.0.0.1", r));
const name = "rtc" + (process.argv[2] ? "x-" : "-") + Date.now().toString(36);
const signin = await fetch(`${APP}/api/signin/owner`, { method: "POST", headers: { "x-test-tailnet": secret, origin: APP } });
const cookie = /__Host-session=[^;]+/.exec(signin.headers.get("set-cookie"))[0];
await fetch(`${APP}/api/artifacts/${name}/versions`, { method: "POST", headers: { "content-type": "application/json", "x-test-tailnet": secret, origin: APP, cookie }, body: JSON.stringify(await bundleArtifact(process.argv[2] ?? "tests/probes/rtc")) });
const b = await chromium.launch({ channel: "chrome", args: [`--ignore-certificate-errors-spki-list=${tls().spki}`] });
const ctx = await b.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: { "x-test-tailnet": secret } }), p = await ctx.newPage();
await p.goto(`${APP}/signin`); await p.getByTestId("signin-owner").click(); await p.waitForURL(`${APP}/`);
await p.goto(`${APP}/v/${name}`);
await p.waitForTimeout(5000);
console.log("frame:", await p.frameLocator('[data-testid="artifact-frame"]').getByTestId("out").textContent());
console.log("udp packets:", got.length, "TURN USERNAME values received:", JSON.stringify([...new Set(usernames)]));
u.close(); proxy.close(); await b.close();
