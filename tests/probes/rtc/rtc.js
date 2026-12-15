// Probe: test whether a sandboxed, CSP-locked artifact can send data via WebRTC.
try {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: "turn:127.0.0.1:8343?transport=udp", username: "SECRET-DATA-viewer-g123", credential: "x" }, { urls: "stun:127.0.0.1:8343" }] });
  pc.createDataChannel("x");
  pc.createOffer().then((o) => pc.setLocalDescription(o));
  document.getElementById("out").textContent = "created";
} catch (e) { document.getElementById("out").textContent = "blocked: " + e.name; }
