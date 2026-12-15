// from the behaviour spec
// anchor-rules-spec.md and its test vectors only. Comment anchors. Capture: a click in comment mode becomes an anchor (where on
// the page the comment was made) plus the picked element's box. Re-anchoring (2026-12-07T19:20+01:00, chunk 2): a saved anchor
// finds its element (or its saved document point) again on a later page, exactly like the reference. Runs inside the
// artifact's document; bundled into the SDK (scripts/build.mjs). The anchor's shape and limits are defined only by checkAnchor
// in src/worker/comments.js.
//
// Units: string lengths are UTF-16 code units (JS .length) unless a comment says code points or bytes.

// ---- text helpers ----
const collapse = (s) => s.replace(/\s+/g, " ").trim();
const safeCut = (s, n) => { // first n units, but never end on a high surrogate
  if (s.length <= n) return s;
  const last = s.charCodeAt(n - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? n - 1 : n);
};
const squish = (s) => safeCut(collapse(safeCut(s ?? "", 4096)), 384);
const wordy = (s) => (/[\p{L}\p{N}]/u.test(s) ? s : "");
const keep = (s) => s;
const shorten = (s, max) => { // in code points, with an ellipsis
  const cps = [...s];
  return cps.length <= max ? s : cps.slice(0, max - 1).join("").replace(/\s+$/, "") + "\u2026";
};
const utf8Bytes = (s) => new TextEncoder().encode(s).length;
const hex8 = (n) => (n >>> 0).toString(16).padStart(8, "0");
const tagOf = (el) => el.tagName.toLowerCase(); // SVG keeps case in tagName (foreignObject)
const isPage = (el) => el === document.body || el === document.documentElement;

// Box: the element's client rect; <html>/<body> cover the whole scrollable page.
export function box(el) {
  const r = el.getBoundingClientRect();
  if (!isPage(el)) return { top: r.top, left: r.left, width: r.width, height: r.height };
  const own = el === document.scrollingElement; // the scrolling element's rect already moves with the scroll
  return {
    top: r.top - (own ? 0 : el.scrollTop), left: r.left - (own ? 0 : el.scrollLeft),
    width: el.scrollWidth > el.clientWidth + 1 ? Math.max(r.width, el.scrollWidth) : r.width,
    height: el.scrollHeight > el.clientHeight + 1 ? Math.max(r.height, el.scrollHeight) : r.height,
  };
}

// ---- path: a CSS selector for the element, at most 10 steps; a short id or a unique data-id ends the walk ----
export function anchorPath(el) {
  if (el === document.body) return "body:nth-of-type(1)";
  if (el === document.documentElement) return "html:nth-of-type(1)";
  const steps = [];
  for (let n = el; n.parentElement && steps.length < 10; n = n.parentElement) {
    if (n.id) {
      const step = "#" + CSS.escape(n.id);
      if (/^#[A-Za-z_-][A-Za-z0-9_-]{0,31}$/.test(step)) { steps.unshift(step); break; }
    }
    const dataId = n.getAttribute("data-id");
    if (dataId !== null && /^[A-Za-z0-9_-]{1,64}$/.test(dataId)) {
      const step = `[data-id="${dataId}"]`, all = document.querySelectorAll(step);
      if (all.length === 1 && all[0] === n) { steps.unshift(step); break; }
    }
    let nth = 1;
    for (let s = n.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === n.tagName) nth++;
    steps.unshift(`${tagOf(n)}:nth-of-type(${nth})`);
  }
  return steps.join(" > ").slice(0, 1000);
}

// ---- fingerprint: 64-bit SimHash over 4-unit windows, FNV-1a on UTF-16 units ----
const fnv = (s, seed) => {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h;
};
export function fingerprint(text) {
  const s = collapse(text);
  if (s.length < 8) return "";
  const votes = new Int32Array(64);
  for (let i = 0; i + 4 <= s.length; i++) {
    const w = s.slice(i, i + 4), lo = fnv(w, 2166136261), hi = fnv(w, 16777619);
    for (let b = 0; b < 32; b++) {
      votes[b] += (lo >>> b) & 1 ? 1 : -1;
      votes[32 + b] += (hi >>> b) & 1 ? 1 : -1;
    }
  }
  let lo = 0, hi = 0;
  for (let b = 0; b < 32; b++) {
    if (votes[b] > 0) lo |= 1 << b;
    if (votes[32 + b] > 0) hi |= 1 << b;
  }
  return hex8(hi) + hex8(lo);
}
const popcount = (n) => { let c = 0; for (n >>>= 0; n; n &= n - 1) c++; return c; };
export function fingerprintDistance(a, b) {
  const word = (h, i) => parseInt(h.slice(i, i + 8), 16);
  return popcount(word(a, 0) ^ word(b, 0)) + popcount(word(a, 8) ^ word(b, 8));
}
const textPrint = (el) => fingerprint((el.textContent ?? "").slice(0, 4096));

// ---- sig: tag plus fingerprint; a marked comment target named by its own id keeps its comments whatever its text becomes ----
export function elementSig(el, path = anchorPath(el)) {
  const tag = tagOf(el);
  if (!/^[a-z][a-z0-9-]{0,23}$/.test(tag)) return null;
  if (el.hasAttribute("data-comment-target") && !path.includes(" > ")) {
    if (path.startsWith("[data-id=")) return { v: 1, tag };
    if (path.startsWith("#")) { const all = document.querySelectorAll(path); if (all.length === 1 && all[0] === el) return { v: 1, tag }; }
  }
  const h = textPrint(el);
  return h ? { v: 1, tag, h } : { v: 1, tag };
}
export function sigMatches(el, sig) {
  if (tagOf(el) !== sig.tag) return false;
  if (sig.h === undefined) return true;
  const h = textPrint(el);
  return h !== "" && fingerprintDistance(h, sig.h) <= 20;
}

// ---- view: which in-page route (hash) the page showed; in-page anchors and comment links are not views ----
export function viewKey() {
  let raw = location.hash.replace(/^#/, "");
  const q = raw.indexOf("?");
  if (q >= 0) raw = raw.slice(0, q);
  if (!raw) return "00000000";
  let route;
  try { route = decodeURIComponent(raw); } catch { route = raw; }
  if (["top", "view-inline", "view-pieces"].includes(route.toLowerCase())) return null;
  if (route.startsWith("comment-") || route.startsWith("thread-") || /[=&]/.test(route)) return null;
  for (const r of [raw, route])
    if (document.getElementById(r) || [...document.getElementsByName(r)].some((e) => tagOf(e) === "a")) return null;
  return hex8(fnv(route, 2166136261));
}

// ---- visibility ----
const HIDDEN = "script, style, template, noscript, [hidden], [aria-hidden=true], [data-uncommentable], output";
const CLOSED = "iframe, object, video, audio, canvas, progress, meter, details:not([open])";
const hiddenContent = (el) => el.closest(HIDDEN) !== null;
const shown = (el) => el.getClientRects().length > 0 && (typeof el.checkVisibility !== "function"
  || el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true, opacityProperty: true, checkOpacity: true }));
