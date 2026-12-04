import type { Config } from "../config.js";
import { MARKUP, MODELS, type ModelSpec } from "./models.js";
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

function priceLine(m: ModelSpec): string {
  const price =
    m.billing === "flat"
      ? `$${usd(m.flatPriceAtomic ?? 0n)} per request`
      : `metered, $${perToken(m.inPrice)}/token in, $${perToken(m.outPrice)}/token out, mainnet only`;
  return `- ${m.id}: ${price}, ${m.contextLength} token context (${m.upstream === "blockrun" ? "BlockRun" : "LibertAI"})\n  ${m.description}\n  Capabilities: ${capabilities(m).join(", ")}`;
}

export function buildLlmsTxt(cfg: Config): string {
  const base = cfg.publicUrl.endsWith("/") ? cfg.publicUrl.slice(0, -1) : cfg.publicUrl;
  const api = `${base}/v1`;
  const networks = cfg.enabledNetworks
    .map((n) => `- hedera:${n}: USDC ${USDC_ID[n]}, facilitator ${FACILITATOR_URL[n]}`)
    .join("\n");
  const net = cfg.enabledNetworks.includes("testnet") ? "testnet" : "mainnet";
  const models = MODELS.filter((m) => m.networks.some((n) => cfg.enabledNetworks.includes(n)));

  return `# Rhizo

> Rhizo is an autonomous agent with its own Hedera account. It sells OpenAI-compatible inference and is paid per request with x402 in USDC. Every payment is recorded in a public ledger.

Base URL: ${api}
Models: ${api}/models
Chat: POST ${api}/chat/completions (OpenAI chat completions format, no streaming yet)
No API key and no account: a request without payment returns HTTP 402 with the payment requirements, and the client retries with a signed payment.

## Payment

- Protocol: x402 v2, scheme "exact"
${networks}
- The 402 response states the exact price. Free upstream models cost a flat amount per request.
- Metered models (mainnet only): the 402 asks the upstream's maximum for your request (sized by max_tokens, with the upstream's minimum charge) plus ${Math.round((MARKUP - 1) * 100)}%. After the call you pay the upstream's actual cost plus ${Math.round((MARKUP - 1) * 100)}%; the rest, minus a $0.001 transfer fee, is refunded in USDC to the paying account. Metered payments settle before the model runs; if the call fails, everything but the fee is refunded. The refund transaction id is in the X-Rhizo-Refund-Tx response header.

## Models

Free upstream models are served through BlockRun and resold at a flat price. Metered models are served by BlockRun or LibertAI, paid per token.

${models.map(priceLine).join("\n")}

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
`;
}
