const speechVoiceCharacters = {
  Achernar: "Soft",
  Achird: "Friendly",
  Algenib: "Gravelly",
  Algieba: "Smooth",
  Alnilam: "Firm",
  Aoede: "Breezy",
  Autonoe: "Bright",
  Callirrhoe: "Easy-going",
  Charon: "Informative",
  Despina: "Smooth",
  Enceladus: "Breathy",
  Erinome: "Clear",
  Fenrir: "Excitable",
  Gacrux: "Mature",
  Iapetus: "Clear",
  Kore: "Firm",
  Laomedeia: "Upbeat",
  Leda: "Youthful",
  Orus: "Firm",
  Puck: "Upbeat",
  Pulcherrima: "Forward",
  Rasalgethi: "Informative",
  Sadachbia: "Lively",
  Sadaltager: "Knowledgeable",
  Schedar: "Even",
  Sulafat: "Warm",
  Umbriel: "Easy-going",
  Vindemiatrix: "Gentle",
  Zephyr: "Bright",
  Zubenelgenubi: "Casual"
} as const;

export type SpeechVoice = keyof typeof speechVoiceCharacters;

export const speechVoiceOptions = Object.entries(speechVoiceCharacters).map(([name, character]) => ({ name, character }));

export const defaultSpeechVoices = {
  en: "Sulafat",
  de: "Achird"
} as const satisfies Record<string, SpeechVoice>;

export type SpeechLanguage = keyof typeof defaultSpeechVoices;

const speechLanguageCodes = {
  en: "en-US",
  de: "de-DE"
} as const satisfies Record<SpeechLanguage, string>;

export const maximumSpeechTextBytes = 20_000;
export const maximumSpeechStyleLength = 210;
const maximumSynthesisBytes = 4_500;
const synthesisTimeoutMs = 60_000;
const speechModel = "gemini-3.8-flash-lite-tts";
const defaultSpeechStyles = {
  en: "Clear, natural, friendly and conversational. Use neutral English pronunciation, natural intonation, clear articulation and a comfortable speaking pace. Read entirely in English.",
  de: "Clear, natural, patient, friendly and conversational. Use standard German (Hochdeutsch) pronunciation, natural intonation, clear articulation and a moderate, learner-friendly pace. Read entirely in German."
} as const satisfies Record<SpeechLanguage, string>;
export const speechDefaults = Object.fromEntries(
  Object.entries(defaultSpeechVoices).map(([language, voice]) => [
    language,
    { voice, style: defaultSpeechStyles[language as SpeechLanguage] }
  ])
) as Record<SpeechLanguage, { voice: SpeechVoice; style: string }>;
const speechSampleRate = 24_000;
const byteEncoder = new TextEncoder();

export interface SpeechCredentials {
  projectId: string;
  apiKey: string;
}

export type SpeechFetch = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  }
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface GoogleSpeech {
  synthesize(language: SpeechLanguage, text: string, settings?: SpeechSettings): Promise<Buffer>;
}

export class SpeechUpstreamError extends Error {
  readonly status: number | undefined;
  readonly reason: string | undefined;
  readonly detail: string | undefined;

  constructor(status: number | undefined, reason?: string, detail?: string) {
    super("Google Cloud speech request failed");
    this.name = "SpeechUpstreamError";
    this.status = status;
    this.reason = reason;
    this.detail = detail;
  }
}

export interface SpeechSettings {
  voice?: SpeechVoice;
  style?: string;
}

export class SpeechSettingsError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SpeechSettingsError";
    this.code = code;
  }
}

export function isSpeechLanguage(value: unknown): value is SpeechLanguage {
  return typeof value === "string" && Object.hasOwn(defaultSpeechVoices, value);
}

export function isSpeechVoice(value: unknown): value is SpeechVoice {
  return typeof value === "string" && Object.hasOwn(speechVoiceCharacters, value);
}

