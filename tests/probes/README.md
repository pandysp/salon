# Probes (not part of npm test)

Standalone experiments behind the residual-risk findings in [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md)
("Residual risks"). Run from the repo root against a running stack on `127.0.0.1:8341`
(`scripts/up.sh local` or `scripts/dev.sh`); each command starts its own test proxy on `:8340`
and local UDP TURN listener on `:8343`.

| Command | What it tests |
|---|---|
| `node tests/probes/webrtc-exfil.mjs` | Loads `tests/probes/rtc/`: a CSP-locked, sandboxed artifact sends data out as a TURN `USERNAME` to the UDP stub on `:8343`; CSP `webrtc 'block'` had no effect in Chrome 157. |
| `node tests/probes/webrtc-exfil.mjs tests/probes/rtc-hardened` | Candidate mitigation (CSP plus a bootstrap script injected before artifact code to remove WebRTC globals and scrub child frames) against 10 bypasses: 2 still exfiltrate data. |
