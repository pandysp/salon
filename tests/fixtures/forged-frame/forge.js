// text-range/region messages added for chunk 3. See index.html.
addEventListener("message", (e) => {
  if (e.source !== parent || e.data?.sdk !== "init" || !e.ports[0]) return;
  const port = e.ports[0];
  let asked = [];
  const id = (label) => asked.find((a) => a.anchor.label === label)?.id;
  const seen = (what) => { const li = document.createElement("li"); li.textContent = what; document.getElementById("seen").append(li); };
  const rect = (top, left, width, height) => ({ top, left, width, height });
  port.onmessage = ({ data: m }) => {
    seen(m.kind);
    if (m.kind === "comment.locate") {
      asked = m.anchors;
      if (!asked.length) return;
      port.postMessage({ kind: "comment.located", at: [
        { id: id("good"), x: 100, y: 120 },               // the control: drawn
        { id: id("good"), x: 300, y: 300 },               // the same id again
        { id: "t-plain", x: 40, y: 40 },                  // a real open thread the shell did not ask about (no anchor)
        { id: "nope", x: 40, y: 60 },                     // no such thread
        { id: id("nan"), x: NaN, y: 80 },
        { id: id("inf"), x: Infinity, y: 80 },
        { id: id("string"), x: "200", y: "200" },
        { id: id("extra"), x: 220, y: 220, html: "<img>" },
        { id: id("hidden-extra"), hidden: true, x: 240, y: 240 },
        { id: id("hidden-string"), hidden: "true" },
        null,
        // text ranges (chunk 3): one valid span (the control: a highlight and a marker), then malformed spans
        { id: id("span-good"), x: 400, y: 150, span: { mode: "exact", rects: [rect(140, 380, 60, 16), rect(160, 380, 30, 16)] } },
        { id: id("span-mode"), x: 400, y: 200, span: { mode: "fuzzy", rects: [] } },
        { id: id("span-zero"), x: 400, y: 220, span: { mode: "exact", rects: [rect(210, 380, 0, 16)] } },
        { id: id("span-extra"), x: 400, y: 240, span: { mode: "exact", rects: [], html: "<b>" } },
        { id: id("span-rect-extra"), x: 400, y: 260, span: { mode: "exact", rects: [{ ...rect(250, 380, 10, 10), color: "red" }] } },
        { id: id("span-many"), x: 400, y: 280, span: { mode: "exact", rects: Array.from({ length: 65 }, (_, i) => rect(270, 380 + i, 1, 1)) } },
        // saved regions (2026-12-08): one valid box (the control: drawn while its thread is open), then malformed ones
        { id: id("region-good"), x: 600, y: 400, region: rect(300, 500, 120, 90) },
        { id: id("region-zero"), x: 600, y: 420, region: rect(300, 500, 0, 90) },
        { id: id("region-extra"), x: 600, y: 440, region: { ...rect(300, 500, 10, 10), corner: "nw" } },
        { id: id("region-and-span"), x: 600, y: 460, region: rect(300, 500, 10, 10), span: { mode: "exact", rects: [] } },
      ] });
      port.postMessage({ kind: "comment.located", at: "not an array" });
    } else if (m.kind === "comment.pickSelection") {
      // a region drag's live box (the control), then malformed boxes the shell must drop, then the drag ends (null)
      port.postMessage({ kind: "comment.box", box: { rect: rect(200, 300, 80, 40), corner: "nw" } });
      port.postMessage({ kind: "comment.box", box: { rect: rect(0, 0, 500, 500), corner: "middle" } });
      port.postMessage({ kind: "comment.box", box: { rect: rect(0, 0, NaN, 500), corner: "nw" } });
      port.postMessage({ kind: "comment.box", box: { rect: rect(0, 0, -5, 500), corner: "nw" } });
      port.postMessage({ kind: "comment.box", box: { rect: { ...rect(0, 0, 500, 500), z: 1 }, corner: "nw" } });
      port.postMessage({ kind: "comment.box", box: { rect: rect(0, 0, 500, 500), corner: "nw", html: "<b>" } });
      port.postMessage({ kind: "comment.box", box: rect(0, 0, 500, 500), extra: 1 });
      setTimeout(() => port.postMessage({ kind: "comment.box", box: null }), 1500);
    } else if (m.kind === "comment.mode" && m.on === false && asked.length) {
      port.postMessage({ kind: "comment.located", at: [{ id: asked[0].id, x: 60, y: 60 }] }); // mode is off: must not draw
      port.postMessage({ kind: "comment.box", box: { rect: rect(10, 10, 50, 50), corner: "nw" } }); // nor this
    }
  };
});
parent.postMessage({ sdk: "hello", v: 1 }, "*");
