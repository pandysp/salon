// The one way a route reads a request body.
// One buffered 150 MB body once killed the platform. Limit the stream even if a request omits Content-Length.
// The JSON limit applies to publishes and API calls. Codex 01a274f1 · 2026-12-14T17:37:56Z
import { UserError } from "./errors"; // not ./platform: transcribers.ts reads answers with readBody and loads in Node

export const MAX_BODY_BYTES = 8 * 1024 * 1024;

// the body as a Blob, cut at `max` (413 above it). Shared by readJson, the dictation route and the transcription services' answers
// (a Response: review astra H2)
export async function readBody(req: Request | Response, max: number, type = ""): Promise<Blob> {
  const tooLarge = () => new UserError(413, `request body over ${max} bytes`);
  // over the limit by its declared length: refused unread, and the body let go (re-check N2: a provider's answer would else keep coming)
  if (Number(req.headers.get("content-length") ?? 0) > max) { await req.body?.cancel(); throw tooLarge(); }
  const parts: Uint8Array[] = [];
  let n = 0;
  const reader = req.body?.getReader();
  if (reader) for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { await reader.cancel(); throw tooLarge(); }
    parts.push(value);
  }
  return new Blob(parts, { type });
}

export async function readJson(req: Request): Promise<any> {
  const text = await (await readBody(req, MAX_BODY_BYTES)).text();
  try { return JSON.parse(text); } catch { throw new UserError(400, "JSON body expected"); }
}
