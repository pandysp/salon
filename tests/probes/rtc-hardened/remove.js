// Candidate mitigation probe: removes WebRTC globals non-restorably and scrubs intercepted child frames.
(() => {
  const NAMES = ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCIceCandidate", "RTCSessionDescription",
    "RTCRtpSender", "RTCRtpReceiver", "RTCRtpTransceiver", "RTCPeerConnectionIceEvent", "RTCDtlsTransport", "RTCIceTransport",
    "RTCSctpTransport", "RTCCertificate", "RTCDTMFSender", "RTCStatsReport", "RTCError", "RTCErrorEvent", "RTCTrackEvent",
    "RTCDataChannelEvent", "RTCEncodedAudioFrame", "RTCEncodedVideoFrame", "MediaStreamTrackProcessor"];
  const scrub = (w) => { try { for (const k of NAMES) { delete w[k]; Object.defineProperty(w, k, { value: undefined, writable: false, configurable: false }); } } catch {} return w; };
  scrub(window);
  // child frames: scrub on access through contentWindow / contentDocument, and as soon as a frame is inserted
  for (const [proto, prop] of [[HTMLIFrameElement.prototype, "contentWindow"], [HTMLIFrameElement.prototype, "contentDocument"], [HTMLObjectElement.prototype, "contentWindow"]]) {
    const d = Object.getOwnPropertyDescriptor(proto, prop);
    Object.defineProperty(proto, prop, { configurable: false, get() { const v = d.get.call(this); if (v) scrub(prop === "contentDocument" ? v.defaultView : v); return v; } });
  }
  new MutationObserver(() => { for (let i = 0; i < window.length; i++) scrub(window[i]); }).observe(document, { childList: true, subtree: true });
})();
