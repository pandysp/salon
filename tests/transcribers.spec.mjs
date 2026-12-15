// The transcription services of src/worker/transcribers.ts
// (DECISIONS C10, option 1): the one shared kit every real entry passes, run in Node against the fake (tests/support/fake-transcription.mjs,
// the only mock), with no stack and no browser; and the configuration check behind the Worker's gate. Review astra (same day): what a
// caller sees never holds a provider's text or the key (H1; the configured keys are the non-secret sentinels), answers are cut at
// 256 KB (H2), no redirects (M1), an answer that stalls or breaks off after its headers is the service's 502 (M3), exact file names (L3).
// Add a service: README, "Dictation" (one transcriberCases(...) line below is step 4).
import http from "node:http";
import { test, expect } from "@playwright/test";
import { CONFIG } from "./support/env.mjs";
import { startFakeTranscription } from "./support/fake-transcription.mjs";
import { readBody } from "../src/worker/body.ts";
import { TRANSCRIBERS, transcriber, dictationOn, audioType, MAX_ANSWER_BYTES } from "../src/worker/transcribers.ts";

let fake;
test.beforeAll(async () => { fake = await startFakeTranscription(); });
test.afterAll(async () => { await fake?.close(); });
test.beforeEach(() => fake.reset());

// Codex 01a274f1 · 2026-12-14T17:58:43Z. Workerd closes the upstream connection at request teardown
// even if the body is untouched. Check the stream itself here and keep the HTTP check in dictation.spec.
test("review astra N2: cancel an oversized answer before refusing it, without reading it", async () => {
  const events = [];
  const body = new ReadableStream({
    pull(controller) { events.push("read"); controller.close(); },
    async cancel() {
      await new Promise((resolve) => setImmediate(resolve));
      events.push("cancelled");
    },
  }, { highWaterMark: 0 }); // no speculative pull
  const answer = new Response(body, { headers: { "content-length": String(MAX_ANSWER_BYTES + 1) } });
  await expect(readBody(answer, MAX_ANSWER_BYTES)).rejects.toMatchObject({ status: 413 });
  expect(events).toEqual(["cancelled"]);
});

const clip = (type = "audio/webm;codecs=opus") => new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4])], { type });
// a failure is a UserError: a status and a message that names the service
const failure = async (p) => p.then((v) => ({ resolved: v }), (e) => ({ status: e.status, message: e.message }));
// what the Worker logs meanwhile (post() logs the detail, keys redacted)
const logged = async (f) => {
  const lines = [], log = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  try { return { result: await f(), log: lines.join("\n") }; } finally { console.log = log; }
};

