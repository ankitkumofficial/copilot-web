import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createGoogleSpeech,
  parseSpeechSettings,
  readSpeechCredentials,
  speechDefaults,
  SpeechSettingsError,
  SpeechUpstreamError,
  splitSpeechText,
  type SpeechCredentials,
  type SpeechFetch
} from "./google-speech.js";

const speechCredentials: SpeechCredentials = {
  projectId: "copilot-web-test",
  apiKey: "test-speech-api-key"
};
const speechEndpoint = "https://aiplatform.googleapis.com/v1/projects/copilot-web-test/locations/global/publishers/google/models/gemini-3.8-flash-lite-tts:generateContent";

function requestText(body: string): string {
  const parsed = JSON.parse(body) as { contents: Array<{ parts: Array<{ text: string }> }> };
  return parsed.contents[0]?.parts[0]?.text ?? "";
}

function audioResponse(inlineData: { mimeType: string; data: string }): Response {
  return Response.json({ candidates: [{ content: { parts: [{ inlineData }] } }] });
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

test("synthesizes each piece with Gemini TTS via x-goog-api-key and joins the WAV audio in text order", async () => {
  const requests: Array<{ url: string; headers: Record<string, string>; data: object }> = [];
  const fetchImpl: SpeechFetch = async (url, init) => {
    requests.push({ url, headers: init.headers, data: JSON.parse(init.body) as object });
    const text = requestText(init.body);
    if (text.startsWith("a")) {
      // The first piece finishes last, so only ordered concatenation yields "aaaabbbb".
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return audioResponse({ mimeType: "audio/wav", data: wavBase64(Buffer.from(text.slice(0, 4))) });
  };
  const longA = `${"a".repeat(2990)}.`;
  const longB = `${"b".repeat(2990)}.`;

  const audio = await createGoogleSpeech(speechCredentials, fetchImpl).synthesize("de", `${longA} ${longB}`);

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
  assert.ok(requests.every((request) =>
    request.url === speechEndpoint &&
    request.headers["x-goog-api-key"] === "test-speech-api-key" &&
    request.headers["Content-Type"] === "application/json"
  ));
});

test("accepts headerless 16-bit PCM and writes its sample rate into the WAV header", async () => {
  const fetchImpl: SpeechFetch = async () =>
    audioResponse({ mimeType: "audio/L16;codec=pcm;rate=16000", data: Buffer.from("pcmpcmpc").toString("base64") });

  const audio = await createGoogleSpeech(speechCredentials, fetchImpl).synthesize("en", "Hello there.");

  assert.equal(audio.readUInt32LE(24), 16_000);
  assert.equal(audio.subarray(44).toString(), "pcmpcmpc");
});

test("fails without audio when the reply has no audio part", async () => {
  const fetchImpl: SpeechFetch = async () =>
    Response.json({ candidates: [{ content: { parts: [{ text: "I cannot read that." }] } }] });

  await assert.rejects(
    createGoogleSpeech(speechCredentials, fetchImpl).synthesize("en", "Hello."),
    (error: unknown) => error instanceof SpeechUpstreamError && error.status === undefined
  );
});

test("reports upstream failures with the status only, never the spoken text", async () => {
  const fetchImpl: SpeechFetch = async () => new Response("Request had invalid text: secret phrase", { status: 403 });

  await assert.rejects(
    createGoogleSpeech(speechCredentials, fetchImpl).synthesize("en", "secret phrase"),
    (error: unknown) => error instanceof SpeechUpstreamError &&
      error.status === 403 &&
      !error.message.includes("secret phrase")
  );
});

test("reports Google's codes and 403 message, with spoken text and API key removed", async () => {
  const fetchImpl: SpeechFetch = async () => Response.json({
    error: {
      status: "PERMISSION_DENIED",
      message: "Permission 'aiplatform.endpoints.predict' denied for key test-speech-api-key on 'projects/copilot-web-test'. Request had invalid text: secret phrase",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "IAM_PERMISSION_DENIED" }]
    }
  }, { status: 403 });

  await assert.rejects(
    createGoogleSpeech(speechCredentials, fetchImpl).synthesize("en", "secret phrase"),
    (error: unknown) => error instanceof SpeechUpstreamError &&
      error.status === 403 &&
      error.reason === "PERMISSION_DENIED, IAM_PERMISSION_DENIED" &&
      error.detail === "Permission 'aiplatform.endpoints.predict' denied for key [api key] on 'projects/copilot-web-test'. Request had invalid text: [spoken text]"
  );
});

test("omits the message for statuses that can quote the request text", async () => {
  const fetchImpl: SpeechFetch = async () => Response.json({
    error: {
      status: "INVALID_ARGUMENT",
      message: "Request had invalid text: secret phrase",
      details: [{ reason: "API_KEY_INVALID" }]
    }
  }, { status: 400 });

  await assert.rejects(
    createGoogleSpeech(speechCredentials, fetchImpl).synthesize("en", "secret phrase"),
    (error: unknown) => error instanceof SpeechUpstreamError &&
      error.status === 400 &&
      error.reason === "INVALID_ARGUMENT, API_KEY_INVALID" &&
      error.detail === undefined
  );
});

test("reads and scrubs PROJECT_ID and API_SECRET_KEY, rejecting partial or malformed values without echoing secrets", () => {
  const unset: Record<string, string | undefined> = { PROJECT_ID: "   ", API_SECRET_KEY: "" };
  assert.equal(readSpeechCredentials(unset), undefined);
  assert.equal("PROJECT_ID" in unset, false);
  assert.equal("API_SECRET_KEY" in unset, false);

  const valid: Record<string, string | undefined> = {
    PROJECT_ID: " copilot-web-test ",
    API_SECRET_KEY: " secret-key-value "
  };
  assert.deepEqual(readSpeechCredentials(valid), {
    projectId: "copilot-web-test",
    apiKey: "secret-key-value"
  });
  assert.equal("PROJECT_ID" in valid, false);
  assert.equal("API_SECRET_KEY" in valid, false);

  for (const broken of [
    { PROJECT_ID: "copilot-web-test" },
    { API_SECRET_KEY: "SECRET-MATERIAL" },
    { PROJECT_ID: "bad/project", API_SECRET_KEY: "SECRET-MATERIAL" },
    { PROJECT_ID: "copilot-web-test", API_SECRET_KEY: "SECRET-MATERIAL\ninjected" }
  ]) {
    const env: Record<string, string | undefined> = { ...broken };
    assert.throws(
      () => readSpeechCredentials(env),
      (error: unknown) => error instanceof Error && !error.message.includes("SECRET-MATERIAL")
    );
    assert.equal("PROJECT_ID" in env, false);
    assert.equal("API_SECRET_KEY" in env, false);
  }
});

test("sends the selected locale with the chosen voice and tone, omitting a blank tone", async () => {
  const requests: object[] = [];
  const fetchImpl: SpeechFetch = async (_url, init) => {
    requests.push(JSON.parse(init.body) as object);
    return audioResponse({ mimeType: "audio/wav", data: wavBase64(Buffer.from("ok")) });
  };
  const speech = createGoogleSpeech(speechCredentials, fetchImpl);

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
