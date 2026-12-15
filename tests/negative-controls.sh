#!/bin/bash
# Negative controls: for each security guard, patch it out of the
# source, rebuild, run only the test that guards it and require that test to FAIL; save its output to
# .run/evidence/negative-controls/<name>.txt; restore the source. Ends with a clean rebuild.
# 2026-12-14T17:36Z Codex 01a27488. WORKERD=<native binary> tests/negative-controls.sh [name ...] (default: all)
set -uo pipefail
cd "$(dirname "$0")/.."
OUT=${CORE_EVIDENCE_DIR:-.run/evidence}/negative-controls; mkdir -p $OUT
git diff --quiet -- src || { echo "src/ has uncommitted changes; commit first (this script restores src/ with git checkout)" >&2; exit 1; }
: "${WORKERD:?set WORKERD to a native workerd 1.20261211.1 binary}"
mkdir -p .run
controls=$(mktemp -d "$PWD/.run/negative-controls.XXXXXXXX") || exit 1
FAILS=0
ONLY=" $* "
nc() { # name file perl-substitution test-file test-grep
  local name=$1 file=$2 sub=$3 spec=$4 grep=$5
  [ "$ONLY" != "  " ] && [[ "$ONLY" != *" $name "* ]] && return
  perl -0pi -e "\$n = ($sub); END { exit(\$n ? 0 : 3) }" "$file" || { echo "[$name] PATCH DID NOT APPLY" | tee $OUT/$name.txt; FAILS=1; git checkout -q -- "$file"; return; }
  # each control on an empty store: ~16 MB per control grew a full run past the 500 MB guard, which then
  # refused every later control (31 of 141 refused that way in the first full run on f491b14)
  local -x CORE_NATIVE_DATA_DIR=$controls/store
  scripts/dev.sh stop && rm -rf "$controls/store" && scripts/dev.sh >/dev/null || { echo "[$name] build/start failed"; FAILS=1; git checkout -q -- "$file"; return; }
  { echo "# negative control '$name': $file patched with: $sub"; echo "# expected: $spec -g \"$grep\" FAILS"; git diff -U0 -- src | sed 's/^/# /'; } > $OUT/$name.txt
  npx playwright test "$spec" --project core -g "$grep" >> $OUT/$name.txt 2>&1; local rc=$?
  echo "exit $rc" >> $OUT/$name.txt
  if [ $rc -ne 0 ] && grep -q '✘' $OUT/$name.txt && grep -qE '^\s+1 failed' $OUT/$name.txt; then
    echo "[$name] fails without the guard (as required): $(grep -v '^\s*at ' $OUT/$name.txt | grep -m1 -A3 -E '^\s+Error:' | tr -s ' \n' ' ' | cut -c1-220)"
  else echo "[$name] NOT a clean failure (rc=$rc) -> the test does not prove this guard"; FAILS=1; fi
  git checkout -q -- "$file" || exit 1
}
nc content-csp   src/worker/index.ts   's/"content-security-policy": CONTENT_CSP\(env\) //' tests/isolation.spec.mjs "DoD 3"
nc shell-frame-src src/worker/index.ts 's/frame-src \$\{env.CONTENT_ORIGIN\};/frame-src *;/' tests/isolation.spec.mjs "DoD 3"
nc origin-check  src/worker/index.ts   's/const bad = foreignOrigin\(req, env\);/const bad = null;/' tests/identity.spec.mjs "CSRF"
nc funnel-marker src/worker/index.ts   's/return !!login && !req\.headers\.has\("tailscale-funnel-request"\) && /return !!login \&\& /' tests/identity.spec.mjs "forged"
nc header-is-identity src/worker/index.ts 's/(async function identify\(req: Request, env: Env\): Promise<Viewer> \{\n)/$1  if (tailnetOwner(req, env)) return { kind: "owner", id: "owner", name: ownerName(env) };\n/' tests/identity.spec.mjs "header alone"
nc agent-only-tailnet src/worker/index.ts 's/    if \(funnel\) throw new UserError\(403, "the agent token works only from the tailnet"\);\n//' tests/identity.spec.mjs "bearer token acts"
# review fixes: each control undoes one fix; its tests/review.spec.mjs test must fail
nc owner-not-on-funnel src/worker/index.ts 's/return funnel \? PUBLIC : \{ kind: "owner"/return { kind: "owner"/' tests/review.spec.mjs "F2:"
nc link-rotation src/worker/platform.ts 's/const link = rand\(24\);/const link = this.#one("SELECT link_token AS t FROM artifacts WHERE name = ?", name).t ?? rand(24);/' tests/review.spec.mjs "F3:"  # the old "stable once made"
nc no-token-in-details src/worker/platform.ts 's/      name: a\.name, sharing: a\.sharing, current_version: a\.current_version, created_at: a\.created_at,/      ...a,/' tests/review.spec.mjs "F3:"
nc link-owner-only src/worker/index.ts 's/return json\(viewer\.kind === "owner" \? \{ \.\.\.d, link:/return json(true ? { ...d, link:/' tests/review.spec.mjs "R2 owner link read"
nc cap-bound-to-token src/worker/platform.ts 's/\{ return a\.link_token \?\? ""; \}/{ return ""; }/' tests/review.spec.mjs "F3:"
nc room-cap src/worker/room.js 's/if \(this\.#size\(\) \+ utf8\(body\) \+ utf8\(from\) \+ 64 > MAX_ROOM_BYTES\)/if (false)/' tests/review.spec.mjs "F4:"
nc room-cap-rollback src/worker/room.js 's/if \(after > MAX_ROOM_BYTES\) throw/if (false) throw/' tests/review.spec.mjs "F4 rollback"
nc challenge-cap src/worker/platform.ts 's/MAX_CHALLENGES - 1/MAX_CHALLENGES/' tests/review.spec.mjs "F4b eviction"
nc challenge-idle src/worker/platform.ts 's/(CREATE TABLE IF NOT EXISTS challenges [^\n]+\n)/$1      "DELETE FROM challenges",\n/' tests/identity.spec.mjs "passkey sign-in survives idle"
nc challenge-once src/worker/platform.ts 's/DELETE FROM challenges WHERE flow = \? RETURNING \*/SELECT * FROM challenges WHERE flow = ?/' tests/identity.spec.mjs "concurrent passkey attempts"
nc challenge-growth src/worker/platform.ts 's/(this\.#sql\("INSERT INTO challenges [^\n]+\n)/$1    this.#sql("INSERT INTO meta (k,v) VALUES (?,zeroblob(8192))", flow);\n/' tests/review.spec.mjs "S1 flood"
# P2: without the cap a configured server's answer is read whole again (500 MB had Docker kill the container)
nc response-cap src/worker/tools.ts 's/if \(n > MAX_RESPONSE_BYTES\) ctl\.error/if (false) ctl.error/' tests/tools.spec.mjs "P2 response cap"
# M1: without the deadline a hanging server holds the request (and its connection's queue) until the test times out
nc request-timeout src/worker/tools.ts 's/, AbortSignal\.timeout\(REQUEST_TIMEOUT_MS\)//' tests/tools.spec.mjs "M1 request timeout"
nc return-same-origin src/shell/main.jsx 's/const u = URL\.parse\(.*?\);\n\s*location\.href = u\?\.origin === location\.origin \? u\.href : "\/";/const b = new URLSearchParams(location.search).get("return"); location.href = b && b.startsWith("\/") && !b.startsWith("\/\/") ? b : "\/";/s' tests/review.spec.mjs "F6:"  # back to the prefix check
nc document-dest-svg src/worker/index.ts 's/, "image\/svg\+xml": "image" \}/ }/' tests/review.spec.mjs "F8 SVG"  # HTML only, as the review proposed: the SVG bypass
nc document-dest-html src/worker/index.ts 's/\{ "text\/html": "iframe", /{ /' tests/review.spec.mjs "F8:"
# Codex · 2026-12-14T18:01Z. Model a concurrent use by also undoing #invite()'s used_by check
nc invite-claim src/worker/platform.ts 's/if \(i\.used_by\) throw/if (false) throw/ && s/    if \(!this\.#sql\("UPDATE invites (.*?) RETURNING token_hash", (.*?)\)\.length\)\n      throw new UserError\(410, "This invite link has already been used\."\);\n/    this.#sql("UPDATE invites $1", $2);\n/s' tests/review.spec.mjs "invite race"
nc cookie-strict src/worker/index.ts 's/\(\?:\^\|; \?\)/(?:^|;\\\\s*)/' tests/review.spec.mjs "cookieOf"  # back to the loose \s*
# link visitors view only (R10): the read-only socket, the dropped client header, the tool gate
nc view-only-socket src/worker/room.js 's/    if \(session\.from === null\) \{ this\.#close\(ws, 4003, "view only"\); return; \}\n//' tests/review.spec.mjs "R10 link view only"
nc room-from-header src/worker/index.ts 's/    headers\.delete\("x-room-from"\);\n//' tests/review.spec.mjs "R10 link view only"
nc view-only-tools src/worker/index.ts 's/    if \(!acc\.write\) return json\(\{ ok: false, error: "view_only"/    if (false) return json({ ok: false, error: "view_only"/' tests/review.spec.mjs "R10 link view only"
nc write-needs-grant src/worker/platform.ts 's/const write = owner \|\| \(granted && a\.sharing !== "private"\);/const write = viewer.kind !== "public";/' tests/review.spec.mjs "R10 link view only"  # read-only by kind: a guest without a grant would write
nc from-stamp    src/worker/room.js    's/const stored = \{ \.\.\.msg, seq, ts, from \};/const stored = { seq, ts, from, ...msg };/' tests/room.spec.mjs "server-stamped"  # line moved into #append
nc reserved-types src/worker/room.js   's/if \(typeof msg\.type === "string" && msg\.type\.startsWith\("\$"\)\) throw/if (false) throw/' tests/room.spec.mjs "reserved"
nc manifest-check src/worker/index.ts  's/if \(!tool\) \{/if (false) {/' tests/isolation.spec.mjs "DoD 3"
nc tool-name-encoding src/shell/main.jsx 's/\/\$\{encodeURIComponent\(m\.tool\)\}/\/\$\{m.tool\}/' tests/isolation.spec.mjs "DoD 3"
nc sandbox-popups src/shell/main.jsx 's/"allow-scripts allow-same-origin"\)/"allow-scripts allow-same-origin allow-popups")/' tests/isolation.spec.mjs "DoD 3"
nc sandbox-top-navigation src/shell/main.jsx 's/"allow-scripts allow-same-origin"\)/"allow-scripts allow-same-origin allow-top-navigation")/' tests/isolation.spec.mjs "DoD 3"
# the comments guard is an absence (the shell has no path from the artifact port to the comments room): the control adds one
nc comments-path src/shell/main.jsx 's/(  const handle = async \(m\) => \{\n)/$1    if (m?.kind === "comments.send") return comments_room.send(m.msg);\n/' tests/isolation.spec.mjs "DoD 3"
nc owner-args-pinned src/worker/index.ts 's/if \(tool\.binding === "owner" && Object\.keys\(args \?\? \{\}\)\.length > 0\)/if (false)/' tests/isolation.spec.mjs "DoD 3"
nc rate-cap src/worker/room.js 's/else if \(\+\+r\.n > RATE_MAX\)/else if (++r.n > Infinity)/' tests/room.spec.mjs "rate"
# pre-Funnel review: without the cap a 200 MB body is buffered again (celld ran out of heap)
nc body-cap src/worker/body.ts 's/export const MAX_BODY_BYTES = 8 \* 1024 \* 1024;/export const MAX_BODY_BYTES = Infinity;/' tests/review.spec.mjs "B1 body cap"
# Codex · 2026-12-14T17:47Z. Counting only UTF-16 code units misses oversized non-ASCII frames.
nc size-cap src/worker/room.js 's/ \|\| utf8\(message\) > MAX_MESSAGE_BYTES//' tests/room.spec.mjs "message size"
nc link-token src/worker/platform.ts 's/const linkOk = a\.sharing === "link" && !!a\.link_token && k === a\.link_token;/const linkOk = a.sharing === "link";/' tests/identity.spec.mjs "sharing:"
# (readContent also accepts the version guests see; the guard is the whole if)
nc current-version-cap src/worker/platform.ts 's/    if \(a\.current_version !== Number\(version\) && this\.#approvedVersion\(artifact\) !== Number\(version\)\) return null;[^\n]*\n//' tests/identity.spec.mjs "sharing:"
nc canonical-cap src/worker/platform.ts 's/    try \{ if \(b64u\(fromB64u\(sig\)\) !== sig\) return null; \} catch \{ return null; \}\n//' tests/identity.spec.mjs "sharing:"
nc invite-single-use src/worker/platform.ts 's/if \(i\.used_by\) throw/if (false) throw/' tests/identity.spec.mjs "guest registers"
# authoring loop: the comments gate and rules, and the MCP endpoint's identity
nc gate-filter src/worker/comments.js 's/\.filter\(\(t\) => \(t\.from === "owner" && t\.forPi\) \|\| t\.forwarded \|\| \(t\.deleted && t\.forwardSeq !== undefined\)\)/.filter(() => true)/' tests/loop.spec.mjs "DoD 7"  # pattern refreshed 2026-12-07: it no longer applied since forPi; again 2026-12-08: the deleted clause (X10)
nc gate-for-pi src/worker/comments.js 's/\(t\.from === "owner" && t\.forPi\)/t.from === "owner"/' tests/pins.spec.mjs "pin agent toggle"  # the owner's "Send to agent" box
nc gate-socket src/worker/room.js 's/from === "agent" \? agentItems\(all\) : peopleView\(all\)/from === "agent" ? all : peopleView(all)/' tests/loop.spec.mjs "DoD 7"  # refreshed
nc gate-on-append src/worker/room.js 's/session\.from === "agent" \? agentFrame : JSON\.stringify\(stored\)/JSON.stringify(stored)/' tests/loop.spec.mjs "DoD 7"
nc comment-rules src/worker/room.js 's/if \(kind === "comments"\) msg = checkComment/if (false) msg = checkComment/' tests/loop.spec.mjs "DoD 7"
nc forward-owner-only src/worker/comments.js 's/      if \(by !== "owner"\) refuse\("only the owner forwards comments to pi"\);\n//' tests/loop.spec.mjs "DoD 7"
nc pi-sees-only-its-threads src/worker/comments.js 's/      if \(!t\) refuse\(by === "agent"[^\n]*\n//' tests/loop.spec.mjs "DoD 7"
# people reply and resolve, markers (for lead 99633fab)
nc people-rights src/worker/comments.js 's/ : all\.get\(msg\.comment\);/ : null;/' tests/threads.spec.mjs "people reply"
nc people-known-thread src/worker/comments.js 's/ : all\.get\(msg\.comment\);/ : all.get(msg.comment) ?? {};/' tests/threads.spec.mjs "people reply"
nc resolve-once src/worker/comments.js 's/        if \(messages\.some\(\(m\) => m\.type === "resolve" && m\.comment === msg\.comment\)\) return null;[^\n]*\n//' tests/threads.spec.mjs "people reply"
nc gate-guest-replies src/worker/comments.js 's/const rs = replies\.filter\(\(r\) => r\.from === "agent" \|\| \(r\.from === "owner" && r\.forPi\) \|\| r\.forwarded\)/const rs = replies.filter(() => true)/' tests/threads.spec.mjs "people reply"
# replies to pi (lead 99633fab, 2026-12-07)
nc reply-held-from-pi src/worker/comments.js 's/\(r\.from === "owner" && r\.forPi\) \|\| r\.forwarded/r.from === "owner" || r.forwarded/' tests/threads.spec.mjs "replies to pi"
nc reply-is-new-work src/worker/comments.js 's/seq: Math\.max\(openedSeq, \.\.\.rs\.filter\(\(r\) => r\.from !== "agent"\)\.map\(\(r\) => r\.seq\), /seq: Math.max(openedSeq, /' tests/threads.spec.mjs "replies to pi"  # refreshed
nc reply-forward-needs-thread src/worker/comments.js 's/        if \(!piHas\(msg\.comment\)\) refuse\([^\n]*\n//' tests/threads.spec.mjs "replies to pi"  # refreshed
nc reply-forward-once src/worker/comments.js 's/        if \(allThreads\(messages\)\.find\(\(t\) => t\.id === msg\.comment\)\?\.replies\.find\(\(x\) => x\.id === msg\.reply\)\?\.forwarded\) refuse\("already forwarded"\);\n//' tests/threads.spec.mjs "replies to pi"  # refreshed
nc reply-forpi-owner-only src/worker/comments.js 's/      if \(msg\.forPi !== undefined && \(by !== "owner" \|\| typeof msg\.forPi !== "boolean"\)\) refuse\("forPi is the owner'"'"'s boolean"\);\n(      return \{ type: "reply")/$1/' tests/threads.spec.mjs "replies to pi"
nc reply-box-hands-thread src/shell/main.jsx 's/forward: toPi && !forPi\(\)\.has\(id\) \? id : null/forward: null/' tests/threads.spec.mjs "replies to pi"
nc locate-needs-mode src/shell/main.jsx 's/if \(!modeOn \|\| !port\) return;/if (!port) return;/' tests/threads.spec.mjs "markers"
nc located-asked-only src/shell/main.jsx 's/ \|\| !asked\.has\(p\.id\) \|\| / || /' tests/threads.spec.mjs "strictly"
nc located-once-per-id src/shell/main.jsx 's/ \|\| seen\.has\(p\.id\)\) \{/) {/' tests/threads.spec.mjs "strictly"
nc located-exact-keys src/shell/main.jsx 's/if \(!\(keys\(p, \["id", "x", "y"\]\) \|\| \(keys\(p, \["id", "x", "y", "span"\]\) && spanOk\(p\.span\)\) \|\| \(keys\(p, \["id", "x", "y", "region"\]\) && rectOk\(p\.region, true\)\)\) \|\| /if (/' tests/threads.spec.mjs "strictly"
nc located-numbers src/shell/main.jsx 's/ \|\| !\[p\.x, p\.y\]\.every\(\(v\) => typeof v === "number" && Number\.isFinite\(v\)\)\) \{/) {/' tests/threads.spec.mjs "strictly"
nc located-needs-mode src/shell/main.jsx 's/    if \(!modeOn\) return console\.warn\("comment\.located dropped: comment mode is off"\);\n//' tests/threads.spec.mjs "strictly"
# text-range and region comments, shell side (chunk 3)
nc pick-selection src/shell/main.jsx 's/ if \(on\) port\?\.postMessage\(\{ kind: "comment\.pickSelection" \}\);//' tests/threads.spec.mjs "strictly"
nc box-needs-mode src/shell/main.jsx 's/    if \(!modeOn\) return console\.warn\("comment\.box dropped: comment mode is off"\);\n//' tests/threads.spec.mjs "strictly"
nc box-exact src/shell/main.jsx 's/if \(!exact\(m\.box, \["rect", "corner"\]\) \|\| !rectOk\(m\.box\.rect, false\) \|\| !CORNERS\.includes\(m\.box\.corner\)\)/if (!m.box || !m.box.rect)/' tests/threads.spec.mjs "strictly"
nc span-strict src/shell/main.jsx 's/const spanOk = \(s\) => /const spanOk = (s) => true || /' tests/threads.spec.mjs "strictly"
nc pi-quote src/worker/comments.js 's/          \.\.\.\(anchor\.span\?\.quote \? \{ quote: anchor\.span\.quote \} : \{\}\),\n//' tests/anchors-room.spec.mjs "span and region"
nc pi-region src/worker/comments.js 's/\.\.\.\(anchor\.region \? \{ region:/...(false ? { region:/' tests/anchors-room.spec.mjs "span and region"
nc agent-pref-stored src/shell/main.jsx 's/createSignal\(localStorage\.getItem\(AGENT_KEY\) !== "false"\)/createSignal(true)/' tests/pins.spec.mjs "remembers the last choice"
nc agent-pref-follows src/shell/main.jsx 's/ setAgentDefault\(agentBox\.checked\); \}/ }/' tests/pins.spec.mjs "remembers the last choice"
# chunk 3 against the real SDK: each piece of the shell's drawing and composer
nc pin-quote src/shell/main.jsx 's/<Show when=\{pinned\(\)\.anchor\.span\?\.quote\}>/<Show when={false}>/' tests/threads.spec.mjs "text ranges and regions"
nc region-location src/shell/main.jsx 's/pinned\(\)\.anchor\.region \? "Selected area" : //' tests/threads.spec.mjs "text ranges and regions"
nc live-box-drawn src/shell/main.jsx 's/    setLiveBox\(\{ \.\.\.m\.box\.rect, corner: m\.box\.corner \}\);/    ;/' tests/threads.spec.mjs "text ranges and regions"
nc span-highlight src/shell/main.jsx 's/const rects = p\.span \? p\.span\.rects\.map\(\(r\) => \(\{ \.\.\.r \}\)\) : \[\]/const rects = []/' tests/threads.spec.mjs "text ranges and regions"
nc span-marker-at-quote src/shell/main.jsx 's/const \[x, y\] = last \? \[last\.left \+ last\.width, last\.top\] : \[p\.x, p\.y\];/const [x, y] = [p.x, p.y];/' tests/threads.spec.mjs "text ranges and regions"
# small round: the draft's highlight, Escape closes the composer
nc draft-highlight src/shell/main.jsx 's/    if \(draftAnchor\) anchors\.push\(\{ id: DRAFT, anchor: draftAnchor \}\);\n//' tests/threads.spec.mjs "text ranges and regions"
nc pin-escape src/shell/main.jsx 's/onKeyDown=\{\(e\) => e\.key === "Escape" && closePin\(\)\}/onKeyDown={() => {}}/' tests/pins.spec.mjs "remembers the last choice"
nc pin-field-plain src/shell/shell.css 's/\.pin textarea:focus, \.pin textarea:focus-visible \{ outline: none; \}//' tests/pins.spec.mjs "comment pins"
# composer details like Claude's
nc quote-bar-grey src/shell/shell.css 's/border-left: 3px solid #c9c5bc;/border-left: 3px solid #f2c94c;/' tests/threads.spec.mjs "text ranges and regions"
nc card-focus-frame src/shell/shell.css 's/\.pin:focus-within \{ border-color: #2563eb; \}//' tests/pins.spec.mjs "comment pins"
# review findings 4 and 5 (finding 3 is in the bridge, outside src/: its control is run by hand)
nc draft-survives-resolve src/shell/main.jsx 's/keyed=\{\(t\) => t\.id\}>\{Thread\}<\/For><\/ul>/keyed={(t) => t.id + t.resolved}>{Thread}<\/For><\/ul>/' tests/threads.spec.mjs "finding 4"
nc max-text-fields src/shell/main.jsx 's/data-testid="thread-reply-input" maxLength=\{MAX_TEXT\}/data-testid="thread-reply-input"/' tests/threads.spec.mjs "finding 5"
nc refused-write-shown src/shell/main.jsx 's/      if \(!\[4003, 4008, 4009\]\.includes\(e\.code\)\) return;/      return;/' tests/threads.spec.mjs "finding 5"
nc saved-highlight-open-only src/shell/main.jsx 's/<For each=\{markers\(\)\.filter\(\(p\) => p\.id === highlight\(\)\)\} keyed/<For each={markers()} keyed/' tests/threads.spec.mjs "text ranges and regions"
# saved region boxes, region label, marker preview
nc saved-region-box src/shell/main.jsx 's/<Show when=\{p\(\)\.box\}>/<Show when={false}>/' tests/threads.spec.mjs "text ranges and regions"
nc located-region-strict src/shell/main.jsx 's/\(keys\(p, \["id", "x", "y", "region"\]\) && rectOk\(p\.region, true\)\)/keys(p, ["id", "x", "y", "region"])/' tests/threads.spec.mjs "strictly"
nc region-label src/shell/main.jsx 's/<Show when=\{pinned\(\)\.anchor\.region && pinned\(\)\.anchor\.label\}>/<Show when={false}>/' tests/threads.spec.mjs "text ranges and regions"
nc marker-preview src/shell/main.jsx 's/ onMouseEnter=\{\(\) => setHovered\(p\(\)\.id\)\}//' tests/threads.spec.mjs "text ranges and regions"
# second review M1-M3 (M4 is in the bridge, outside src/: its control is run by hand)
nc one-submission src/shell/main.jsx 's/    if \(subs\.has\(key\)\) return; \/\/ one in flight per composer\n//' tests/threads.spec.mjs "review 2 M1-M3"
nc history-reconciles src/shell/main.jsx 's/      else if \(history && sub\.gen !== null && gen > sub\.gen\)/      else if (false)/' tests/threads.spec.mjs "review 2 M1-M3"
nc forward-outcome src/shell/main.jsx 's/if \(sub\.stored && \(!sub\.forward \|\| sub\.forwarded\)\) finish/if (sub.stored) finish/' tests/threads.spec.mjs "review 2 M1-M3"
nc room-error-shown src/shell/main.jsx 's/      if \(!claimed\) setRoomError\(`Not done: \$\{why\}`\);/      ;/' tests/threads.spec.mjs "review 2 M1-M3"
# the thread card at the marker (as in Claude): one control, the card is the tested panel row
nc card-from-marker src/shell/main.jsx 's/  const openThread = \(id\) => setHighlight\(id\);/  const openThread = () => {};/' tests/threads.spec.mjs "markers with"
# dictation through AssemblyAI (DECISIONS C10; replaces the speech recognition's control of).
nc dictation-into-field src/shell/main.jsx 's/if \(said\.length <= room\) \{ el\.value \+= sep \+ said; return; \}/if (said.length <= room) return;/' tests/dictation.spec.mjs "dictation through AssemblyAI"
nc dictation-upstream-error src/shell/main.jsx 's/        if \(!r\.ok\) throw new Error\(data\?\.error \?\? `HTTP \$\{r\.status\}`\);\n//' tests/dictation.spec.mjs "dictation through AssemblyAI"  # the service's error reaches the field (the Worker's mapping: transcriber-upstream-error)
nc dictation-who src/worker/index.ts 's/if \(!acc\.comment \|\| v\.kind === "agent"\)/if (v.kind === "agent")/' tests/dictation.spec.mjs "dictation: who may"
nc dictation-not-agent src/worker/index.ts 's/if \(!acc\.comment \|\| v\.kind === "agent"\)/if (!acc.comment)/' tests/dictation.spec.mjs "dictation: who may"
# pluggable transcription (DECISIONS C10): the kit's guards in src/worker/transcribers.ts; the Worker's gate
# in fetch() is shown by hand (with its control), and a stack with TRANSCRIBER=none
nc transcriber-check src/worker/transcribers.ts 's/  if \(missing\.length\) return \{ problems:[^\n]*\n//' tests/transcribers.spec.mjs "the gate's check"
nc transcriber-none-off src/worker/transcribers.ts 's/transcribe: async \(\) => \{ throw new UserError\(404, "dictation is off"\); \}/transcribe: async () => ({ text: "" })/' tests/transcribers.spec.mjs "the gate's check"
nc transcriber-upstream-error src/worker/transcribers.ts 's/  if \(!r\.ok\) \{/  if (false) {/' tests/transcribers.spec.mjs "transcriber assemblyai-dictation upstream 401"
nc openai-upstream-error src/worker/transcribers.ts 's/\[body\?\.error\?\.message, body\?\.detail/[body?.detail/' tests/transcribers.spec.mjs "transcriber openai-compatible upstream 401"
nc openai-key-optional src/worker/transcribers.ts 's/\} : \{\};/} : { authorization: "Bearer " };/' tests/transcribers.spec.mjs "transcriber openai-compatible \(no key\) success"
nc dictation-off-no-mic src/shell/main.jsx 's/const canRecord = !!\(boot\.dictation && /const canRecord = !!(/' tests/dictation-off.spec.mjs "dictation off"
nc transcriber-no-text src/worker/transcribers.ts 's/if \(typeof text !== "string"\) throw fail/if (false) throw fail/' tests/transcribers.spec.mjs "transcriber openai-compatible an answer without text"
nc assemblyai-abort src/worker/transcribers.ts 's/authorization: settings\.ASSEMBLYAI_API_KEY \}, body: form, signal \}/authorization: settings.ASSEMBLYAI_API_KEY }, body: form }/' tests/transcribers.spec.mjs "transcriber assemblyai-dictation an answer stalled before its headers"
nc openai-abort src/worker/transcribers.ts 's/\{ headers, body: form, signal \}/{ headers, body: form }/' tests/transcribers.spec.mjs "transcriber openai-compatible an answer stalled before its headers"
nc openai-file-name src/worker/transcribers.ts 's/form\.append\("file", audio, `clip\.\$\{[^`]*\}`\);/form.append("file", audio, "clip");/' tests/transcribers.spec.mjs "transcriber openai-compatible success"
# review astra (DECISIONS C10): one control per fix; L1 (off before the upload) and L4 (the client's hard
# limit) by hand, since their tests need a stack with another configuration:, astra-l4-client-limit.log.
nc astra-h1-provider-text src/worker/transcribers.ts 's/throw fail\(`\$\{service\} answered \$\{r\.status\}`,/throw fail(`\${service} answered \${r.status}: \${msg}`,/' tests/transcribers.spec.mjs "transcriber assemblyai-dictation upstream 401"
nc astra-n1-redact-before-cut src/worker/transcribers.ts 's/secrets\.reduce\(\(t, k\) => t\.split\(k\)\.join\("\[key\]"\), msg\)\.replace\(\/\\s\+\/g, " "\)\.slice\(0, 300\)/secrets.reduce((t, k) => t.split(k).join("[key]"), msg.slice(0, 300)).replace(\/\\s+\/g, " ")/' tests/transcribers.spec.mjs "transcriber assemblyai-dictation an error message with the key across"
nc astra-n1-no-raw-body src/worker/transcribers.ts 's/\.find\(\(m\) => typeof m === "string"\);/.find((m) => typeof m === "string") ?? await answer.text();/' tests/transcribers.spec.mjs "transcriber openai-compatible a non-JSON error body"
nc astra-n1-no-text-excerpt src/worker/transcribers.ts 's/`\$\{size\}, no text`/`\${size}, no text in \${await answer.text()}`/' tests/transcribers.spec.mjs "transcriber openai-compatible an answer without text"
# Codex 01a274f1 · 2026-12-14T17:58:43Z. Detect explicit stream cancellation separately from workerd request teardown.
nc astra-n2-cancel src/worker/body.ts 's/\{ await req\.body\?\.cancel\(\); throw tooLarge\(\); \}/throw tooLarge();/' tests/transcribers.spec.mjs "review astra N2"
nc astra-l5-inventory src/worker/transcribers.ts 's/const names = TRANSCRIBERS\.map\(\(t\) => t\.name\)\.join\(", "\);/const names = "none, assemblyai-dictation, openai-compatible";/' tests/transcribers.spec.mjs "the gate's check"
nc astra-h1-success-key src/worker/transcribers.ts 's/  if \(secrets\.some\(\(k\) => text\.includes\(k\)\)\) throw[^\n]*\n//' tests/transcribers.spec.mjs "transcriber assemblyai-dictation a success whose text is the key"
nc astra-h1-selector src/worker/transcribers.ts 's/\[`TRANSCRIBER is not one of \$\{names\}`\]/[`TRANSCRIBER=\${env.TRANSCRIBER} is not one of \${names}`]/' tests/transcribers.spec.mjs "the gate's check"
nc astra-h2-answer-limit src/worker/transcribers.ts 's/readBody\(r, MAX_ANSWER_BYTES\)/readBody(r, Infinity)/' tests/transcribers.spec.mjs "transcriber openai-compatible an answer over 256 KB \(a success without Content-Length\)"
nc astra-m1-redirect src/worker/transcribers.ts 's/, redirect: "error" \}/ }/' tests/transcribers.spec.mjs "transcriber assemblyai-dictation a redirect"
nc astra-m1-redirect-workerd src/worker/transcribers.ts 's/, redirect: "error" \}/ }/' tests/dictation.spec.mjs "through the Worker"
nc astra-m2-asked-again src/worker/index.ts 's/      const stillRefused = await may\(await identify\(req, env\)\);\n      if \(stillRefused\) return stillRefused;\n//' tests/dictation.spec.mjs "review astra M2"
nc astra-m3-broken-answer src/worker/transcribers.ts 's/\n(    answer = await readBody[^\n]*)(\n  \} catch \(e: any\) \{\n.*?\n  \}\n)/$2$1\n/s' tests/transcribers.spec.mjs "transcriber openai-compatible an answer that breaks off"
nc astra-m4-start src/shell/main.jsx 's/try \{ cur\.recorder\.start\(1000\); \} catch \(e\) \{ return fail\(e\.message \|\| e\.name\); \}/cur.recorder.start(1000);/' tests/dictation.spec.mjs "recorder that throws"
nc astra-m4-constructor src/shell/main.jsx 's/try \{ cur\.recorder = new MediaRecorder\(cur\.stream, \{ audioBitsPerSecond: 32_000 \}\); \} catch \(e\) \{ return fail\(e\.message \|\| e\.name\); \}/cur.recorder = new MediaRecorder(cur.stream, { audioBitsPerSecond: 32_000 });/' tests/dictation.spec.mjs "recorder that throws"
nc astra-m4-onerror src/shell/main.jsx 's/    cur\.recorder\.onerror = [^\n]*\n//' tests/dictation.spec.mjs "recorder that throws"
nc astra-m5-mic-off src/shell/main.jsx 's/ \|\| !!props\.sending\?\.\(\)\}/}/' tests/dictation.spec.mjs "review astra M5"
nc astra-l2-reply-text src/shell/main.jsx 's/        if \(typeof data\?\.text !== "string"\) throw[^\n]*\n//' tests/dictation.spec.mjs "review astra L2"
nc astra-l3-audio-only src/worker/index.ts 's/      if \(!type\) return json\(\{ error: "the clip must be audio[^\n]*\n//' tests/dictation.spec.mjs "dictation: who may"
nc dictation-cap src/worker/index.ts 's/await readBody\(req, MAX_DICTATION_BYTES, type\)/await readBody(req, Infinity, type)/' tests/dictation.spec.mjs "dictation: who may"
# the thread menu: one control per action; the pi notices are in the bridge (outside src/), by hand:
nc edit-author-only src/worker/comments.js 's/      if \(target\.from !== from\) refuse\("only its author edits a comment or reply"\);\n//' tests/threads.spec.mjs "thread menu: Edit"
nc move-by-pick src/shell/main.jsx 's/, \.\.\.\(move !== null \? \{ move \} : \{\}\) \}\);/ });/' tests/threads.spec.mjs "thread menu: Edit"
nc delete-applied src/worker/comments.js 's/return allThreads\(messages\)\.filter\(\(t\) => !t\.deleted\);/return allThreads(messages);/' tests/threads.spec.mjs "thread menu: Edit"
# review 3, the shell's findings: one control each
nc r3-h2-dictation-ends src/shell/main.jsx 's/const stopDictation = \(key\) => \{ if \(rec && \(key === undefined \|\| rec\.key === key\)\) endDictation\(false\); \};/const stopDictation = () => {};/' tests/dictation.spec.mjs "review 3 H2"  # moved to dictation.spec
nc r3-m1-move-confirmed src/shell/main.jsx 's/    const move = moving\(\);\n/    if (moving() !== null) { comments_room.send({ type: "edit", comment: moving(), anchor }); setMoving(null); return; }\n    const move = moving();\n/' tests/threads.spec.mjs "review 3 M1"
nc r3-m2-edit-states src/shell/main.jsx 's/<Show when=\{rid && editing\(\) === mineKey\}/<Show when={editing() === (rid && mineKey)}/' tests/threads.spec.mjs "review 3 M2"
nc r3-m3-close-on-echo src/shell/main.jsx 's/\{ done: \(\) => setEditing\(null\), failed: setEditError, partial: setEditError \}\);/{ done: () => setEditing(null), failed: setEditError, partial: setEditError }); setEditing(null);/' tests/threads.spec.mjs "review 3 M3"
nc r3-m4-card-mounted src/shell/main.jsx 's/commentMode\(\) \? markers\(\)\.filter\(\(p\) => p\.id === highlight\(\)\)/commentMode() ? markers().filter((p) => p.inView && p.id === highlight())/' tests/threads.spec.mjs "review 3 M4"
nc r3-l1-dictation-limit src/shell/main.jsx 's/if \(said\.length <= room\)/if (true)/' tests/dictation.spec.mjs "review 3 L1"  # moved to dictation.spec
# review 4, the shell's findings: one control each
nc r4-m1-echo-after src/shell/main.jsx 's/m\.type === "edit" && m\.seq > after && /m.type === "edit" && /' tests/threads.spec.mjs "review 4 M1"
nc r4-m2-not-confirmed src/shell/main.jsx 's/"Not confirmed: it may not have been stored, or someone deleted it\. Check before sending again\."/"Not sent: the connection dropped; send it again"/' tests/threads.spec.mjs "review 4 M1"
nc r4-l1-finishing-bound src/shell/main.jsx 's/const stopDictation = \(key\) => \{ if \(rec && \(key/const stopDictation = (key) => { if (rec \&\& !rec.finishing \&\& (key/' tests/dictation.spec.mjs "review 4 L1"  # the recorder engine, dictation.spec
nc mcp-agent-only src/worker/index.ts 's/need\("agent"\); return mcp/need("agent", "owner"); return mcp/' tests/loop.spec.mjs "DoD 7"
# chunk 3 (tools)
nc read-only-hint src/worker/tools.ts 's/if \(listed\.annotations\?\.readOnlyHint !== true\) return/if (false) return/' tests/tools.spec.mjs "use case A"
nc approval-served-version src/worker/platform.ts 's/const version = owner \? a\.current_version as number : this\.#approvedVersion\(name\);/const version = a.current_version as number;/' tests/tools.spec.mjs "use case A"
nc consent-server-side src/worker/index.ts 's/if \(tool\.binding === "viewer" && !\(await platform\.hasConsent\(/if (false \&\& !(await platform.hasConsent(/' tests/tools.spec.mjs "use case B"
nc callback-subject src/worker/platform.ts 's/    if \(row\.subject !== subject\) throw new UserError\(403, "this connection was started by someone else"\);\n//' tests/tools.spec.mjs "use case B"
nc token-encryption src/worker/platform.ts 's/await unseal\(this\.env, row\.data, aad\)/JSON.parse(new TextDecoder().decode(row.data))/ && s/await seal\(this\.env, st, aad\)/new TextEncoder().encode(JSON.stringify(st))/' tests/tools.spec.mjs "use case B"
nc egress-allowlist src/worker/tools.ts 's/if \(!server\.origins\.includes\(url\.origin\)\) \{/if (false) {/' tests/tools.spec.mjs "egress"
# integration: the tool rule (invited guests keep tools on a link page) and DoD 6 (personal or shared)
nc tools-keep-on-link src/worker/platform.ts 's/const write = owner \|\| \(granted && a\.sharing !== "private"\);/const write = owner || (granted \&\& a.sharing === "invited");/' tests/tools.spec.mjs "use case A"  # the old invited-only viewerTools rule
nc personal-no-room-writes src/worker/index.ts 's/acc\.roomWrite && !personal\(acc\.manifest\) : acc\.write;/acc.roomWrite : acc.write;/' tests/tools.spec.mjs "personal or shared"
nc version-closes-sockets src/worker/room.js 's/  versionChanged\(\) \{ for \(const ws of this\.#peers\.keys\(\)\) this\.#close\(ws, 4012, "version changed"\); \}/  versionChanged() {}/' tests/tools.spec.mjs "personal or shared"
# R11 "link visitors may write to the room": one per new guard
nc link-write-owner-only src/worker/index.ts 's/    need\("owner"\);\n(    \/\/ the approval gate)/$1/' tests/review.spec.mjs "R11 switch"  # the agent could flip it
nc link-write-needs-link src/worker/platform.ts 's/    if \(on && a\.sharing !== "link"\) throw[^\n]*\n//' tests/review.spec.mjs "R11 switch"
nc link-write-reset src/worker/platform.ts 's/const linkWrite = mode === "link" && a\.link_write === 1;/const linkWrite = a.link_write === 1;/' tests/review.spec.mjs "R11 switch"
nc link-write-gate src/worker/platform.ts 's/roomWrite: write \|\| \(linkOk && a\.link_write === 1\),/roomWrite: write || linkOk,/' tests/review.spec.mjs "R11 link visitors write"
nc link-write-off-closes src/worker/platform.ts 's/(this\.event\("link-write"[^\n]*\n)    await this\.env\.ROOM\.getByName\("app:" \+ name\)\.versionChanged\(\);\n/$1/' tests/review.spec.mjs "R11 link visitors write"
nc sharing-closes-sockets src/worker/platform.ts 's/(write right \(R11[^\n]*\n)    await this\.env\.ROOM\.getByName\("app:" \+ name\)\.versionChanged\(\);\n/$1/' tests/review.spec.mjs "R11 link visitors write"
nc visitor-from-hash src/worker/index.ts 's/b64u\(await sha\(c\)\)\.slice\(0, 22\)/c/' tests/review.spec.mjs "R11 link visitors write"  # from = the cookie itself
nc visitor-cookie-only-when-on src/worker/index.ts 's/!acc\.write && acc\.roomWrite && !VISITOR_RE/!acc.write \&\& !VISITOR_RE/' tests/review.spec.mjs "R11 link visitors write"
nc visitor-personal src/worker/index.ts 's/acc\.roomWrite && !personal\(acc\.manifest\) : acc\.write;/acc.roomWrite : acc.write;/' tests/review.spec.mjs "R11 link visitors write"
# review 2 access boundaries (DECISIONS X1-X2): one per fix piece; tests/access.spec.mjs
nc sharing-closes-comments src/worker/platform.ts 's/    await this\.env\.ROOM\.getByName\("comments:" \+ name\)\.versionChanged\(\);\n//' tests/access.spec.mjs "H1:"
nc tool-result-stale-dropped src/shell/main.jsx 's/      if \(!shown\(\)\) return console\.warn\("tools\.result for a frame no longer shown: dropped"\);\n//' tests/access.spec.mjs "H2: tool results"
nc tool-call-stale-not-started src/shell/main.jsx 's/        if \(!shown\(\)\) return console\.warn\("tools\.call from a frame no longer shown: not started"\);\n//' tests/access.spec.mjs "H2: a consent"
nc consent-answer-own-version src/shell/main.jsx 's/answered = decide;/answered = (y) => decide(y);/' tests/access.spec.mjs "H2: a consent"
nc consent-dialog-own-version src/shell/main.jsx 's/if \(version\(\) === asked\) setConsent/setConsent/' tests/access.spec.mjs "H2: a consent"
# review 3 (DECISIONS X4-X8). The bridge's pieces are outside src/ (this script restores only
# src/): their mutations are in/
nc guest-edit-clears-forward src/worker/comments.js 's/const unforward = \(x, m\) => \{ if \(m\.from !== "owner"\) x\.forwarded = false; \};/const unforward = () => {};/' tests/gate.spec.mjs "H1:"  # refreshed 2026-12-08: forwardSeq stays since X10
nc reforward-after-clear src/worker/comments.js 's/if \(allThreads\(messages\)\.find\(\(t\) => t\.id === msg\.comment\)\?\.forwarded\) refuse/if (messages.some((m) => m.type === "forward" \&\& m.comment === msg.comment \&\& m.reply === undefined)) refuse/' tests/gate.spec.mjs "H1:"
nc reply-reforward-after-clear src/worker/comments.js 's/if \(allThreads\(messages\)\.find\(\(t\) => t\.id === msg\.comment\)\?\.replies\.find\(\(x\) => x\.id === msg\.reply\)\?\.forwarded\) refuse/if (messages.some((m) => m.type === "forward" \&\& m.reply === msg.reply)) refuse/' tests/gate.spec.mjs "H1:"
nc one-change-per-target src/worker/comments.js 's/latest\.set\(c\.kind === "reply" \? `reply:\$\{c\.reply\}` : c\.kind, /latest.set(latest.size, /' tests/gate.spec.mjs "H1:"
nc id-unique-whole-log src/worker/comments.js 's/used\.has\(msg\.id\)/all.has(msg.id)/' tests/gate.spec.mjs "M5 and M6"
nc people-view-no-deleted src/worker/room.js 's/from === "agent" \? agentItems\(all\) : peopleView\(all\)/from === "agent" ? agentItems(all) : all/' tests/gate.spec.mjs "M5 and M6"
nc people-view-drops-delete src/worker/comments.js 's/return messages\.filter\(\(m\) => !gone\.has/return messages.filter((m) => m.type === "delete" || !gone.has/' tests/gate.spec.mjs "M5 and M6"
# review 4 (DECISIONS X9-X10; X11's piece is in the bridge, outside src/:/)
nc forward-seen src/worker/comments.js 's/if \(msg\.seen !== now\) refuse\(/if (false) refuse(/' tests/gate.spec.mjs "review 4 H1"
nc deleted-thread-pi-had src/worker/comments.js 's/ \|\| \(t\.deleted && t\.forwardSeq !== undefined\)\)/)/' tests/gate.spec.mjs "review 4 M3"
# review 5 (DECISIONS X12; findings 1 and 3 are in the bridge, outside src/:/)
nc forward-after-reply src/shell/main.jsx 's/ && sub\.stored && m\.seq > sub\.storedSeq\) sub\.forwarded = true;/) sub.forwarded = true;/' tests/gate.spec.mjs "review 5 finding 2"
scripts/dev.sh stop && rm -rf "$controls" && scripts/dev.sh >/dev/null || exit 1
echo "restored: clean build running"
exit $FAILS
