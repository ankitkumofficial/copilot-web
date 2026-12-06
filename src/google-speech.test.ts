import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  createGoogleSpeech,
  loadSpeechCredentials,
  parseSpeechSettings,
  speechDefaults,
  SpeechSettingsError,
  SpeechUpstreamError,
  splitSpeechText,
  type SpeechRequestClient
} from "./google-speech.js";

const speechKey = {
  type: "service_account",
  project_id: "copilot-web-test",
  client_email: "tts@example.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\n"
};
const speechEndpoint = "https://aiplatform.googleapis.com/v1/projects/copilot-web-test/locations/global/publishers/google/models/gemini-3.8-flash-lite-tts:generateContent";

function requestText(data: object): string {
  return (data as { contents: Array<{ parts: Array<{ text: string }> }> }).contents[0]?.parts[0]?.text ?? "";
}

function audioResponse<T>(inlineData: { mimeType: string; data: string }): { data: T } {
  return { data: { candidates: [{ content: { parts: [{ inlineData }] } }] } as unknown as T };
}

function wavBase64(pcm: Buffer, sampleRate = 24_000): string {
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
  return Buffer.concat([header, pcm]).toString("base64");
}

test("splits speech text at sentence ends within the byte limit", () => {
  assert.deepEqual(splitSpeechText("Erster Satz. Zweiter Satz.", 15), ["Erster Satz.", "Zweiter Satz."]);
});

test("counts umlauts and emoji by bytes without breaking characters", () => {
  const umlauts = splitSpeechText("äöü äöü", 4);
  assert.ok(umlauts.every((piece) => Buffer.byteLength(piece) <= 4));
  assert.equal(umlauts.join("").replace(/\s/g, ""), "äöüäöü");

  assert.deepEqual(splitSpeechText("😀".repeat(5), 9), ["😀😀", "😀😀", "😀"]);
});

