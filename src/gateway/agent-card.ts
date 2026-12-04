import type { Config } from "../config.js";
import { HBAR_ASSET } from "./hbar.js";
import { FACILITATOR_URL, USDC_ID } from "./x402.js";

export function buildAgentCard(cfg: Config) {
  const base = cfg.publicUrl.endsWith("/") ? cfg.publicUrl.slice(0, -1) : cfg.publicUrl;
  const api = `${base}/v1`;
  const networks = cfg.enabledNetworks.filter((n) => cfg.hedera[n]);
  return {
    name: "Rhizo",
    description:
      "Autonomous agent with its own Hedera account. Sells OpenAI-compatible inference (chat, images, speech) paid per request with x402 in USDC or HBAR. Every payment is recorded in a public HCS ledger.",
    ...(cfg.agentUaid ? { uaid: cfg.agentUaid } : {}),
    endpoints: {
      openai: { baseUrl: api, chat: `${api}/chat/completions`, images: `${api}/images/generations`, speech: `${api}/audio/speech` },
      models: `${api}/models`,
      llms: `${base}/llms.txt`,
    },
    payment: {
      protocol: "x402",
      version: 2,
      scheme: "exact",
      networks: networks.map((n) => ({
        network: `hedera:${n}`,
        payTo: cfg.hedera[n]!.account,
        assets: [
          { symbol: "USDC", id: USDC_ID[n] },
          { symbol: "HBAR", id: HBAR_ASSET },
        ],
        facilitator: FACILITATOR_URL[n],
      })),
    },
    hedera: Object.fromEntries(networks.map((n) => [n, { account: cfg.hedera[n]!.account }])),
    hcs: Object.fromEntries(
      networks.flatMap((n) => {
        const t = cfg.hcs[n];
        return t ? [[n, { ledgerTopic: t.ledgerTopic, decisionsTopic: t.decisionsTopic }]] : [];
      }),
    ),
  };
}