const svg = (el) => el instanceof SVGElement;
function rendered(el) {
  if (hiddenContent(el)) return false;
  for (let n = el; n; n = n.parentElement) {
    if (svg(n) && n.localName === "foreignObject") {
      const r = n.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      break;
    }
  }
  // up to the first shown element; everything passed on the way must be display: contents, visible and not in a closed container
  for (let n = el; n; n = n.parentElement) {
    if (shown(n)) return true;
    const cs = getComputedStyle(n);
    if (cs.display !== "contents" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
    if (n.parentElement?.matches(CLOSED)) return false;
  }
  return false;
}

// ---- roles ----
const ROLE_TOKENS = {
  button: "button", link: "link", checkbox: "checkbox", radio: "option", option: "option", switch: "switch",
  textbox: "field", searchbox: "field", combobox: "field", listbox: "field", spinbutton: "field",
  slider: "slider", tab: "tab", menuitem: "menu item", menuitemcheckbox: "menu item", menuitemradio: "menu item", img: "image",
};
const BY_TAG = {
  button: "button", summary: "button", textarea: "field", select: "field", option: "option",
  img: "image", picture: "image", svg: "image", canvas: "image", video: "video", td: "cell", th: "cell", tr: "row", li: "item",
};
const QUIET = new Set(["text", "cell", "row", "item"]); // say nothing without a name
const firstRole = (el) => (el.getAttribute("role") ?? "").trim().split(/\s+/)[0].toLowerCase();
const tokenRole = (el) => { const t = firstRole(el); return Object.hasOwn(ROLE_TOKENS, t) ? ROLE_TOKENS[t] : null; };
const inputRole = (el) => {
  const type = (el.getAttribute("type") ?? "").toLowerCase();
  return type === "checkbox" ? "checkbox" : type === "radio" ? "option" : ["button", "submit", "reset", "image"].includes(type) ? "button" : "field";
};
function roleOf(el, place) {
  const byToken = tokenRole(el);
  if (byToken) return byToken;
  const tag = tagOf(el);
  if (tag === "input") return inputRole(el);
  if (tag === "a") return el.hasAttribute("href") ? "link" : "text";
  if (svg(el) && tag !== "svg") return "shape";
  if (Object.hasOwn(BY_TAG, tag)) return BY_TAG[tag];
  return belongsToField(el, place) ? "field" : "text";
}
export const roleWord = (el) => roleOf(el, null);

// ---- fields ----
const FIELD_ROLES = new Set(["textbox", "searchbox", "combobox", "listbox", "spinbutton", "slider"]);
function fieldLike(el) {
  const tag = tagOf(el);
  if (tag === "textarea" || tag === "select" || (tag === "input" && inputRole(el) !== "button")) return true;
  const ce = el.getAttribute("contenteditable");
  if (ce !== null && ce.toLowerCase() !== "false") return true;
  if (["CodeMirror", "ace_editor", "monaco-editor"].some((c) => el.classList.contains(c))) return true;
  return (el.getAttribute("role") ?? "").split(/\s+/).some((t) => FIELD_ROLES.has(t.toLowerCase()));
}
function fieldHost(el) {
  let host = null;
  for (let n = el.parentElement; n; n = n.parentElement) if (fieldLike(n)) host = n; // the outermost
  if (!host && fieldLike(el)) host = el;
  for (let n = host ? host.parentElement : el; n; n = n.parentElement) {
    if (n instanceof HTMLElement) { if (n.isContentEditable) return document.body; break; } // inside an editor: the page is the field
  }
  return host;
}
function belongsToField(el, place) {
  const host = fieldHost(el);
  return host !== null && !(place && host.contains(place));
}

// ---- names ----
function ariaName(el, textOf, filter) {
  const label = filter(squish(el.getAttribute("aria-label") ?? ""));
  if (label) return label;
  const ids = el.getAttribute("aria-labelledby");
  if (ids === null) return "";
  let joined = "";
  for (const id of ids.split(/\s+/).filter(Boolean)) {
    const t = document.getElementById(id);
    if (t && rendered(t)) joined += " " + textOf(t);
  }
  return filter(squish(joined));
}
function textCounts(node) {
  const p = node.parentElement;
  if (!p || hiddenContent(p) || p.matches(CLOSED) || fieldHost(p)) return false;
  let counting = p;
  if (svg(p) && p.localName !== "foreignObject") {
    if (p.localName === "title") counting = p.parentElement;
    else if (!p.closest("text")) return false;
  }
  return counting !== null && rendered(counting);
}
function visibleText(el) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let out = "", kept = 0, visited = 0;
  for (let n = walker.nextNode(); n && visited < 512; n = walker.nextNode()) {
    visited++;
    if (!/\S/.test(n.data) || !textCounts(n)) continue;
    out += safeCut(n.data, 384) + " ";
    if (++kept >= 64 || out.length >= 384) break;
  }
  return squish(out);
}
function fieldName(field) {
  const aria = ariaName(field, visibleText, keep);
  if (aria) return aria;
  const label = field.labels?.length ? field.labels[0] : field.parentElement?.closest("label");
  if (label && rendered(label)) { const t = visibleText(label); if (t) return t; }
  return squish(field.getAttribute("placeholder") ?? field.getAttribute("aria-placeholder") ?? "");
}
function pictureName(el) {
  const pics = [...el.querySelectorAll("img[alt], svg[aria-label], [role=img][aria-label]")].slice(0, 8);
  for (const p of pics) {
    if (fieldHost(p) || !rendered(p)) continue;
    const s = squish(p.getAttribute("aria-label") ?? p.getAttribute("alt") ?? "");
    if (s) return s;
  }
  return "";
}
function nameFor(el, role, place) {
  let s = "";
  if (rendered(el)) {
    const host = fieldHost(el), tag = tagOf(el);
    if ((host && !(place && host.contains(place))) || (role === "field" && host === el)) s = fieldName(host);
    else if (!host)
      s = ariaName(el, visibleText, keep)
        || (tag === "img" || (tag === "input" && inputRole(el) === "button") ? squish(el.getAttribute("alt") ?? "") : "")
        || visibleText(el)
        || (QUIET.has(role) ? "" : pictureName(el))
        || squish(el.getAttribute("title") ?? "");
  }
  return shorten(s.replace(/\p{Cs}/gu, "\uFFFD").replaceAll('"', "\u2019"), 40);
}
function describe(el, place) {
  const host = fieldHost(el);
  const role = host && host !== el && !(place && host.contains(place)) ? "field" : roleOf(el, place);
  const words = nameFor(el, role, place);
  return !words && QUIET.has(role) ? null : { role, words };
}
export const accessibleName = (el) => describe(el, null)?.words ?? "";

