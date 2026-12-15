// Pluggable transcription (DECISIONS C10, option 1; the owner,
// 2026-12-11: "Option 1... for now"): the services dictation can use, one entry each; the deployment picks one with TRANSCRIBER.
//
// Add a service: copy an entry, add it to the table, run the kit (the five steps: README, "Dictation").
//
// Shape: { name, settings, transcribe({ audio, type, settings, signal }) → Promise<{ text }> }. `settings` are the env names it reads; a name
// ending in "?" is optional. The Worker's gate (transcriber() below) checks the others are set, generically. No registry, no loader.
// A failure throws UserError: 502 = the service could not be reached or failed, 500 = misconfigured; never a fallback to another service.
// What a caller sees never holds a provider's text or a key; the detail goes to the server log, keys redacted (post() below).
import { UserError } from "./errors";
import { readBody } from "./body";

type Env = Record<string, string | undefined>;
type Settings = Record<string, string>;
export type Transcriber = {
  name: string;
  settings: string[];
  transcribe(a: { audio: Blob; type: string; settings: Settings; signal: AbortSignal }): Promise<{ text: string }>;
};

// Limits of an answer (review astra H2): read as it arrives and cut at MAX_ANSWER_BYTES, before any parsing; a dictation's text is a few KB.
export const MAX_ANSWER_BYTES = 256 * 1024;
// the settings that are secrets: their values never reach a reply or a log (review astra H1)
const secretsOf = (settings: Settings) => Object.entries(settings).filter(([k]) => /(KEY|TOKEN|SECRET)$/.test(k)).map(([, v]) => v).filter(Boolean);

// One request to a service, the same for every entry (review astra H1-H2, M1, M3; re-check N1):
//  - what the guest sees is fixed text with the service's name and status, never a body excerpt or an exception message;
//  - the server log gets the service's name, the status and the byte count, and from an error answer only its structured message
//    (error.message, detail or title, when a string): secrets replaced by "[key]" first, then line breaks flattened, then cut to 300
//    characters; never a raw body, never a transcript;
//  - no redirects (redirect: "error"): the clip goes to the configured address or nowhere;
//  - the answer is read under the same signal and cut at MAX_ANSWER_BYTES; a failure while reading it is the service's failure (502);
//  - a text that contains a secret setting is not passed on.
async function post(service: string, url: string, init: RequestInit, settings: Settings, pick: (body: any) => unknown): Promise<{ text: string }> {
  const secrets = secretsOf(settings);
  const fail = (guest: string, log: string) => {
    console.log(`dictation: ${service}: ${log}`);
    return new UserError(502, guest);
  };
  let r: Response, answer: Blob;
  try {
    r = await fetch(url, { method: "POST", ...init, redirect: "error" });
    answer = await readBody(r, MAX_ANSWER_BYTES); // its 413 is the answer's size here
  } catch (e: any) {
    const guest = e?.status === 413 ? `${service}'s answer was over ${MAX_ANSWER_BYTES / 1024} KB`
      : e?.name === "TimeoutError" ? `${service} did not answer in time` : `${service} could not be reached, or its answer broke off`;
    throw fail(guest, `${guest} (${e?.name ?? "error"})`);
  }
  const size = `${r.status}, ${answer.size} bytes`;
  let body: any = null;
  try { body = JSON.parse(await answer.text()); } catch { /* not JSON: nothing of it is logged */ }
  if (!r.ok) {
    // AssemblyAI's {status, title, detail} and {error, error_code}, OpenAI's {error: {message}}
    const msg = [body?.error?.message, body?.detail, body?.error, body?.title].find((m) => typeof m === "string");
    const said = msg === undefined ? "" : `: ${secrets.reduce((t, k) => t.split(k).join("[key]"), msg).replace(/\s+/g, " ").slice(0, 300)}`;
    throw fail(`${service} answered ${r.status}`, `${size}${said}`);
  }
  const text = pick(body);
  if (typeof text !== "string") throw fail(`${service} answered without text`, `${size}, no text`);
  if (secrets.some((k) => text.includes(k))) throw fail(`${service}'s answer contained its key; not shown`, `${size}, the text contained a secret setting`);
  return { text };
}