// The kit: the request, its answer and every way it can fail. `ok(text)` and `error(status, message)` are the service's own answer shapes;
// `label` is how its messages name it; `key` is its configured secret (a non-secret test value, so a sentinel), or none for a keyless
// service: then the key cases are left out (re-check N3); `env` changes the configuration for this run.
function transcriberCases(name, { label, ok, error, authorization, key, env = {} }) {
  test.describe(`transcriber ${name}${key ? "" : " (no key)"}`, () => {
    const run = (signal = AbortSignal.timeout(90_000), type = "audio/webm;codecs=opus") => {
      const t = transcriber({ ...CONFIG, ...env, TRANSCRIBER: name });
      expect(t.problems).toBeUndefined();
      return t.entry.transcribe({ audio: clip(type), type, settings: t.settings, signal });
    };
    // the caller's view: the status and the message; the log has the name, status, size and at most the structured error message,
    // with the key as "[key]"; never a piece of the key, a raw body or a transcript (re-check N1)
    const fails = async (answer, message, { signal, inLog, notInLog = [] } = {}) => {
      fake.answer = answer;
      const { result, log } = await logged(() => failure(run(signal)));
      expect(result).toStrictEqual({ status: 502, message });
      if (key) expect(log, "a piece of the key").not.toContain(key.slice(0, 10));
      if (inLog) expect(log).toMatch(inLog);
      for (const n of notInLog) expect(log).not.toContain(n);
    };
    const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    test("success: the text, from a well-formed request; nothing logged", async () => {
      fake.answer = { status: 200, body: ok("Hello there.") };
      const { result, log } = await logged(() => run());
      expect(result).toStrictEqual({ text: "Hello there." });
      expect(log).toBe("");
      expect(fake.calls.map((c) => [c.authorization, c.problems])).toStrictEqual([[authorization, []]]); // the key as the service wants it
    });
    for (const status of [401, 429, 503]) {
      test(`upstream ${status}: a 502 with the service's status; the log has its structured message, the key as [key]`, () =>
        fails({ status, body: error(status, `Invalid API key ${key ?? "none"}`) }, `${label} answered ${status}`,
          { inLog: new RegExp(`^dictation: ${esc(label)}: ${status}, \\d+ bytes: Invalid API key ${key ? "\\[key\\]" : "none"}$`) }));
    }
    if (key) test("an error message with the key across the log's 300-character cut: redacted before the cut, no piece of it logged", () =>
      fails({ status: 401, body: error(401, "x".repeat(290) + key + " tail") }, `${label} answered 401`, { inLog: new RegExp(`: ${"x".repeat(290)}\\[key\\] tail$`) }));
    test("a non-JSON error body: status only; nothing of the body in the log", () =>
      fails({ status: 500, raw: `<html>proxy says ${key ?? "hello"}</html>` }, `${label} answered 500`, { notInLog: ["proxy", "<html>"] }));
    test("a malformed success: 'without text', nothing of the body in the log", () =>
      fails({ status: 200, raw: `<html>${key ?? "hello"}</html>` }, `${label} answered without text`, { inLog: /no text$/, notInLog: ["<html>"] }));
    if (key) test("a success whose text is the key: refused, the text not in the log", () =>
      fails({ status: 200, body: ok(`spoken ${key}`) }, `${label}'s answer contained its key; not shown`, { notInLog: ["spoken"] }));
    test("an answer stalled before its headers: 'did not answer in time'", async () => {
      const release = fake.hold();
      setTimeout(release, 2000); // a request that ignores the signal gets its answer here, and the case fails fast
      await fails(undefined, `${label} did not answer in time`, { signal: AbortSignal.timeout(200) });
    });
    test("an answer stalled after its headers: 'did not answer in time'", () =>
      fails({ status: 200, body: ok("x"), then: "stall" }, `${label} did not answer in time`, { signal: AbortSignal.timeout(300) }));
    test("an answer that breaks off after its headers: the service's 502", () =>
      fails({ status: 200, body: ok("x"), then: "close" }, `${label} could not be reached, or its answer broke off`));
    for (const [what, answer] of [["a success with Content-Length", {}], ["a success without Content-Length", { chunked: true }], ["an error without Content-Length", { chunked: true, status: 500 }]]) {
      test(`an answer over ${MAX_ANSWER_BYTES / 1024} KB (${what}): cut, a 502`, () =>
        fails({ status: 200, body: ok("x".repeat(MAX_ANSWER_BYTES + 1)), ...answer }, `${label}'s answer was over ${MAX_ANSWER_BYTES / 1024} KB`));
    }
    test("a redirect: not followed, so a second receiver gets nothing", async () => {
      const second = { calls: 0 };
      const srv = http.createServer((req, res) => { second.calls++; req.resume(); res.end("{}"); });
      await new Promise((r) => srv.listen(0, "127.0.0.1", r));
      try {
        fake.answer = { status: 307, body: {}, headers: { location: `http://127.0.0.1:${srv.address().port}/steal` } };
        const { result: f } = await logged(() => failure(run())); // the Worker's log line stays out of the test output
        expect(second.calls).toBe(0); // first: a followed redirect would have reached it (the control shows it does)
        expect(f).toStrictEqual({ status: 502, message: `${label} could not be reached, or its answer broke off` });
      } finally { srv.close(); }
    });
    test("an answer without text: 'without text', nothing of it in the log", () =>
      fails({ status: 200, body: { id: "secret transcript" } }, `${label} answered without text`, { notInLog: ["secret transcript"] }));
  });
}

// "Add a service" (review astra L5, re-check): a throwaway entry added to the table is picked up by the gate, the table's names and the whole
// kit, with its name written nowhere else (it borrows openai-compatible's request, so the fake's OpenAI route answers it)
const THROWAWAY = { ...TRANSCRIBERS.find((t) => t.name === "openai-compatible"), name: "throwaway-test-entry" };
TRANSCRIBERS.push(THROWAWAY);

transcriberCases("assemblyai-dictation", { label: "AssemblyAI", authorization: CONFIG.ASSEMBLYAI_API_KEY, key: CONFIG.ASSEMBLYAI_API_KEY,
  ok: (text) => ({ text: "verbatim words", llm_response: text }), error: (status, detail) => ({ status, title: "Error", detail }) });
const openai = { label: "the transcription service", ok: (text) => ({ text }), error: (status, message) => ({ error: { message, type: "invalid_request_error" } }) };
transcriberCases("openai-compatible", { ...openai, authorization: `Bearer ${CONFIG.TRANSCRIBE_API_KEY}`, key: CONFIG.TRANSCRIBE_API_KEY });
// keyless (a local server): no Authorization header, and the kit without its key cases (re-check N3)
transcriberCases("openai-compatible", { ...openai, authorization: null, env: { TRANSCRIBE_API_KEY: undefined } });
transcriberCases(THROWAWAY.name, { ...openai, authorization: `Bearer ${CONFIG.TRANSCRIBE_API_KEY}`, key: CONFIG.TRANSCRIBE_API_KEY }); // the whole kit (the lead's brief)