// A blank tone is kept as "" and later means no style instruction, while a missing field falls back to the default.
export function parseSpeechSettings(input: { voice?: unknown; style?: unknown }): SpeechSettings {
  const settings: SpeechSettings = {};
  if (input.voice !== undefined) {
    if (!isSpeechVoice(input.voice)) {
      throw new SpeechSettingsError("invalid_voice", "Voice is not one of the listed Gemini voices");
    }
    settings.voice = input.voice;
  }
  if (input.style !== undefined) {
    if (
      typeof input.style !== "string" ||
      [...input.style].length > maximumSpeechStyleLength ||
      /[\u0000-\u001f\u007f]/.test(input.style)
    ) {
      throw new SpeechSettingsError("invalid_style", `Tone must be ${maximumSpeechStyleLength} characters or fewer, on one line`);
    }
    settings.style = input.style.trim();
  }
  return settings;
}

// Splits at sentence ends and keeps every piece within the byte limit; overlong sentences break between words.
export function splitSpeechText(text: string, maximumBytes = maximumSynthesisBytes): string[] {
  const pieces: string[] = [];
  let current = "";
  const append = (unit: string): void => {
    if (current !== "" && byteLength(current + unit) > maximumBytes) {
      pushPiece(pieces, current);
      current = "";
    }
    current += unit;
  };
  for (const sentence of text.match(/[^.!?]+[.!?]*|[.!?]+/g) ?? []) {
    if (byteLength(sentence) <= maximumBytes) {
      append(sentence);
      continue;
    }
    for (const word of sentence.match(/\s*\S+|\s+/g) ?? []) {
      for (const part of splitByCodePoints(word, maximumBytes)) {
        append(part);
      }
    }
  }
  pushPiece(pieces, current);
  return pieces;
}

export function createGoogleSpeech(credentials: SpeechCredentials, fetchImpl: SpeechFetch = fetch): GoogleSpeech {
  const generateUrl = `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(credentials.projectId)}/locations/global/publishers/google/models/${speechModel}:generateContent`;
  return {
    async synthesize(language, text, settings = {}) {
      const speech = {
        language,
        voice: settings.voice ?? defaultSpeechVoices[language],
        style: settings.style ?? defaultSpeechStyles[language]
      };
      const clips = await Promise.all(
        splitSpeechText(text).map((piece) => synthesizePiece(fetchImpl, generateUrl, credentials.apiKey, speech, piece))
      );
      return joinClips(clips);
    }
  };
}

export function readSpeechCredentials(
  env: { PROJECT_ID?: string | undefined; API_SECRET_KEY?: string | undefined }
): SpeechCredentials | undefined {
  const projectId = env.PROJECT_ID?.trim() ?? "";
  const apiKey = env.API_SECRET_KEY?.trim() ?? "";
  delete env.PROJECT_ID;
  delete env.API_SECRET_KEY;
  if (projectId === "" && apiKey === "") {
    return undefined;
  }
  if (
    projectId === "" ||
    apiKey === "" ||
    /[\u0000-\u001f\u007f\s/\\?#]/.test(projectId) ||
    /[^\x21-\x7e]/.test(apiKey)
  ) {
    // Reject invalid values without echoing secret material or letting Headers quote the API key.
    throw new Error("PROJECT_ID and API_SECRET_KEY must both be set to valid values for Google Cloud TTS");
  }
  return { projectId, apiKey };
}

interface SpeechClip {
  pcm: Buffer;
  sampleRate: number;
}

interface GenerateContentResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> };
  }>;
}

async function synthesizePiece(
  fetchImpl: SpeechFetch,
  url: string,
  apiKey: string,
  speech: { language: SpeechLanguage; voice: SpeechVoice; style: string },
  text: string
): Promise<SpeechClip> {
  let response: Awaited<ReturnType<SpeechFetch>>;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [speech.style === "" ? { text } : { text, speechMetadata: { style: speech.style } }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            languageCode: speechLanguageCodes[speech.language],
            voiceConfig: { voice: speech.voice }
          }
        }
      }),
      signal: AbortSignal.timeout(synthesisTimeoutMs)
    });
  } catch {
    throw new SpeechUpstreamError(undefined);
  }
  if (!response.ok) {
    const failure = upstreamFailure(
      response.status,
      await response.json().catch(() => undefined),
      text,
      apiKey
    );
    throw new SpeechUpstreamError(response.status, failure.reason, failure.detail);
  }
  const data = await response.json().catch(() => undefined) as GenerateContentResponse | undefined;
  const inline = data?.candidates?.[0]?.content?.parts?.find((part) => part.inlineData?.data)?.inlineData;
  if (!inline?.data) {
    throw new SpeechUpstreamError(undefined);
  }
  return decodeClip(inline.data, inline.mimeType);
}

