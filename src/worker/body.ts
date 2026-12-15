// Bounded body readers shared by API routes, dictation uploads and transcription responses.
// Streams every body so requests without Content-Length still hit the byte limit.
import { UserError } from "./errors"; // avoid ./platform so Node tests can import transcribers.ts

export const MAX_BODY_BYTES = 8 * 1024 * 1024;

// Reads a request or response body up to `max` bytes, throwing 413 above the limit.
export async function readBody(req: Request | Response, max: number, type = ""): Promise<Blob> {
  const tooLarge = () => new UserError(413, `request body over ${max} bytes`);
  // Cancel unread bodies that declare an oversized Content-Length so upstream transfers stop early.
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
