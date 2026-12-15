// See index.html.
addEventListener("message", (e) => {
  if (e.source !== parent || e.data?.sdk !== "init" || !e.ports[0]) return;
  const port = e.ports[0];
  window.results = [];
  port.onmessage = ({ data: m }) => {
    if (m.kind !== "tools.result") return;
    window.results.push({ id: m.id, ok: m.result?.ok });
    const li = document.createElement("li"); li.textContent = `${m.id} ${m.result?.ok ? "ok" : m.result?.error}`;
    document.getElementById("results").append(li);
  };
  window.callTool = (id, tool) => port.postMessage({ kind: "tools.call", id, tool, args: {} });
  document.body.dataset.ready = "1";
});
parent.postMessage({ sdk: "hello", v: 1 }, "*");