// ---- label: where on the page (heading or named section) plus what (role and name) ----
const HEADING = "h1, h2, h3, h4, h5, h6, [role=heading]";
const SECTION = "section, article, aside, nav, main, form, fieldset, details, dialog, table, figure, [role=region], [role=group], [role=tabpanel], [role=dialog]";
const CONTROL = "button, summary, a[href], [role=button], [role=link], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=checkbox], [role=radio], [role=switch], [role=option]";
const CAPTION = { fieldset: "legend", details: "summary", table: "caption", figure: "figcaption" };
const headingText = (h) => (rendered(h) ? wordy(squish(h.textContent ?? "")) : "");
const headingLevel = (h) => {
  const m = /^h([1-6])$/.exec(tagOf(h));
  if (m) return Number(m[1]);
  const n = parseInt(h.getAttribute("aria-level") ?? "", 10);
  return n >= 1 ? Math.min(n, 6) : 2;
};
// The page's rendered headings with words, in document order; reuse it across placeAndLabel calls on an unchanged page.
export function headingIndex() {
  const out = [];
  for (const el of [...document.querySelectorAll(HEADING)].slice(0, 2000)) {
    const text = headingText(el);
    if (text) out.push({ el, text, level: headingLevel(el) });
  }
  return out;
}
const precedes = (a, b) => a !== b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0; // ancestors precede
const positionOf = (el, index) => { const i = index.findIndex((h) => !precedes(h.el, el)); return i < 0 ? index.length : i; };

