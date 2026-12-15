// Transcription service table selected by TRANSCRIBER (docs/DECISIONS.md C10).
// To add a service, see "Dictation" in README.md.
//
// Each entry: { name, settings, transcribe({ audio, type, settings, signal }) -> Promise<{ text }> }.
// Setting names ending in "?" are optional; transcriber() validates all others generically.
// The Worker maps configuration problems to 500. Provider failures return 502 without fallback.
import { UserError } from "./errors";
import { readBody } from "./body";

type Env = Record<string, string | undefined>;
type Settings = Record<string, string>;
export type Transcriber = {
  name: string;
  settings: string[];
  transcribe(a: { audio: Blob; type: string; settings: Settings; signal: AbortSignal }): Promise<{ text: string }>;
};

export const MAX_ANSWER_BYTES = 256 * 1024;
const secretsOf = (settings: Settings) => Object.entries(settings).filter(([k]) => /(KEY|TOKEN|SECRET)$/.test(k)).map(([, v]) => v).filter(Boolean);

// Shared upstream POST: blocks redirects, caps the response before parsing, returns fixed error
// text to callers, logs only status/size/redacted structured error message, and refuses transcripts
// that echo a secret setting.
async function post(service: string, url: string, init: RequestInit, settings: Settings, pick: (body: any) => unknown): Promise<{ text: string }> {
  const secrets = secretsOf(settings);
  const fail = (guest: string, log: string) => {
    console.log(`dictation: ${service}: ${log}`);
    return new UserError(502, guest);
  };
  let r: Response, answer: Blob;
  try {
    r = await fetch(url, { method: "POST", ...init, redirect: "error" });
    answer = await readBody(r, MAX_ANSWER_BYTES);
  } catch (e: any) {
    const guest = e?.status === 413 ? `${service}'s answer was over ${MAX_ANSWER_BYTES / 1024} KB`
      : e?.name === "TimeoutError" ? `${service} did not answer in time` : `${service} could not be reached, or its answer broke off`;
    throw fail(guest, `${guest} (${e?.name ?? "error"})`);
  }
  const size = `${r.status}, ${answer.size} bytes`;
  let body: any = null;
  try { body = JSON.parse(await answer.text()); } catch { /* non-JSON body is never logged */ }
  if (!r.ok) {
    // Structured error fields: AssemblyAI ({detail, error, title}) and OpenAI ({error: {message}}).
    const msg = [body?.error?.message, body?.detail, body?.error, body?.title].find((m) => typeof m === "string");
    const said = msg === undefined ? "" : `: ${secrets.reduce((t, k) => t.split(k).join("[key]"), msg).replace(/\s+/g, " ").slice(0, 300)}`;
    throw fail(`${service} answered ${r.status}`, `${size}${said}`);
  }
  const text = pick(body);
  if (typeof text !== "string") throw fail(`${service} answered without text`, `${size}, no text`);
  if (secrets.some((k) => text.includes(k))) throw fail(`${service}'s answer contained its key; not shown`, `${size}, the text contained a secret setting`);
  return { text };
}

// Accepts printable audio/<subtype> headers (with optional parameters); rejects everything else.
export const audioType = (header: string | null) => (header && /^audio\/[a-z0-9][a-z0-9.+-]*(;[ -~]*)?$/i.test(header) ? header : null);
const extension = (type: string) => type.split(";")[0].split("/")[1].toLowerCase().replace(/[^a-z0-9]/g, "");

export const TRANSCRIBERS: Transcriber[] = [
  { name: "none", settings: [], transcribe: async () => { throw new UserError(404, "dictation is off"); } },

  // AssemblyAI Dictation API (EU): raw API key (no "Bearer"), default cleanup (llm_response ?? text).
  // ASSEMBLYAI_DICTATION_ORIGIN lets tests point at the local fake.
  {
    name: "assemblyai-dictation", settings: ["ASSEMBLYAI_API_KEY", "ASSEMBLYAI_DICTATION_ORIGIN?"],
    async transcribe({ audio, settings, signal }) {
      const form = new FormData();
      form.append("audio", audio, "clip");
      return post("AssemblyAI", `${settings.ASSEMBLYAI_DICTATION_ORIGIN || "https://dictation.eu.assemblyai.com"}/v1/transcribe`,
        { headers: { authorization: settings.ASSEMBLYAI_API_KEY }, body: form, signal }, settings, (b) => b?.llm_response ?? b?.text);
    },
  },

  // OpenAI-compatible /audio/transcriptions (OpenAI, Groq, Speaches, OpenRouter, mlx-audio).
  // Use clip.<subtype> for providers that infer format from the name. Request JSON to avoid NDJSON defaults
  // on local servers; TRANSCRIBE_API_KEY and TRANSCRIBE_LANGUAGE (ISO 639-1) are optional.
  {
    name: "openai-compatible", settings: ["TRANSCRIBE_BASE_URL", "TRANSCRIBE_MODEL", "TRANSCRIBE_API_KEY?", "TRANSCRIBE_LANGUAGE?"],
    async transcribe({ audio, type, settings, signal }) {
      const form = new FormData();
      form.append("file", audio, `clip.${extension(type)}`);
      form.append("model", settings.TRANSCRIBE_MODEL);
      form.append("response_format", "json");
      if (settings.TRANSCRIBE_LANGUAGE) form.append("language", settings.TRANSCRIBE_LANGUAGE);
      const headers: Record<string, string> = settings.TRANSCRIBE_API_KEY ? { authorization: `Bearer ${settings.TRANSCRIBE_API_KEY}` } : {};
      return post("the transcription service", `${settings.TRANSCRIBE_BASE_URL.replace(/\/+$/, "")}/audio/transcriptions`,
        { headers, body: form, signal }, settings, (b) => b?.text);
    },
  },
];

export function transcriber(env: Env): { entry: Transcriber; settings: Settings } | { problems: string[] } {
  const names = TRANSCRIBERS.map((t) => t.name).join(", ");
  if (!env.TRANSCRIBER) return { problems: [`TRANSCRIBER must be set (one of ${names})`] };
  const entry = TRANSCRIBERS.find((t) => t.name === env.TRANSCRIBER);
  if (!entry) return { problems: [`TRANSCRIBER is not one of ${names}`] }; // do not echo the value: it may be a pasted key
  const missing = entry.settings.filter((s) => !s.endsWith("?") && !env[s]);
  if (missing.length) return { problems: missing.map((s) => `${s} must be set for TRANSCRIBER=${entry.name}`) };
  const settings = Object.fromEntries(entry.settings.map((s) => s.replace(/\?$/, "")).filter((s) => env[s]).map((s) => [s, env[s]!]));
  return { entry, settings };
}
export const dictationOn = (env: Env) => env.TRANSCRIBER !== "none";
