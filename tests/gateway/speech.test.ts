import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENABLED_SPEECH, MODELS, SPEECH_MODELS, findModel, speechCostAtomic, toOpenRouterModel } from "../../src/gateway/models.js";
import { quoteAtomic } from "../../src/gateway/pricing.js";
import { audioContentType, audioUrlOf, inlineAudioOf, normalizeSpeechBody } from "../../src/gateway/speech.js";
import { normalizeAnyBody } from "../../src/gateway/x402.js";

const spec = (id: string) => SPEECH_MODELS.find((m) => m.id === id)!.speech!;
const a = (n: number) => "a".repeat(n);

describe("speech catalog", () => {
  it("lists only the enabled speech models", () => {
    const listed = MODELS.filter((m) => m.kind === "speech").map((m) => m.id);
    expect(listed).toEqual(SPEECH_MODELS.filter((m) => ENABLED_SPEECH.has(m.id)).map((m) => m.id));
  });

  it("costs what the upstream 402s asked", () => {
    const flash = spec("elevenlabs/flash-v2.5");
    expect([17, 1000, 1002, 2500].map((n) => speechCostAtomic(flash, n))).toEqual([2000n, 41000n, 41080n, 101000n]);
    const v3 = spec("elevenlabs/v3");
    expect([7, 17, 1000, 5000].map((n) => speechCostAtomic(v3, n))).toEqual([2000n, 2360n, 81000n, 401000n]);
    const seed = spec("bytedance/seed-audio-1.0");
    expect([17, 1000, 1142, 1143, 3000].map((n) => speechCostAtomic(seed, n))).toEqual([6355n, 316000n, 360730n, 361000n, 361000n]);
    const kokoro = spec("hexgrad/kokoro-82m");
    expect([17, 1000, 5000].map((n) => speechCostAtomic(kokoro, n))).toEqual([5000n, 5000n, 5000n]);
  });

  it("publishes audio output and the price of 1000 characters", () => {
    const flash = toOpenRouterModel(SPEECH_MODELS.find((m) => m.id === "elevenlabs/flash-v2.5")!) as any;
    expect(flash.architecture).toEqual({ modality: "text->audio", input_modalities: ["text"], output_modalities: ["audio"] });
    expect(flash.pricing).toEqual({ per_1k_chars: "0.0492" });
    expect(flash.rhizo).toMatchObject({ kind: "speech", networks: ["mainnet"], min_price: "0.005", max_input_chars: 40000, response_formats: ["mp3", "opus", "pcm", "wav"], speed: { min: 0.7, max: 1.2 } });
    expect(flash.rhizo.voices).toContain("sarah");
    const kokoro = toOpenRouterModel(SPEECH_MODELS.find((m) => m.id === "hexgrad/kokoro-82m")!) as any;
    expect(kokoro.supported_parameters).toEqual(["input", "response_format"]);
    expect(kokoro.rhizo.voices).toEqual([]);
  });
});

describe("normalizeSpeechBody", () => {
  beforeAll(() => void MODELS.push(...SPEECH_MODELS));
  afterAll(() => void MODELS.splice(MODELS.length - SPEECH_MODELS.length));

  const flash = { model: "elevenlabs/flash-v2.5", input: "Hello from Rhizo." };

  it("fills the default format and keeps only the fields given", () => {
    expect(normalizeSpeechBody(flash, "mainnet").body).toEqual({ ...flash, response_format: "mp3" });
    expect(normalizeSpeechBody({ ...flash, voice: "george", response_format: "wav", speed: 1.1 }, "mainnet").body).toEqual({
      ...flash,
      voice: "george",
      response_format: "wav",
      speed: 1.1,
    });
    expect(normalizeAnyBody({ ...flash, voice: "sarah" }, "mainnet").body).toEqual({ ...flash, voice: "sarah", response_format: "mp3" });
    expect(normalizeSpeechBody({ model: "hexgrad/kokoro-82m", input: "hi" }, "mainnet").body.response_format).toBe("wav");
  });

  it.each([
    [{ model: "x/y", input: "hi" }, "unknown model"],
    [{ model: "zai/cogview-4", input: "hi" }, "image model, use POST /v1/images/generations"],
    [{ model: "anthropic/claude-haiku-4.5", input: "hi" }, "chat model, use POST /v1/chat/completions"],
    [{ ...flash, input: "  " }, "input is empty"],
    [{ model: "elevenlabs/v3", input: a(5001) }, "at most 5000"],
    [{ model: "bytedance/seed-audio-1.0", input: a(3001) }, "at most 3000"],
    [{ model: "hexgrad/kokoro-82m", input: a(5001) }, "at most 5000"],
    [{ ...flash, input: "😀".repeat(20001) }, "at most 40000"],
    [{ ...flash, voice: "alloy" }, "voice alloy is not available"],
    [{ model: "bytedance/seed-audio-1.0", input: "hi", voice: "sarah" }, "omit voice"],
    [{ ...flash, response_format: "flac" }, "response_format flac"],
    [{ model: "bytedance/seed-audio-1.0", input: "hi", response_format: "opus" }, "response_format opus"],
    [{ model: "hexgrad/kokoro-82m", input: "hi", response_format: "mp3" }, "response_format mp3"],
    [{ ...flash, speed: 2 }, "speed must be between 0.7 and 1.2"],
    [{ model: "hexgrad/kokoro-82m", input: "hi", speed: 1 }, "does not support speed"],
    [{ ...flash, instructions: "whisper" }, "parameter instructions"],
  ])("refuses %j", (body, message) => {
    expect(() => normalizeSpeechBody(body, ["testnet", "mainnet"])).toThrow(message);
  });

  it("refuses speech models off mainnet and quotes them from the catalog", () => {
    expect(() => normalizeSpeechBody(flash, "testnet")).toThrow("unknown model");
    expect(findModel("elevenlabs/flash-v2.5", "testnet")).toBeUndefined();
    const { body, model } = normalizeSpeechBody({ ...flash, input: a(1000) }, "mainnet");
    expect(quoteAtomic(body, model, "mainnet")).toBe(49200n);
  });
});

describe("audio answers", () => {
  it("finds the audio URL or inline bytes of a JSON answer", () => {
    expect(audioUrlOf({ url: "https://blockrun.ai/a.mp3", format: "mp3", characters: 17 })).toBe("https://blockrun.ai/a.mp3");
    expect(audioUrlOf({ data: [{ url: "https://x.test/a.mp3" }] })).toBe("https://x.test/a.mp3");
    expect(audioUrlOf({ url: "http://x.test/a.mp3" })).toBeUndefined();
    expect(Buffer.from(inlineAudioOf({ url: `data:audio/mpeg;base64,${Buffer.from("mp3").toString("base64")}` })!).toString()).toBe("mp3");
    expect(Buffer.from(inlineAudioOf({ b64_json: Buffer.from("wav").toString("base64") })!).toString()).toBe("wav");
    expect(inlineAudioOf({ url: "https://x.test/a.mp3" })).toBeUndefined();
  });

  it("keeps an audio content type from the upstream, else derives it from the format", () => {
    expect(audioContentType("audio/mpeg; charset=binary", "wav")).toBe("audio/mpeg");
    expect(audioContentType("application/octet-stream", "wav")).toBe("audio/wav");
    expect(audioContentType(null, "mp3")).toBe("audio/mpeg");
  });
});
