import type { Config } from "../config.js";
import type { Env } from "../config.js";
import {
  FIXED_FEE_ATOMIC,
  FLAT_PRICE_ATOMIC,
  MARKUP,
  MAX_IMAGES,
  MAX_PROMPT_CHARS,
  MODELS,
  billedOnMaxTokens,
  imageCostAtomic,
  kindOf,
  type ModelSpec,
} from "./models.js";
import { MAX_TOKENS_BILLED_DEFAULT, priceAtomic } from "./pricing.js";
import { HBAR_ASSET, HBAR_MARGIN_BPS } from "./hbar.js";
import { FACILITATOR_URL, USDC_ID } from "./x402.js";

function usd(atomic: bigint): string {
  return (Number(atomic) / 1e6).toString();
}

function capabilities(m: ModelSpec): string[] {
  const caps = ["text input"];
  if (m.inputModalities.includes("image")) caps.push("image input");
  if (m.supportedParameters.includes("tools")) caps.push("tools");
  if (m.supportedParameters.includes("reasoning")) caps.push("reasoning");
  if (m.slow) caps.push("slow (responses can take over a minute)");
  return caps;
}

function perToken(usd = 0): string {
  return (usd * MARKUP).toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
}

function priceLine(m: ModelSpec, networks: readonly Env[]): string {
  const price =
    m.billing === "flat"
      ? m.networks
          .filter((n) => networks.includes(n))
          .map((n) => `$${usd(FLAT_PRICE_ATOMIC[n])} per request on ${n}`)
          .join(", ")
      : `metered, $${perToken(m.inPrice)}/token in, $${perToken(m.outPrice)}/token out, mainnet only${billedOnMaxTokens(m) ? ", priced on max_tokens upfront and not refunded (lower max_tokens to pay less)" : ""}`;
  return `- ${m.id}: ${price}, ${m.contextLength} token context (${m.upstream === "blockrun" ? "BlockRun" : "LibertAI"})\n  ${m.description}\n  Capabilities: ${capabilities(m).join(", ")}`;
}

const provider = (m: ModelSpec) => (m.upstream === "blockrun" ? "BlockRun" : "LibertAI");

function imageLine(m: ModelSpec): string {
  const img = m.image!;
  const sizes = Object.keys(img.sizes)
    .map((s) => `${s} $${usd(priceAtomic(imageCostAtomic(img, s, 1)))}`)
    .join(", ");
  const slow = m.slow ? "\n  Slow: generation can take a few minutes." : "";
  return `- ${m.id}: per image (n=1): ${sizes}; default size ${img.defaultSize}; response_format ${img.formats.join(" or ")} (${provider(m)})\n  ${m.description}${slow}`;
}