function sectionName(s) { // -> { name, namers: the elements that name it (labelledby targets or the caption child) }
  const label = wordy(squish(s.getAttribute("aria-label") ?? ""));
  if (label) return { name: label, namers: [] };
  const ids = s.getAttribute("aria-labelledby");
  if (ids !== null) {
    const namers = ids.split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)).filter((t) => t && rendered(t));
    const name = wordy(squish(namers.map((t) => " " + (t.textContent ?? "")).join("")));
    if (name) return { name, namers };
  }
  const want = CAPTION[tagOf(s)];
  const cap = want && [...s.children].find((c) => tagOf(c) === want);
  if (!cap) return { name: "", namers: [] };
  return { name: rendered(cap) ? wordy(squish(cap.textContent ?? "")) : "", namers: [cap] };
}

function compose(placeName, detail) {
  if (!detail) return placeName;
  const head = (placeName ? placeName + " \u203a " : "") + detail.role;
  for (const max of [40, 32, 24, 16, 8]) {
    const words = shorten(detail.words, max);
    const label = head + (words ? ` "${words}"` : "");
    if (utf8Bytes(label) <= 128) return label;
  }
  return !QUIET.has(detail.role) && utf8Bytes(head) <= 128 ? head : placeName; // a place name is never cut
}

// The index of the heading that titles el: the first heading inside el, when it is a direct child of el or no later heading
// inside el is as strong or stronger; else -1. (Region labels use it too, 2026-12-07 chunk 3.)
function titlingIndex(el, index, k = positionOf(el, index)) {
  const inside = (j) => j < index.length && el.contains(index[j].el);
  if (!inside(k)) return -1;
  if (index[k].el.parentElement === el) return k;
  for (let j = k + 1; inside(j); j++) if (index[j].level <= index[k].level) return -1;
  return k;
}

export function placeAndLabel(el, index = headingIndex()) {
  if (!document.body || isPage(el)) return null;
  // 1. inside a heading: the heading alone
  const own = el.closest(HEADING);
  if (own) { const text = headingText(own); if (text) return { label: text, place: text }; }

  // 2. the candidate heading: one that titles el, else the last one before it (skipping weaker ones if el holds headings)
  const k = positionOf(el, index);
  const inside = (j) => j < index.length && el.contains(index[j].el);
  const holds = inside(k);
  let cand = titlingIndex(el, index, k);
  if (cand < 0) {
    cand = k - 1;
    if (holds) {
      let strongest = 7;
      for (let j = k; inside(j); j++) strongest = Math.min(strongest, index[j].level);
      while (cand >= 0 && index[cand].level >= strongest && !index[cand].el.parentElement?.contains(el)) cand--;
    }
  }
  const candEl = cand >= 0 ? index[cand].el : null;

  // 3. the nearest named section, unless the candidate heading inside it is more precise
  let place = null, placeName = "", placeOnly = false;
  for (let s = el; s && !isPage(s); s = s.parentElement) {
    if (!s.matches(SECTION)) continue;
    const { name, namers } = sectionName(s);
    if (!name) continue;
    if (!(candEl && s.contains(candEl))) {
      place = s; placeName = name;
      placeOnly = s !== el && namers.some((n) => n.contains(el));
    }
    break;
  }
  // 4. else the candidate heading
  if (!place && candEl) { place = candEl; placeName = index[cand].text; }

  // 5. subject: el, or the control it sits in
  const isControl = (e) => tagOf(e) === "input" || e.matches(CONTROL) || (tokenRole(e) !== null && firstRole(e) !== "img") || belongsToField(e, place);
  let subject = el;
  if (!isControl(el)) {
    const c = el.parentElement?.closest(CONTROL);
    const holdsHeading = (e) => { const i = positionOf(e, index); return i < index.length && e.contains(index[i].el); };
    if (c && c !== document.body && !(place && c.contains(place)) && !holdsHeading(c)) subject = c;
  }
  // 6. detail: what was clicked
  let detail = null;
  if (!placeOnly && !holds && subject !== place) {
    detail = describe(subject, place);
    if (detail && !place && !detail.words) detail = null;
  }
  // 7.
  if (!place && !detail) return null;
  const label = compose(placeName, detail);
  return label ? { label, place: placeName } : null;
}