test("synthesizes each piece with Gemini TTS and joins the WAV audio in text order", async () => {
  const requests: Array<{ url: string; data: object }> = [];
  const client: SpeechRequestClient = {
    async request<T>(options: { url: string; method: "POST"; data: object; timeout: number }) {
      requests.push({ url: options.url, data: options.data });
      const text = requestText(options.data);
      if (text.startsWith("a")) {
        // The first piece finishes last, so only ordered concatenation yields "aaaabbbb".
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return audioResponse<T>({ mimeType: "audio/wav", data: wavBase64(Buffer.from(text.slice(0, 4))) });
    }
  };
  const longA = `${"a".repeat(2990)}.`;
  const longB = `${"b".repeat(2990)}.`;

  const audio = await createGoogleSpeech(speechKey, { getClient: async () => client }).synthesize("de", `${longA} ${longB}`);

  assert.equal(audio.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(audio.readUInt32LE(24), 24_000);
  assert.equal(audio.subarray(44).toString(), "aaaabbbb");
  const speechRequest = (text: string) => ({
    contents: [{ role: "user", parts: [{
      text,
      speechMetadata: {
        style: "Clear, natural, patient, friendly and conversational. Use standard German (Hochdeutsch) pronunciation, natural intonation, clear articulation and a moderate, learner-friendly pace. Read entirely in German."
      }
    }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { languageCode: "de-DE", voiceConfig: { voice: "Achird" } }
    }
  });
  assert.deepEqual(requests.map((request) => request.data), [speechRequest(longA), speechRequest(longB)]);
  assert.ok(requests.every((request) => request.url === speechEndpoint));
});

test("accepts headerless 16-bit PCM and writes its sample rate into the WAV header", async () => {
  const client: SpeechRequestClient = {
    async request<T>() {
      return audioResponse<T>({ mimeType: "audio/L16;codec=pcm;rate=16000", data: Buffer.from("pcmpcmpc").toString("base64") });
    }
  };

  const audio = await createGoogleSpeech(speechKey, { getClient: async () => client }).synthesize("en", "Hello there.");

  assert.equal(audio.readUInt32LE(24), 16_000);
  assert.equal(audio.subarray(44).toString(), "pcmpcmpc");
});

test("fails without audio when the reply has no audio part", async () => {
  const client: SpeechRequestClient = {
    async request<T>() {
      return { data: { candidates: [{ content: { parts: [{ text: "I cannot read that." }] } }] } as unknown as T };
    }
  };

  await assert.rejects(
    createGoogleSpeech(speechKey, { getClient: async () => client }).synthesize("en", "Hello."),
    (error: unknown) => error instanceof SpeechUpstreamError && error.status === undefined
  );
});

test("reports upstream failures with the status only, never the spoken text", async () => {
  const client: SpeechRequestClient = {
    async request() {
      throw Object.assign(new Error("Request had invalid text: secret phrase"), { response: { status: 403 } });
    }
  };

  await assert.rejects(
    createGoogleSpeech(speechKey, { getClient: async () => client }).synthesize("en", "secret phrase"),
    (error: unknown) => error instanceof SpeechUpstreamError &&
      error.status === 403 &&
      !error.message.includes("secret phrase")
  );
});

test("reports Google's codes and 403 message, with the spoken text removed", async () => {
  const client: SpeechRequestClient = {
    async request() {
      throw Object.assign(new Error("Request had invalid text: secret phrase"), {
        response: {
          status: 403,
          data: {
            error: {
              status: "PERMISSION_DENIED",
              message: "Permission 'aiplatform.endpoints.predict' denied on resource 'projects/copilot-web-test'. Request had invalid text: secret phrase",
              details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "IAM_PERMISSION_DENIED" }]
            }
          }
        }
      });
    }
  };

  await assert.rejects(
    createGoogleSpeech(speechKey, { getClient: async () => client }).synthesize("en", "secret phrase"),
    (error: unknown) => error instanceof SpeechUpstreamError &&
      error.status === 403 &&
      error.reason === "PERMISSION_DENIED, IAM_PERMISSION_DENIED" &&
      error.detail === "Permission 'aiplatform.endpoints.predict' denied on resource 'projects/copilot-web-test'. Request had invalid text: [spoken text]"
  );
});

test("omits the message for statuses that can quote the request text", async () => {
  const client: SpeechRequestClient = {
    async request() {
      throw Object.assign(new Error("Request had invalid text: secret phrase"), {
        response: { status: 400, data: { error: { status: "INVALID_ARGUMENT", message: "Request had invalid text: secret phrase" } } }
      });
    }
  };

  await assert.rejects(
    createGoogleSpeech(speechKey, { getClient: async () => client }).synthesize("en", "secret phrase"),
    (error: unknown) => error instanceof SpeechUpstreamError &&
      error.status === 400 &&
      error.reason === "INVALID_ARGUMENT" &&
      error.detail === undefined
  );
});

test("loads a service account key and rejects broken files without echoing their contents", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "copilot-web-speech-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keyPath = path.join(directory, "key.json");
  await writeFile(keyPath, JSON.stringify(speechKey), { mode: 0o600 });

  const loaded = await loadSpeechCredentials(keyPath);
  assert.equal(loaded.credentials.client_email, "tts@example.iam.gserviceaccount.com");
  assert.equal(loaded.readableByOthers, false);

  const brokenPath = path.join(directory, "broken.json");
  await writeFile(brokenPath, "{\"type\": \"service_account\", \"private_key\": \"-----BEGIN PRIVATE KEY-----\nSECRET-MATERIAL");
  await assert.rejects(
    loadSpeechCredentials(brokenPath),
    (error: unknown) => error instanceof Error && !error.message.includes("SECRET-MATERIAL")
  );

  const withoutProjectPath = path.join(directory, "without-project.json");
  await writeFile(withoutProjectPath, JSON.stringify({ ...speechKey, project_id: undefined }), { mode: 0o600 });
  await assert.rejects(loadSpeechCredentials(withoutProjectPath), /project_id/);
});

test("sends the selected locale with the chosen voice and tone, omitting a blank tone", async () => {
  const requests: object[] = [];
  const client: SpeechRequestClient = {
    async request<T>(options: { url: string; method: "POST"; data: object; timeout: number }) {
      requests.push(options.data);
      return audioResponse<T>({ mimeType: "audio/wav", data: wavBase64(Buffer.from("ok")) });
    }
  };
  const speech = createGoogleSpeech(speechKey, { getClient: async () => client });

  await speech.synthesize("en", "Hi.", { voice: "Zephyr", style: "" });
  await speech.synthesize("de", "Hallo.", { voice: "Kore", style: "calm and warm" });

  assert.deepEqual(requests, [
    {
      contents: [{ role: "user", parts: [{ text: "Hi." }] }],
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: { languageCode: "en-US", voiceConfig: { voice: "Zephyr" } } }
    },
    {
      contents: [{ role: "user", parts: [{ text: "Hallo.", speechMetadata: { style: "calm and warm" } }] }],
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: { languageCode: "de-DE", voiceConfig: { voice: "Kore" } } }
    }
  ]);
});

test("accepts the default tones, and limits custom tones to one line of up to 210 characters", () => {
  assert.deepEqual(parseSpeechSettings({}), {});
  assert.deepEqual(parseSpeechSettings({ voice: "Kore", style: " warm " }), { voice: "Kore", style: "warm" });
  for (const { style } of Object.values(speechDefaults)) {
    assert.equal(parseSpeechSettings({ style }).style, style);
  }
  assert.equal(parseSpeechSettings({ style: "x".repeat(210) }).style, "x".repeat(210));
  assert.throws(() => parseSpeechSettings({ voice: "Unknown" }),
    (error: unknown) => error instanceof SpeechSettingsError && error.code === "invalid_voice");
  assert.throws(() => parseSpeechSettings({ style: "x".repeat(211) }),
    (error: unknown) => error instanceof SpeechSettingsError && error.code === "invalid_style");
  assert.throws(() => parseSpeechSettings({ style: "calm\nwarm" }),
    (error: unknown) => error instanceof SpeechSettingsError && error.code === "invalid_style");
});