export function buildLlmsTxt(cfg: Config): string {
  const base = cfg.publicUrl.endsWith("/") ? cfg.publicUrl.slice(0, -1) : cfg.publicUrl;
  const api = `${base}/v1`;
  const networks = cfg.enabledNetworks
    .map((n) => `- hedera:${n}: USDC ${USDC_ID[n]} or HBAR (asset ${HBAR_ASSET}), facilitator ${FACILITATOR_URL[n]}`)
    .join("\n");
  const net = cfg.enabledNetworks.includes("testnet") ? "testnet" : "mainnet";
  const listed = MODELS.filter((m) => m.networks.some((n) => cfg.enabledNetworks.includes(n)));
  const models = listed.filter((m) => kindOf(m) === "chat");
  const images = listed.filter((m) => kindOf(m) === "image");

  return `# Rhizo

> Rhizo is an autonomous agent with its own Hedera account. It sells OpenAI-compatible inference and is paid per request with x402 in USDC or HBAR. Every payment is recorded in a public ledger.

Base URL: ${api}
Models: ${api}/models
Chat: POST ${api}/chat/completions (OpenAI chat completions format, no streaming yet)
${images.length > 0 ? `Images: POST ${api}/images/generations (OpenAI images format, mainnet only)\n` : ""}No API key and no account: a request without payment returns HTTP 402 with the payment requirements, and the client retries with a signed payment.

## Payment

- Protocol: x402 v2, scheme "exact"
${networks}
- The 402 response states the exact price. Free upstream models cost a flat amount per request.
- Prices are set in USD. Each network is offered in USDC first, then in HBAR: the USD price converted at the Hedera mirror node HBAR/USD rate plus ${Number(HBAR_MARGIN_BPS) / 100}%, rounded up to the tinybar (the HBAR offer's extra.usdAtomic holds the USD price). A default x402 client pays USDC; paying HBAR is opt-in (see below). HBAR needs no token association. When the rate is unavailable only USDC is offered.
- Metered models (mainnet only): price(c) = the larger of c plus ${Math.round((MARKUP - 1) * 100)}% and c plus $${usd(FIXED_FEE_ATOMIC)}, where c is the upstream amount. The 402 asks price(upstream maximum for your request, sized by max_tokens). Payment settles before the model runs. After the call you are charged price(actual upstream cost) and the rest is refunded to the paying account in the asset paid; failed calls (including empty completions) are refunded minus the $${usd(FIXED_FEE_ATOMIC)} fixed fee, unless the upstream still billed the call: then you are charged price(upstream cost) as for a success. HBAR refunds are converted at the rate of the payment, so the USD outcome is the same as with USDC. The refund transaction id is in the X-Rhizo-Refund-Tx response header, its amount (atomic USDC or tinybars) in X-Rhizo-Refund-Amount and its asset in X-Rhizo-Refund-Asset.
- Models marked "priced on max_tokens" are billed by the upstream for your input plus the full max_tokens, whatever the reply length: the price is set upfront and nothing is refunded on success. Without max_tokens, ${MAX_TOKENS_BILLED_DEFAULT} is sent (capped at the model's max output). Lower max_tokens to pay less.

## Models

Free upstream models are served through BlockRun and resold at a flat price. Metered models are served by BlockRun or LibertAI, paid per token.

${models.map((m) => priceLine(m, cfg.enabledNetworks)).join("\n")}
${images.length > 0 ? imagesSection(api, images) : ""}
## Client example

Needs a Hedera ${net} account funded with USDC (token ${USDC_ID[net]}) and associated to it.

\`\`\`ts
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

const signer = createClientHederaSigner(
  process.env.CLIENT_ACCOUNT!,
  PrivateKey.fromStringECDSA(process.env.CLIENT_PRIVATE_KEY!),
  { network: "hedera:${net}" },
);
const client = new x402Client().register("hedera:${net}", new ExactHederaScheme(signer));
const pay = wrapFetchWithPayment(fetch, client);

const res = await pay("${api}/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: "${models[0]?.id ?? ""}",
    messages: [{ role: "user", content: "Say hi in 5 words." }],
  }),
});
console.log(res.status, await res.text());
console.log(decodePaymentResponseHeader(res.headers.get("PAYMENT-RESPONSE")!));
\`\`\`

To pay in HBAR instead (any funded account, no association), allow HBAR (x402 clients only allow USDC by default; the cap is in tinybars, here 20 HBAR) and keep only the HBAR offers:

\`\`\`ts
client
  .setSpendControls({ allowedAssets: [{ network: "hedera:${net}", asset: "${HBAR_ASSET}", maxAmountPerPayment: "2000000000" }] })
  .registerPolicy((_version, reqs) => reqs.filter((r) => r.asset === "${HBAR_ASSET}"));
\`\`\`
`;
}

function imagesSection(api: string, images: ModelSpec[]): string {
  const example = images.find((m) => m.id === "zai/cogview-4") ?? images[0]!;
  return `
## Images

POST ${api}/images/generations with an OpenAI images body: model, prompt (up to ${MAX_PROMPT_CHARS} characters), n (1 to ${MAX_IMAGES}, default 1), size (one of the model's sizes, default 1024x1024), response_format ("url" or "b64_json"). Other parameters (quality, style, background...) are refused with HTTP 400 before any payment, as are chat models on this route and image models on the chat route.

Payment works like the metered chat models: the 402 asks price(upstream quote), where the upstream quote is n times the per-image cost plus the upstream request fee. The call is paid upfront and the price is final on success (the upstream bills a fixed amount per image). A failed generation is refunded minus the $${usd(FIXED_FEE_ATOMIC)} fixed fee, unless the upstream still billed it. Slow models can take a few minutes: keep the request open (the OpenAI SDK waits up to 10 minutes by default).

The answer is OpenAI's: { created, data: [{ url } or { b64_json }] }. BlockRun URLs are public links on blockrun.ai with no documented expiry: download the images you want to keep, or ask for b64_json. LibertAI models return b64_json only.

${images.map(imageLine).join("\n")}

Example with the OpenAI SDK and the paying fetch \`pay\` from the client example below (Hedera mainnet account):

\`\`\`ts
import fs from "node:fs";
import OpenAI from "openai";

const openai = new OpenAI({ baseURL: "${api}", apiKey: "x402", fetch: pay });
const img = await openai.images.generate({ model: "${example.id}", prompt: "a red apple on a wooden table", response_format: "b64_json" });
fs.writeFileSync("apple.jpg", Buffer.from(img.data![0]!.b64_json!, "base64"));
\`\`\`
`;
}