// ---- target and click anchors ----
// A click inside an element marked data-comment-target (with a size) is about that element.
export function commentTarget(el) {
  let e = el;
  for (let root = e.getRootNode(); root instanceof ShadowRoot; root = e.getRootNode()) e = root.host;
  for (let from = e; from; ) {
    const t = from.closest("[data-comment-target]");
    if (!t || isPage(t)) return el;
    const r = t.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return t;
    from = t.parentElement;
  }
  return el;
}
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const viewField = () => { const view = viewKey(); return view === null ? {} : { view }; };
const where = (cx, cy) => ({
  x: cx / (innerWidth || 1), y: cy / (innerHeight || 1),
  doc: { x: Math.max(0, cx + (scrollX || 0)), y: Math.max(0, cy + (scrollY || 0)) },
});
function elementAnchor(el, cx, cy) {
  const path = anchorPath(el), sig = elementSig(el, path), named = placeAndLabel(el), b = box(el);
  const anchor = {
    path, ...(sig ? { sig } : {}), ...(named ? { label: named.label } : {}), ...viewField(), ...where(cx, cy),
    pin: { x: clamp01((cx - b.left) / Math.max(1, b.width)), y: clamp01((cy - b.top) / Math.max(1, b.height)) },
  };
  return { anchor, rect: b };
}
// A click on the event target `hit` at viewport point (cx, cy) -> { anchor, rect } (rect only places the composer).
export function pickAnchor(hit, cx, cy) {
  const body = document.body, html = document.documentElement;
  if (hit === body) {
    const b = box(body);
    if (cx >= b.left && cx <= b.left + b.width && cy >= b.top && cy <= b.top + b.height) return elementAnchor(body, cx, cy);
  }
  if (hit === body || hit === html) return { anchor: { path: "", ...viewField(), ...where(cx, cy) }, rect: box(html) }; // the background
  return elementAnchor(commentTarget(hit), cx, cy);
}

// ---- re-anchoring: where a saved anchor is on this page now (ec-impl) ----
const isIdStep = (step) => step.startsWith("#") || step.startsWith("[data-id=");
const firstStep = (path) => path.split(" > ")[0];
const queryAll = (sel) => { try { return document.querySelectorAll(sel); } catch { return null; } }; // a stored path may be no valid selector: no hit

// 1. the element the path names; several matches are narrowed by fingerprint, then by the saved document point
function pathHit({ path, sig, doc }) {
  const all = queryAll(path);
  if (!all || all.length === 0) return null;
  const first = all[0];
  if (all.length === 1) return first;
  let kept = [...all].slice(0, 16).filter((m) => m === first || first.contains(m));
  if (kept.length === 1) return first;
  if (sig?.h !== undefined) {
    const scored = [];
    for (const m of kept) {
      if (tagOf(m) !== sig.tag) continue;
      const h = textPrint(m);
      if (h) scored.push([m, fingerprintDistance(h, sig.h)]);
    }
    if (scored.length) {
      const min = Math.min(...scored.map(([, d]) => d)), best = scored.filter(([, d]) => d === min).map(([m]) => m);
      if (best.length === 1) return best[0];
      kept = best;
    }
  }
  if (doc) {
    const px = doc.x - scrollX, py = doc.y - scrollY;
    let best = null, bestArea = Infinity;
    for (const m of kept) {
      const r = m.getBoundingClientRect(), area = r.width * r.height;
      if (area > 0 && area < bestArea && px >= r.left && px <= r.right && py >= r.top && py <= r.bottom) { best = m; bestArea = area; }
    }
    if (best) return best;
  }
  return kept.slice(1).every((m) => kept[0].contains(m)) ? kept[0] : first;
}

// 3. search candidates: every element with the tag outside [data-uncommentable], or null when the page is too big to search
function candidates(tag) {
  const out = [];
  let units = 0;
  for (const el of document.getElementsByTagName("*")) {
    if (tagOf(el) !== tag || el.closest("[data-uncommentable]")) continue;
    out.push(el);
    units += Math.min((el.textContent ?? "").length, 4096);
    if (out.length > 4096 || units > 262144) return null;
  }
  return out;
}

