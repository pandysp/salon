// Only this page needs to know how Attio formats its workspace and company records.
const status = document.querySelector('[data-testid="status"]'), raw = document.querySelector('[data-testid="raw"]');
const MSG = { declined: "No live data: you chose not to share your account with this page.", not_connected: "Connect Attio (link above the page) to see your companies." };
await window.artifact.ready;
status.textContent = "Loading your companies…";
const who = await window.artifact.tools.call("whoami");
if (who.ok) document.querySelector('[data-testid="whoami"]').textContent = who.result.content.map((c) => c.text).join("\n").split("\n").filter((l) => /^(email|workspace_slug|workspace_name):/.test(l)).join(" · ");
const r = await window.artifact.tools.call("list-records", { object: "companies", limit: 50 });
status.dataset.state = r.ok ? "ok" : r.error;
if (!r.ok) status.textContent = MSG[r.error] ?? `Could not load (${r.error}: ${r.message ?? ""}).`;
else { status.textContent = "The companies in your Attio workspace:"; raw.textContent = r.result.content.map((c) => c.text).join("\n"); }
