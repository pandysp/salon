// as test helpers (no anchor logic; wording updated); taken over. In-page helpers for tests/anchors.spec.mjs: what to
// record about a fixture page (tests/fixtures/anchors/*.html, cases in its #anchor-cases JSON). Each function is passed to
// page.evaluate, so it must not use anything outside its own body.

// path, sig, role word, accessible name and label of every element; fingerprint distance and match of the named pairs.
export function elementRecords(apiName) {
  const api = window[apiName];
  const cases = JSON.parse(document.getElementById("anchor-cases").textContent);
  const one = (sel) => { const el = document.querySelector(sel); if (!el) throw new Error(`fixture has no ${sel}`); return el; };
  const index = api.headingIndex();
  const elements = [document.body, ...document.body.querySelectorAll("*")].map((el) => {
    const path = api.anchorPath(el), named = api.placeAndLabel(el, index);
    return { path, sig: api.elementSig(el, path), role: api.roleWord(el), name: api.accessibleName(el), label: named?.label ?? null, place: named?.place ?? null };
  });
  const pairs = (cases.pairs ?? []).map(([a, b]) => {
    const sa = api.elementSig(one(a)), sb = api.elementSig(one(b));
    return { a, b, distance: sa.h && sb.h ? api.fingerprintDistance(sa.h, sb.h) : null, matches: api.sigMatches(one(a), sb) };
  });
  return { elements, pairs };
}

// view key per hash route; the hash is set without scrolling (history.replaceState) and cleared afterwards.
export function viewRecords(apiName) {
  const api = window[apiName];
  const cases = JSON.parse(document.getElementById("anchor-cases").textContent);
  const out = (cases.views ?? []).map((hash) => {
    history.replaceState(null, "", location.pathname + location.search + hash);
    return { hash, view: api.viewKey() };
  });
  history.replaceState(null, "", location.pathname + location.search);
  return out;
}

// Scrolls a click case's element to the middle of the viewport and returns the viewport point to click.
export function clickPoint(c) {
  const el = document.querySelector(c.at);
  if (!el) throw new Error(`fixture has no ${c.at}`);
  el.scrollIntoView({ block: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width * c.fx, y: r.top + r.height * c.fy, scrollX, scrollY };
}
