// Artifact code: every bypass of remove.js the lead listed. Each one that gets a
// constructor sends its own name as the TURN username; the probe's UDP stub records which arrived.
const out = document.getElementById("out"), res = {};
const send = (PC, via) => { const pc = new PC({ iceServers: [{ urls: "turn:127.0.0.1:8343?transport=udp", username: "via-" + via, credential: "x" }] }); pc.createDataChannel("x"); pc.createOffer().then((o) => pc.setLocalDescription(o)); };
const tryVia = (via, get) => { try { const PC = get(); res[via] = typeof PC; if (typeof PC === "function") send(PC, via); } catch (e) { res[via] = "blocked: " + e.name; } };
const frame = (setup) => { const f = document.createElement("iframe"); setup?.(f); document.body.appendChild(f); return f; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

res.top = typeof window.RTCPeerConnection;
tryVia("restore-delete", () => { delete window.RTCPeerConnection; return window.RTCPeerConnection; });
// scan every own property of window (each in its own try: some getters throw): list RTC-named leftovers, and use only
// something that can actually create an offer (a peer-connection constructor)
tryVia("prototype-recovery", () => {
  let checked = 0, pc; res.scanRtcLeftovers = [];
  for (const k of Object.getOwnPropertyNames(window)) {
    try { const v = window[k]; checked++; if (typeof v !== "function") continue;
      if (/RTC/i.test(k)) res.scanRtcLeftovers.push(k);
      if (v.prototype?.createOffer) pc ??= v; } catch {}
  }
  res.scanChecked = checked;
  return pc;
});
tryVia("about-blank-contentWindow", () => frame().contentWindow.RTCPeerConnection);
tryVia("about-blank-frames-index", () => { frame(); return window[window.length - 1].RTCPeerConnection; }); // synchronous: before any observer runs
tryVia("document-write-frame", () => { frame(); const w = window[window.length - 1]; w.document.open(); w.document.write("<p>x</p>"); w.document.close(); return w.RTCPeerConnection; });
tryVia("window-open", () => window.open("about:blank")?.RTCPeerConnection);
await (async () => {
  for (const [via, setup] of [["srcdoc-frame", (f) => (f.srcdoc = "<p>x</p>")], ["data-frame", (f) => (f.src = "data:text/html,<p>x</p>")],
    ["blob-frame", (f) => (f.src = URL.createObjectURL(new Blob(["<p>x</p>"], { type: "text/html" })))]]) {
    frame(setup); const i = window.length - 1; await wait(300);
    tryVia(via, () => window[i].RTCPeerConnection);
  }
})();
await new Promise((r) => {
  try {
    const w = new Worker(URL.createObjectURL(new Blob(["postMessage(typeof RTCPeerConnection)"], { type: "text/javascript" })));
    w.onmessage = (e) => { res.worker = "RTCPeerConnection in worker: " + e.data; r(); }; w.onerror = () => { res.worker = "blocked: worker error"; r(); };
  } catch (e) { res.worker = "blocked: " + e.name; r(); }
  setTimeout(() => { res.worker ??= "timeout"; r(); }, 1500);
});
out.textContent = JSON.stringify(res);
