// A fake of the transcription services dictation can use
// (src/worker/transcribers.ts), the one mock, at the boundary (the Worker's request leaves the stack here). One server in the test process,
// on proxy port + 9 (the stack's ASSEMBLYAI_DICTATION_ORIGIN and TRANSCRIBE_BASE_URL, infra/local.env), with one route per service:
//  - AssemblyAI's Dictation API: POST /v1/transcribe, the raw key in Authorization (no "Bearer"), one multipart part `audio`, no `config`;
//  - OpenAI-compatible: POST /v1/audio/transcriptions, "Bearer <key>" or none, parts `file` (named clip.<ext>), `model` (the configured model),
//    `response_format` = json, and `language` only if the run configured one (recorded; the test checks its value).
// Both check an audio type (as the browser recorded it) and bytes. A request that breaks a rule is answered 400 with the reason. Tests set
// the answer, hold it, or make it fail (review astra 2026-12-11: a raw body, extra headers such as a redirect's Location, a body with no
// declared length, an answer that stalls or breaks off after its headers). Add a service: its path in ROUTES and its rules below.
import http from "node:http";
import { PROXY_PORT, CONFIG } from "./env.mjs";

export const FAKE_TRANSCRIPTION_PORT = PROXY_PORT + 9;
// one path per service
const ROUTES = { "/v1/transcribe": "assemblyai", "/v1/audio/transcriptions": "openai" };
// each service's good answer by default: AssemblyAI's verbatim text and its cleanup, an OpenAI-compatible text
const DEFAULT = {
  assemblyai: { status: 200, body: { text: "make the heading uh blue", llm_response: "Make the heading blue." } },
  openai: { status: 200, body: { text: "Make the heading blue." } },
};

export async function startFakeTranscription() {
  // the stack's settings (infra/local.env)
  const [assemblyaiKey, openaiKey, openaiModel] = [CONFIG.ASSEMBLYAI_API_KEY, CONFIG.TRANSCRIBE_API_KEY, CONFIG.TRANSCRIBE_MODEL];
  const fake = {
    calls: [], // every request: { service, path, authorization, parts, audioType, audioBytes, audioHead, fileName, model, responseFormat, language, problems }
    // the next answers, whichever service; null = the service's default. { status, body } (JSON) or { status, raw } (text), plus optional
    // headers, chunked: true (no Content-Length), then: "stall" | "close" (after the headers and a few bytes), declared: <bytes> (that
    // Content-Length, 1 KB of it sent; the call records `cancelled` when the client lets go)
    answer: null,
    gate: null,
    // no calls, the default answers, nothing held
    reset() { this.calls.length = 0; this.answer = null; this.gate = null; },
    // hold the next answers until release() (the shell shows "Transcribing…" meanwhile)
    hold() { let release; this.gate = new Promise((r) => (release = r)); return () => { this.gate = null; release(); }; },
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const service = ROUTES[req.url] ?? "unknown";
    const call = { service, method: req.method, path: req.url, authorization: req.headers.authorization ?? null, parts: [], problems: [] };
    fake.calls.push(call);
    let form = null;
    try { form = await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"] ?? "" } }).formData(); }
    catch (e) { call.problems.push(`not multipart: ${e.message}`); }
    if (form) {
      call.parts = [...form.keys()];
      const audio = form.get(service === "openai" ? "file" : "audio");
      if (audio instanceof Blob) {
        call.audioType = audio.type; call.audioBytes = audio.size; call.fileName = audio.name;
        call.audioHead = Buffer.from(await audio.slice(0, 4).arrayBuffer()).toString("hex");
      }
      if (service === "openai") Object.assign(call, { model: form.get("model"), responseFormat: form.get("response_format"), language: form.get("language") });
    }
    if (req.method !== "POST" || service === "unknown") call.problems.push(`${req.method} ${call.path}`);
    if (service === "assemblyai") {
      if (call.authorization !== assemblyaiKey) call.problems.push("authorization is not the raw AssemblyAI key");
      if (JSON.stringify(call.parts) !== '["audio"]') call.problems.push(`parts ${JSON.stringify(call.parts)}`);
    } else if (service === "openai") {
      if (call.authorization !== null && call.authorization !== `Bearer ${openaiKey}`) call.problems.push("authorization is not Bearer <TRANSCRIBE_API_KEY>"); // none: a keyless server
      if (JSON.stringify(call.parts.filter((p) => p !== "language").sort()) !== '["file","model","response_format"]') call.problems.push(`parts ${JSON.stringify(call.parts)}`);
      if (call.responseFormat !== "json") call.problems.push(`response_format ${JSON.stringify(call.responseFormat)}`); // mlx-audio's default is NDJSON
      if (call.model !== openaiModel) call.problems.push(`model ${JSON.stringify(call.model)}`);
      if (!/^clip\.[a-z0-9]+$/.test(call.fileName ?? "")) call.problems.push(`file name ${JSON.stringify(call.fileName)} has no extension`);
    }
    if (!/^audio\/[a-z0-9.+-]+(;.*)?$/.test(call.audioType ?? "")) call.problems.push(`audio type ${JSON.stringify(call.audioType)}`);
    if (!call.audioBytes) call.problems.push("no audio bytes");
    if (fake.gate) await fake.gate;
    const a = call.problems.length ? { status: 400, body: { error: `fake ${service}: ${call.problems.join("; ")}` } } : fake.answer ?? DEFAULT[service];
    if (a.declared) { // declares a large body, sends a little of it and waits; records whether the client let go (re-check N2)
      res.writeHead(a.status, { "content-type": "application/json", "content-length": a.declared });
      res.on("close", () => { call.cancelled = !res.writableFinished; });
      return void res.write(Buffer.alloc(1024, 32));
    }
    const text = a.raw ?? JSON.stringify(a.body);
    const length = a.chunked || a.then ? {} : { "content-length": Buffer.byteLength(text) };
    res.writeHead(a.status, { "content-type": a.raw === undefined ? "application/json" : "text/plain", ...length, ...a.headers });
    if (a.then) {
      res.flushHeaders(); res.write(text.slice(0, 8));
      if (a.then === "close") return void setTimeout(() => res.destroy(), 300); // after the headers and bytes have gone out
      return void setTimeout(() => res.end(text.slice(8)), 5000).unref(); // stall
    }
    if (a.chunked) { res.write(text.slice(0, text.length >> 1)); return void res.end(text.slice(text.length >> 1)); } // no Content-Length
    res.end(text);
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(FAKE_TRANSCRIPTION_PORT, "127.0.0.1", resolve));
  fake.close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  return fake;
}