// 2 + 3. accept the path hit, or search the page for the element by its fingerprint
function findElement(anchor, hit) {
  const { path, sig } = anchor;
  if (!sig) return hit;
  const tagOk = hit !== null && tagOf(hit) === sig.tag;
  if (sig.h === undefined) return tagOk ? hit : null;
  const own = tagOk ? textPrint(hit) : "";
  const d = own ? fingerprintDistance(own, sig.h) : Infinity;
  const idOnly = isIdStep(path) && !path.includes(" > ");
  // (the spec's third quick accept, a d <= 20 hit on a bare #id path, is left out: rule 3c below gives the same; 2026-12-07 lead's call)
  if ((tagOk && isPage(hit)) || d === 0) return hit;
  const cands = candidates(sig.tag);
  if (cands) {
    const exact = [], near = [];
    for (const c of cands) {
      const h = textPrint(c);
      if (!h) continue;
      const dc = fingerprintDistance(h, sig.h);
      if (dc === 0) exact.push(c);
      if (dc <= 20) near.push(c);
    }
    if (exact.length === 1 && !idOnly) {
      const head = firstStep(path), headEl = isIdStep(head) ? queryAll(head)?.[0] : null;
      const guard = d <= 20 && headEl && !headEl.contains(exact[0]); // a near hit under its id head beats an exact match outside it
      return guard ? hit : exact[0];
    }
    if (d > 20 && near.length === 1) return near[0];
  }
  if (d <= 20) return hit;
  return tagOk && hit.closest("[data-comment-live]") ? hit : null;
}

// 4. a found element gets a marker when it is shown, or when it is only skipped by rendering because it is off-screen
function markerShows(el) {
  if (shown(el)) return true;
  if (!el.getClientRects().length || (typeof el.checkVisibility === "function" && !el.checkVisibility())) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && (r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight);
}

// 5. no element: the saved document point, only on a page that scrolls (else the point means little)
function pageScrolls() {
  const se = document.scrollingElement ?? document.documentElement, html = getComputedStyle(document.documentElement);
  const from = html.overflowX === "visible" && html.overflowY === "visible" && document.body ? getComputedStyle(document.body) : html;
  const free = (o) => o !== "hidden" && o !== "clip";
  return (se.scrollWidth - se.clientWidth > 32 && free(from.overflowX)) || (se.scrollHeight - se.clientHeight > 32 && free(from.overflowY));
}
function docPoint({ path, doc }, hit) {
  if (!doc || (hit && !shown(hit)) || !pageScrolls()) return null;
  const head = firstStep(path);
  if (isIdStep(head) && head !== path) { const headEl = queryAll(head)?.[0]; if (!headEl || !shown(headEl)) return null; }
  return { point: { x: doc.x - scrollX, y: doc.y - scrollY } };
}

// A saved anchor on this page: { el } (marker on that element), { point } (marker at the saved document point, viewport
// coordinates) or null (no marker). Always a fresh resolution, nothing cached.
export function resolveAnchor(anchor) {
  const hit = pathHit(anchor), el = findElement(anchor, hit);
  if (el) return markerShows(el) ? { el } : null;
  return docPoint(anchor, hit);
}
// Where the marker of a resolved anchor sits, in viewport coordinates: the saved pin inside the element's box, or the point.
export function markerPoint(anchor) {
  const r = resolveAnchor(anchor);
  if (!r) return null;
  if (r.point) return r.point;
  const b = box(r.el);
  const region = anchor.region && regionRect(b, anchor.region);
  return { x: b.left + anchor.pin.x * b.width, y: b.top + anchor.pin.y * b.height, ...(region && region.width > 0 && region.height > 0 ? { region } : {}) };
}
// A saved region on this page: its fractions of the found element's Box, in viewport coordinates (the shell draws it while the
// thread is open; as observed in Claude); sent only with a positive size, like the span rects. (ec-impl)
const regionRect = (b, { x0, y0, x1, y1 }) => ({ top: b.top + y0 * b.height, left: b.left + x0 * b.width, width: (x1 - x0) * b.width, height: (y1 - y0) * b.height });

// ==== text ranges and regions (chunk 3) ====
const UNCOMMENTABLE = "[data-uncommentable]";
const area = (r) => Math.max(0, r.width) * Math.max(0, r.height);
const overlap = (a, b) => area({ width: Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left), height: Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top) });
export const sameRange = (a, b) => !!a && !!b && a.compareBoundaryPoints(Range.START_TO_START, b) === 0 && a.compareBoundaryPoints(Range.END_TO_END, b) === 0;

