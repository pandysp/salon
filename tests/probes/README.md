
# Probes (not part of npm test)
One-off experiments behind findings in `docs/ARCHITECTURE.md`. Run from the repo root against a running
stack on 127.0.0.1:8341 (`scripts/up.sh local` or `scripts/dev.sh`); each starts its own test proxy on :8340.

| Probe | Shows | Evidence |
|---|---|---|
| `webrtc-exfil.mjs` (+ `rtc/`) | a CSP-locked, sandboxed artifact sends data out as a TURN USERNAME (UDP stub on :8343); CSP `webrtc 'block'` has no effect in Chrome 157 | |
| `webrtc-exfil.mjs tests/probes/rtc-hardened` | the lead's candidate mitigation (CSP + a first script that removes WebRTC and scrubs child frames) against 10 bypass attempts: 2 deliver data | |
