import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../../src/gateway/errors.js";
import { imagesOf, normalizeImageBody, toOpenAiImages } from "../../src/gateway/images.js";
import { MAX_IMAGES, MAX_PROMPT_CHARS } from "../../src/gateway/models.js";
import { normalizeBody, quoteAtomic } from "../../src/gateway/pricing.js";

const ok = (raw: object) => normalizeImageBody(raw, ["testnet", "mainnet"]);
const status400 = (fn: () => unknown, message: RegExp) => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(400);
    expect(JSON.stringify((err as HttpError).body)).toMatch(message);
    return;
  }
  throw new Error("expected a 400");
};

describe("normalizeImageBody", () => {
  it("fills n, size and response_format with the model's defaults", () => {
    expect(ok({ model: "zai/cogview-4", prompt: "an apple" }).body).toEqual({
      model: "zai/cogview-4",
      prompt: "an apple",
      n: 1,
      size: "1024x1024",
      response_format: "url",
    });
    expect(ok({ model: "alibaba/z-image-turbo", prompt: "x" }).body.response_format).toBe("b64_json");
    expect(ok({ model: "zai/cogview-4", prompt: "x", n: MAX_IMAGES, size: "512x512", user: "u1" }).body).toMatchObject({ n: MAX_IMAGES, size: "512x512" });
  });

  it("refuses bad requests with clear 400s", () => {
    status400(() => ok({ model: "nope/nope", prompt: "x" }), /unknown model: nope\/nope/);
    status400(() => ok({ model: "zai/cogview-4" }), /at prompt/);
    status400(() => ok({ model: "zai/cogview-4", prompt: "   " }), /at prompt/);
    status400(() => ok({ model: "zai/cogview-4", prompt: "a".repeat(MAX_PROMPT_CHARS + 1) }), /at prompt/);
    status400(() => ok({ model: "zai/cogview-4", prompt: "x", n: 0 }), /at n/);
    status400(() => ok({ model: "zai/cogview-4", prompt: "x", n: MAX_IMAGES + 1 }), /at n/);
    status400(() => ok({ model: "zai/cogview-4", prompt: "x", n: 1.5 }), /at n/);
    status400(() => ok({ model: "zai/cogview-4", prompt: "x", size: "256x256" }), /size 256x256 is not supported.*512x512/);
    status400(() => ok({ model: "zai/cogview-4", prompt: "x", quality: "hd" }), /parameter quality is not supported/);
    status400(() => ok({ model: "zai/cogview-4", prompt: "x", response_format: "png" }), /at response_format/);
    status400(() => ok({ model: "alibaba/z-image-turbo", prompt: "x", response_format: "url" }), /response_format url is not supported/);
  });

  it("refuses chat models on the images route and image models on the chat route", () => {
    status400(() => ok({ model: "anthropic/claude-haiku-4.5", prompt: "x" }), /chat model, use POST \/v1\/chat\/completions/);
    status400(
      () => normalizeBody({ model: "zai/cogview-4", messages: [{ role: "user", content: "x" }] }, "mainnet"),
      /image model, use POST \/v1\/images\/generations/,
    );
  });

  it("prices from the catalog as price(n * size price + request fee)", () => {
    const { body, model } = ok({ model: "openai/gpt-image-1", prompt: "x", n: 2, size: "1536x1024" });
    // upstream 2 * 40000 + 1000 = 81000; price = max(ceil(81000 * 1.2), 84000) = 97200
    expect(quoteAtomic(body, model, "mainnet")).toBe(97200n);
  });
});

describe("imagesOf", () => {
  it("needs n https urls or base64 images", () => {
    expect(imagesOf({ data: [{ url: "https://x/a.png", backed_up: true }] }, 1)).toEqual([{ url: "https://x/a.png" }]);
    expect(imagesOf({ data: [{ b64_json: "AAAA", revised_prompt: "p" }] }, 1)).toEqual([{ b64_json: "AAAA", revised_prompt: "p" }]);
    expect(imagesOf({ data: [{ url: "https://x/a.png" }] }, 2)).toBeUndefined();
    expect(imagesOf({ data: [{ url: "http://x/a.png" }] }, 1)).toBeUndefined();
    expect(imagesOf({ data: [{}] }, 1)).toBeUndefined();
    expect(imagesOf({ choices: [] }, 1)).toBeUndefined();
  });
});

describe("toOpenAiImages", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  it("keeps urls for url and converts them to base64 for b64_json", async () => {
    const fetchImpl = vi.fn(async () => new Response(png)) as unknown as typeof fetch;
    expect(await toOpenAiImages([{ url: "https://x/a.png" }], "url", 7, fetchImpl)).toEqual({ created: 7, data: [{ url: "https://x/a.png" }] });
    expect(await toOpenAiImages([{ url: "https://x/a.png" }], "b64_json", 7, fetchImpl)).toEqual({ created: 7, data: [{ b64_json: png.toString("base64") }] });
    expect(await toOpenAiImages([{ b64_json: "AAAA" }], "b64_json", 7, fetchImpl)).toEqual({ created: 7, data: [{ b64_json: "AAAA" }] });
  });

  it("falls back to the url when the image cannot be fetched", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => new Response("gone", { status: 404 })) as unknown as typeof fetch;
    expect(await toOpenAiImages([{ url: "https://x/a.png" }], "b64_json", 7, fetchImpl)).toEqual({ created: 7, data: [{ url: "https://x/a.png" }] });
  });
});