// ---- text range: the pick for range R made at viewport point (cx, cy), or null ----
export function pickRange(range, cx, cy) {
  const quote = range.toString();
  if (!quote) return null;
  const common = range.commonAncestorContainer;
  const holder = common.nodeType === Node.ELEMENT_NODE ? common : common.parentElement;
  if (!holder || holder.closest(UNCOMMENTABLE)) return null;
  const el = commentTarget(holder);
  const { anchor, rect } = elementAnchor(el, cx, cy);
  if (!anchor.path) return null;
  let start = null;
  // (the spec's "at most 512 units" is left out: a quote's UTF-8 bytes are never fewer than its UTF-16 units)
  if (utf8Bytes(quote) <= 512 && !/\p{Cs}/u.test(quote) && range.startContainer.getRootNode() === el.getRootNode()) {
    const lead = document.createRange();
    lead.setStart(el, 0);
    lead.setEnd(range.startContainer, range.startOffset);
    const n = lead.toString().length;
    if (n <= 16777216) start = n;
  }
  const kept = start !== null;
  delete anchor.label; // kept quote: the place alone (the quote says the rest); else the full label, as for a click
  const named = placeAndLabel(el), label = kept ? named?.place : named?.label;
  return { anchor: { ...anchor, ...(label ? { label } : {}), span: kept ? { start, quote } : { start: 0, quote: "" } }, rect };
}
// The point the frame picks a selection at when the host asks: from the last client rect back, the first point whose element
// is shown and directly holds selected text. null when there is none.
export function selectionPoint(range) {
  const rects = [...range.getClientRects()];
  for (let i = rects.length - 1; i >= 0; i--) {
    const r = rects[i], y = r.top + r.height / 2, lo = Math.max(r.left, 0), hi = Math.min(r.right, innerWidth);
    if (!(hi > lo) || y < 0 || y > innerHeight) continue;
    for (const x of [hi - 1, lo + 1]) {
      const at = document.elementFromPoint(x, y);
      if (at && shown(at) && [...at.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && range.intersectsNode(n))) return { x, y };
    }
  }
  return null;
}
// The host asked for the current selection: a pick, or null (nothing selected, only whitespace, or the range picked last).
let lastPicked = null;
export function pickSelection() {
  const sel = getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!/\S/.test(range.toString()) || sameRange(range, lastPicked)) return null;
  const at = selectionPoint(range);
  return at ? pickRangeOnce(range, at.x, at.y) : null;
}
export function pickRangeOnce(range, cx, cy) { // remembers the range, so the host's next ask does not pick it again
  const pick = pickRange(range, cx, cy);
  if (pick) lastPicked = range.cloneRange();
  return pick;
}

// ---- region: may a drag start here? ----
const editable = (t) => t.closest("input, textarea, select") !== null
  || (t instanceof HTMLElement ? t.isContentEditable : t.closest('[contenteditable]:not([contenteditable="false" i])') !== null);
function onScrollbar(t, x, y) {
  const html = document.documentElement;
  if (t === html) return x >= html.clientWidth || y >= html.clientHeight;
  const r = t.getBoundingClientRect();
  return (t.scrollHeight > t.clientHeight && x > r.left + t.clientLeft + t.clientWidth) || (t.scrollWidth > t.clientWidth && y > r.top + t.clientTop + t.clientHeight);
}
// "On text": a direct child text node with words has a line within 2 px across and max(2 px, half the line) up or down.
export function onText(t, x, y) {
  const cs = getComputedStyle(t);
  if ((cs.userSelect || cs.webkitUserSelect) === "none") return false;
  let nodes = 0, rects = 0;
  for (const n of t.childNodes) {
    if (n.nodeType !== Node.TEXT_NODE || !/\S/.test(n.data)) continue;
    if (++nodes > 32) return true;
    const r = document.createRange();
    r.selectNodeContents(n);
    const lines = r.getClientRects();
    if ((rects += lines.length) > 4096) return true;
    for (const q of lines) {
      const dx = x < q.left ? q.left - x : x > q.right ? x - q.right : 0, dy = y < q.top ? q.top - y : y > q.bottom ? y - q.bottom : 0;
      if (dx <= 2 && dy <= Math.max(2, q.height / 2)) return true;
    }
  }
  return false;
}
export const regionDragAllowed = (t, x, y, shift) =>
  t instanceof Element && !editable(t) && !t.closest(UNCOMMENTABLE) && !onScrollbar(t, x, y) && (shift || !onText(t, x, y));
// The corner names where the drag started, seen from where it ended (a drag down and to the right is "nw").
export const cornerOf = (sx, sy, ex, ey) => (ey < sy ? "s" : "n") + (ex < sx ? "e" : "w");

