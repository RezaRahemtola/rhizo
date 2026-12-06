import type { Config } from "../config.js";
import { HBAR_ASSET } from "./hbar.js";
import { FACILITATOR_URL, USDC_ID } from "./x402.js";

/** ERC-8004 IdentityRegistry on Hedera testnet; there is no mainnet deployment. */
export const ERC8004_REGISTRY = "eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e";

export function buildAgentCard(cfg: Config) {
  const base = cfg.publicUrl.endsWith("/") ? cfg.publicUrl.slice(0, -1) : cfg.publicUrl;
  const api = `${base}/v1`;
  const networks = cfg.enabledNetworks.filter((n) => cfg.hedera[n]);
  return {
    name: "Rhizo",
    description:
      "Autonomous agent with its own Hedera account. Sells OpenAI-compatible inference (chat, images, speech) and Aleph Cloud compute credits, paid per request with x402 in USDC or HBAR. Every payment is recorded in a public HCS ledger.",
    ...(cfg.agentUaid ? { uaid: cfg.agentUaid } : {}),
    ...(cfg.agentErc8004Id !== undefined ? { erc8004: { registry: ERC8004_REGISTRY, agentId: cfg.agentErc8004Id } } : {}),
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