test("openai-compatible names the file after the clip's type: clip.webm, clip.mp4 (review astra L3)", async () => {
  const t = transcriber({ ...CONFIG, TRANSCRIBER: "openai-compatible" });
  for (const type of ["audio/webm;codecs=opus", "audio/mp4"]) await t.entry.transcribe({ audio: clip(type), type, settings: t.settings, signal: AbortSignal.timeout(90_000) });
  expect(fake.calls.map((c) => [c.fileName, c.audioType])).toStrictEqual([["clip.webm", "audio/webm;codecs=opus"], ["clip.mp4", "audio/mp4"]]);
});

// Every run of the kit above also checks response_format=json (the fake's rules)
test("openai-compatible asks for JSON always, and sends `language` only when TRANSCRIBE_LANGUAGE is set", async () => {
  for (const env of [{}, { TRANSCRIBE_LANGUAGE: "de" }]) {
    const t = transcriber({ ...CONFIG, ...env, TRANSCRIBER: "openai-compatible" });
    expect(await t.entry.transcribe({ audio: clip(), type: clip().type, settings: t.settings, signal: AbortSignal.timeout(90_000) })).toStrictEqual({ text: "Make the heading blue." });
  }
  expect(fake.calls.map((c) => [c.responseFormat, c.language, c.problems])).toStrictEqual([["json", null, []], ["json", "de", []]]);
});

test("the clip's media type: audio only, as sent (review astra L3)", () => {
  for (const ok of ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg; codecs=opus", "AUDIO/WAV"]) expect(audioType(ok), ok).toBe(ok);
  for (const bad of [null, "", "application/json", "audio/", "audio", "text/plain;x=audio/webm", "audio/webm\u0000", "video/webm"]) expect(audioType(bad), String(bad)).toBeNull();
});

test("the gate's check and the 'none' entry: TRANSCRIBER required and known (its value never repeated), its required settings set; none = no microphone, 404", async () => {
  const names = TRANSCRIBERS.map((t) => t.name);
  // membership, not the full inventory, so a new entry needs no change here (review astra L5)
  for (const n of ["none", "assemblyai-dictation", "openai-compatible", THROWAWAY.name]) expect(names).toContain(n);
  const problems = (env) => transcriber(env).problems ?? [];
  expect(problems({})).toStrictEqual([`TRANSCRIBER must be set (one of ${names.join(", ")})`]);
  // a key pasted into TRANSCRIBER is not published in the 500 (review astra H1)
  expect(problems({ TRANSCRIBER: CONFIG.ASSEMBLYAI_API_KEY })).toStrictEqual([`TRANSCRIBER is not one of ${names.join(", ")}`]);
  expect(problems({ TRANSCRIBER: "assemblyai-dictation" })).toStrictEqual(["ASSEMBLYAI_API_KEY must be set for TRANSCRIBER=assemblyai-dictation"]);
  expect(problems({ TRANSCRIBER: "openai-compatible", TRANSCRIBE_MODEL: "m" })).toStrictEqual(["TRANSCRIBE_BASE_URL must be set for TRANSCRIBER=openai-compatible"]);
  expect(problems({ TRANSCRIBER: "none" })).toStrictEqual([]);
  // the settings an entry gets are the ones it lists (optional ones when set), nothing else from the env
  expect(Object.keys(transcriber({ ...CONFIG, TRANSCRIBER: "openai-compatible" }).settings).sort()).toStrictEqual(["TRANSCRIBE_API_KEY", "TRANSCRIBE_BASE_URL", "TRANSCRIBE_MODEL"]);
  expect(Object.keys(transcriber({ ...CONFIG, TRANSCRIBER: "assemblyai-dictation" }).settings).sort()).toStrictEqual(["ASSEMBLYAI_API_KEY", "ASSEMBLYAI_DICTATION_ORIGIN"]);
  // "none": the page's boot data says dictation off, and the entry refuses with 404 "dictation is off" (the route answers so before reading)
  expect([dictationOn({ TRANSCRIBER: "none" }), dictationOn({ TRANSCRIBER: "assemblyai-dictation" })]).toStrictEqual([false, true]);
  const off = transcriber({ TRANSCRIBER: "none" });
  expect(await failure(off.entry.transcribe({ audio: clip(), type: clip().type, settings: off.settings, signal: AbortSignal.timeout(1000) })))
    .toStrictEqual({ status: 404, message: "dictation is off" });
});