// ---- region: the pick for box B (viewport {top, left, width, height}) and its corner, or null ----
const covers = (el, B, share) => overlap(box(el), B) >= share;
const usable = (el) => shown(el) && !el.closest(UNCOMMENTABLE);
function regionContainer(B) {
  const html = document.documentElement, A = area(B);
  if (overlap(box(html), B) < 0.85 * A) return null;
  let container = html;
  const centre = document.elementFromPoint(B.left + B.width / 2, B.top + B.height / 2);
  for (let n = centre; n && !isPage(n); n = n.parentElement) if (usable(n) && covers(n, B, 0.85 * A)) container = n; // the outermost wins
  let loose = false;
  for (let i = 0; i < 64; i++) {
    const kids = [...container.children].filter((c) => { const b = box(c); return b.width > 0 && b.height > 0 && usable(c); });
    const big = kids.filter((c) => covers(c, B, 0.85 * A));
    if (big.length === 1) { container = big[0]; continue; }
    if (big.length === 0 && !loose) {
      const mid = kids.filter((c) => covers(c, B, 0.7 * A));
      if (mid.length === 1) { loose = true; container = mid[0]; continue; }
    }
    break;
  }
  return container;
}
const round3 = (v) => Math.round(clamp01(v) * 1000) / 1000;
function fractions(el, B) {
  const b = box(el), w = Math.max(1, b.width), h = Math.max(1, b.height);
  const f = { x0: round3((B.left - b.left) / w), y0: round3((B.top - b.top) / h), x1: round3((B.left + B.width - b.left) / w), y1: round3((B.top + B.height - b.top) / h) };
  return f.x1 > f.x0 && f.y1 > f.y0 ? f : null;
}
function regionLabel(el, covered) { // covered: every covered child; the first 8 are the stored kids
  const index = headingIndex(), named = placeAndLabel(el, index), place = named?.place;
  if (!place) return null;
  const t = titlingIndex(el, index);
  if (!covered.length || (t >= 0 && covered.slice(0, 8).some((k) => k.contains(index[t].el)))) return place;
  const suffix = ` \u00b7 ${covered.length} element${covered.length === 1 ? "" : "s"}`;
  if (utf8Bytes(place + suffix) <= 128) return place + suffix;
  const parts = [...new Intl.Segmenter().segment(place)].map((g) => g.segment);
  while (parts.length && utf8Bytes(parts.join("") + "..." + suffix) > 128) parts.pop();
  return parts.join("").trimEnd() + "..." + suffix;
}
export function pickRegion(B, corner) {
  if (B.width < 12 || B.height < 12) return null;
  const px = corner === "nw" || corner === "sw" ? B.left + B.width : B.left, py = corner === "nw" || corner === "ne" ? B.top + B.height : B.top;
  const container = regionContainer(B);
  if (!container) { // the background region
    const r = document.documentElement.getBoundingClientRect();
    return { anchor: { path: "", ...viewField(), ...where(px, py) }, rect: { top: r.top, left: r.left, width: r.width, height: r.height } };
  }
  let el = commentTarget(container), f = fractions(el, B);
  if (!f && el !== container) { el = container; f = fractions(el, B); }
  const { anchor, rect } = elementAnchor(el, px, py);
  if (!f) return { anchor, rect }; // no region at all: a click-like anchor with the full label
  const covered = [...el.children].slice(0, 4096).filter((c) => area(box(c)) > 0 && usable(c) && overlap(box(c), B) >= 0.5 * area(box(c)));
  const kids = [...el.children].reduce((out, c, i) => (covered.includes(c) && out.length < 8 ? [...out, i] : out), []);
  delete anchor.label;
  if (kids.length && anchor.sig) delete anchor.sig.h; // the covered children are the subject, not the text
  const label = regionLabel(el, covered);
  return { anchor: { ...anchor, ...(label ? { label } : {}), region: { ...f, ...(kids.length ? { kids } : {}) }, corner }, rect };
}

// ---- re-finding a span and a region ----
export const anchorElement = (anchor) => findElement(anchor, pathHit(anchor)); // the element the rules find, shown or not
function textRange(el, s, e) { // offsets in el's textContent -> a DOM range over its text nodes, or null
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let at = 0, range = null;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const len = n.data.length;
    if (!range && (s < at + len || (s === at + len && e === s))) { range = document.createRange(); range.setStart(n, s - at); }
    if (range && e <= at + len) { range.setEnd(n, e - at); return range; }
    at += len;
  }
  return null;
}
const drawable = (p) => p && (shown(p) || (getComputedStyle(p).display === "contents" && [...p.children].some(shown)));
// A span comment on this page: null (its element is not found) or { mode, rects, start? } (viewport rects to highlight).
export function resolveSpan(anchor) {
  const el = anchorElement(anchor);
  if (!el) return null;
  const text = el.textContent ?? "", { start, quote } = anchor.span;
  if (text.length > 16777216) return { mode: "element", rects: [] };
  let at = -1, mode = "exact";
  if (text.startsWith(quote, start)) at = start;
  else {
    mode = "requote";
    const before = start > 0 ? text.lastIndexOf(quote, start - 1) : -1, after = text.indexOf(quote, start);
    at = before < 0 ? after : after < 0 ? before : start - before <= after - start ? before : after; // a tie goes to the earlier
  }
  const range = at < 0 ? null : textRange(el, at, at + quote.length);
  if (!range) return { mode: "element", rects: [] };
  const rects = !drawable(range.startContainer.parentElement) ? []
    : [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0).slice(0, 64).map((r) => ({ top: r.top, left: r.left, width: r.width, height: r.height }));
  return { mode, rects, start: at };
}
