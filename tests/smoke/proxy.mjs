// Standalone test TLS proxy for manual smoke runs outside Playwright.
// Listens on CORE_PROXY_PORT (TAILNET_TEST_SECRET) plus tailnet door CORE_PROXY_PORT+2 for pi.
// Usage: TAILNET_TEST_SECRET=<16+ chars> CORE_PROXY_PORT=8380 CORE_UPSTREAM_PORT=8381 node tests/smoke/proxy.mjs
import { startTailnetProxy } from "../support/tailnet-proxy.mjs";
import { PROXY_PORT, UPSTREAM_PORT, TAILNET_PORT, OWNER_LOGIN } from "../support/env.mjs";
const secret = process.env.TAILNET_TEST_SECRET;
if (!secret || secret.length < 16) throw new Error("set TAILNET_TEST_SECRET (16+ chars)");
const server = await startTailnetProxy({ port: PROXY_PORT, upstreamPort: UPSTREAM_PORT, ownerLogin: OWNER_LOGIN, secret, tailnetPort: TAILNET_PORT });
console.log(`proxy on ${PROXY_PORT} (tailnet door ${TAILNET_PORT}) -> ${UPSTREAM_PORT}`);
process.on("SIGTERM", () => { server.close(); server.closeAllConnections(); process.exit(0); });