function decodeClip(encoded: string, mimeType: string | undefined): SpeechClip {
  const audio = Buffer.from(encoded, "base64");
  if (audio.toString("ascii", 0, 4) === "RIFF") {
    return parseWav(audio);
  }
  // Headerless output is 16-bit mono PCM; its rate is given by a mime type such as audio/L16;codec=pcm;rate=24000.
  if (!/^audio\/l16/i.test(mimeType ?? "")) {
    throw new SpeechUpstreamError(undefined);
  }
  const rate = /rate=(\d+)/i.exec(mimeType ?? "")?.[1];
  return { pcm: audio, sampleRate: rate ? Number(rate) : speechSampleRate };
}

// Reads the PCM from a RIFF/WAVE file, which must hold 16-bit mono samples.
function parseWav(audio: Buffer): SpeechClip {
  let sampleRate: number | undefined;
  let offset = 12;
  while (offset + 8 <= audio.length) {
    const id = audio.toString("ascii", offset, offset + 4);
    const size = audio.readUInt32LE(offset + 4);
    const body = audio.subarray(offset + 8, offset + 8 + size);
    if (id === "fmt " && body.length >= 16) {
      const audioFormat = body.readUInt16LE(0);
      const channels = body.readUInt16LE(2);
      const bitsPerSample = body.readUInt16LE(14);
      if (audioFormat !== 1 || channels !== 1 || bitsPerSample !== 16) {
        throw new SpeechUpstreamError(undefined);
      }
      sampleRate = body.readUInt32LE(4);
    } else if (id === "data" && sampleRate !== undefined) {
      return { pcm: body, sampleRate };
    }
    offset += 8 + size + (size % 2);
  }
  throw new SpeechUpstreamError(undefined);
}

function joinClips(clips: SpeechClip[]): Buffer {
  const [first] = clips;
  if (!first || clips.some((clip) => clip.sampleRate !== first.sampleRate)) {
    throw new SpeechUpstreamError(undefined);
  }
  return wavFile(Buffer.concat(clips.map((clip) => clip.pcm)), first.sampleRate);
}

// Mono 16-bit PCM, so each sample takes two bytes.
function wavFile(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

interface UpstreamFailure {
  reason: string | undefined;
  detail: string | undefined;
}

function upstreamFailure(status: number, data: unknown, spokenText: string, apiKey: string): UpstreamFailure {
  const failure = typeof data === "object" && data !== null && "error" in data ? data.error : undefined;
  if (typeof failure !== "object" || failure === null) {
    return { reason: undefined, detail: undefined };
  }
  const details = "details" in failure && Array.isArray(failure.details) ? failure.details : [];
  const codes = [
    "status" in failure ? failure.status : undefined,
    ...details.map((detail: unknown) => typeof detail === "object" && detail !== null && "reason" in detail ? detail.reason : undefined)
  ].filter((code): code is string => typeof code === "string" && /^[A-Z_]+$/.test(code));
  const message = "message" in failure && typeof failure.message === "string" ? failure.message : undefined;
  return {
    reason: codes.length > 0 ? codes.join(", ") : undefined,
    // Only 401 and 403 messages are kept, because other statuses can quote the request text.
    detail: (status === 401 || status === 403) && message !== undefined ? redactDetail(message, spokenText, apiKey) : undefined
  };
}

function redactDetail(message: string, spokenText: string, apiKey: string): string {
  return message
    .split(apiKey).join("[api key]")
    .split(spokenText).join("[spoken text]")
    .replace(/\s+/g, " ")
    .slice(0, 200);
}

function byteLength(value: string): number {
  return byteEncoder.encode(value).length;
}

function pushPiece(pieces: string[], value: string): void {
  const trimmed = value.trim();
  if (trimmed !== "") {
    pieces.push(trimmed);
  }
}

// Iterating by code point keeps surrogate pairs whole, so no piece ends in a broken character.
function splitByCodePoints(value: string, maximumBytes: number): string[] {
  const parts: string[] = [];
  let current = "";
  for (const character of value) {
    if (current !== "" && byteLength(current + character) > maximumBytes) {
      parts.push(current);
      current = "";
    }
    current += character;
  }
  if (current !== "") {
    parts.push(current);
  }
  return parts;
}
