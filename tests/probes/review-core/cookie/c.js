// Probe fixture: sets a cookie on the shared parent domain (production: <tailnet>.ts.net)
// with a non-ASCII value.
const a = new URL(location.ancestorOrigins[0]).hostname.split("."), c = location.hostname.split(".");
let n = 0; while (n < Math.min(a.length, c.length) && a[a.length - 1 - n] === c[c.length - 1 - n]) n++;
document.cookie = `pref=caf\u00e9; Domain=${a.slice(a.length - n).join(".")}; Path=/; Secure; Max-Age=31536000`;
document.getElementById("out").textContent = "set";