// the clip's media type as the browser sent it, if it is one (review astra L3): audio/<subtype> with optional parameters, printable only
export const audioType = (header: string | null) => (header && /^audio\/[a-z0-9][a-z0-9.+-]*(;[ -~]*)?$/i.test(header) ? header : null);
// a file name extension for it: the subtype's letters and digits (webm, mp4; OpenAI accepts mp4, mpeg, ogg, wav and webm by name)
const extension = (type: string) => type.split(";")[0].split("/")[1].toLowerCase().replace(/[^a-z0-9]/g, "");

export const TRANSCRIBERS: Transcriber[] = [
  // dictation off: the shell shows no microphone (dictationOn below), the dictate route answers 404
  { name: "none", settings: [], transcribe: async () => { throw new UserError(404, "dictation is off"); } },

  // AssemblyAI's Dictation API (EU): the raw key (no "Bearer"), one part `audio` with the clip's own type, no `config` part (the defaults
  // include the cleanup); the cleaned-up text, or the verbatim one if the cleanup failed. ASSEMBLYAI_DICTATION_ORIGIN only so tests reach a fake.
  {
    name: "assemblyai-dictation", settings: ["ASSEMBLYAI_API_KEY", "ASSEMBLYAI_DICTATION_ORIGIN?"],
    async transcribe({ audio, settings, signal }) {
      const form = new FormData();
      form.append("audio", audio, "clip"); // the Blob carries the clip's own type
      return post("AssemblyAI", `${settings.ASSEMBLYAI_DICTATION_ORIGIN || "https://dictation.eu.assemblyai.com"}/v1/transcribe`,
        { headers: { authorization: settings.ASSEMBLYAI_API_KEY }, body: form, signal }, settings, (b) => b?.llm_response ?? b?.text);
    },
  },

  // any OpenAI-compatible /audio/transcriptions (OpenAI, Groq, Speaches, OpenRouter, …): multipart `file` with the clip's own type and
  // `model`; "Bearer <TRANSCRIBE_API_KEY>" only when the key is set (local servers need none). The file is named clip.<subtype>
  // (clip.webm, clip.mp4): OpenAI tells the format by the file name's extension. response_format=json always: OpenAI's default, while
  // mlx-audio's is NDJSON lines; `language` only when TRANSCRIBE_LANGUAGE is set (ISO 639-1, e.g. de; without it mlx-audio's Cohere
  // model assumes en). Measured against mlx-audio 0.6.10, 2026-12-11.
  {
    name: "openai-compatible", settings: ["TRANSCRIBE_BASE_URL", "TRANSCRIBE_MODEL", "TRANSCRIBE_API_KEY?", "TRANSCRIBE_LANGUAGE?"],
    async transcribe({ audio, type, settings, signal }) {
      const form = new FormData();
      form.append("file", audio, `clip.${extension(type)}`); // the Blob carries the clip's own type
      form.append("model", settings.TRANSCRIBE_MODEL);
      form.append("response_format", "json");
      if (settings.TRANSCRIBE_LANGUAGE) form.append("language", settings.TRANSCRIBE_LANGUAGE);
      const headers: Record<string, string> = settings.TRANSCRIBE_API_KEY ? { authorization: `Bearer ${settings.TRANSCRIBE_API_KEY}` } : {};
      return post("the transcription service", `${settings.TRANSCRIBE_BASE_URL.replace(/\/+$/, "")}/audio/transcriptions`,
        { headers, body: form, signal }, settings, (b) => b?.text);
    },
  },
];

// the configured service, or why there is none: TRANSCRIBER is required, must name an entry, and that entry's required settings must be set
export function transcriber(env: Env): { entry: Transcriber; settings: Settings } | { problems: string[] } {
  const names = TRANSCRIBERS.map((t) => t.name).join(", ");
  if (!env.TRANSCRIBER) return { problems: [`TRANSCRIBER must be set (one of ${names})`] };
  const entry = TRANSCRIBERS.find((t) => t.name === env.TRANSCRIBER);
  if (!entry) return { problems: [`TRANSCRIBER is not one of ${names}`] }; // not its value: it might be a key pasted into the wrong line (review astra H1)
  const missing = entry.settings.filter((s) => !s.endsWith("?") && !env[s]);
  if (missing.length) return { problems: missing.map((s) => `${s} must be set for TRANSCRIBER=${entry.name}`) };
  const settings = Object.fromEntries(entry.settings.map((s) => s.replace(/\?$/, "")).filter((s) => env[s]).map((s) => [s, env[s]!]));
  return { entry, settings };
}
// whether the page shows the microphone (the shell's boot data)
export const dictationOn = (env: Env) => env.TRANSCRIBER !== "none";
