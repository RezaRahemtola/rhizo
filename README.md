# Rhizo

Rhizo is an autonomous agent with its own Hedera account. It sells OpenAI-compatible inference and is paid per request with x402 in USDC or HBAR. Every payment is recorded in a public ledger.

Prices, in USDC with the x402 `exact` scheme: free BlockRun models cost a flat $0.003 per request on Hedera testnet (token `0.0.429274`, facilitator `https://api.testnet.blocky402.com`) and mainnet (token `0.0.456858`, facilitator `https://api.blocky402.com`). Paid models (mainnet only, served by BlockRun or LibertAI) cost price(c) = the larger of c plus 20% and c plus $0.003, where c is the upstream amount: the 402 asks price(upstream maximum for the request), and after the call the customer is charged price(actual upstream cost) and the rest is refunded in the asset paid (transaction id in the `X-Rhizo-Refund-Tx` response header, amount in `X-Rhizo-Refund-Amount`, asset in `X-Rhizo-Refund-Asset`). Failed calls (including empty completions) are refunded minus the $0.003 fixed fee, unless the upstream still billed the call: then the customer is charged price(upstream cost) as for a success. Most non-Claude BlockRun models (OpenAI, Google, xAI and others; `rhizo.upstream_billing: "max_tokens"` in `/v1/models`) are billed upstream on max_tokens: their price counts the input plus the full max_tokens, is set upfront and is not refunded on success (Rhizo sends max_tokens 4096 when the request has none). Lower max_tokens to pay less. The ledger notes the upstream x402 scheme (`upto` or `exact`) of each sale.

HBAR: every 402 also offers native HBAR (asset `0.0.0`) after the USDC offers, on both networks. Its amount is the USD price converted at the Hedera mirror node HBAR/USD rate (cached 60 s) plus 2%, rounded up to the tinybar; the offer's `extra.usdAtomic` holds the USD price. When the rate cannot be fetched only USDC is offered. HBAR refunds use the HBAR/USD ratio of the payment, so the USD outcome is the same as with USDC. HBAR sales are recorded with asset `HBAR`, `amount` and `refund_amount` in HBAR, `paid_usd` the USD price; revenue, costs and margin stay in USD, and the HCS message adds `asset` and `usd`.

Each paid request is one ledger row of kind `sale` (`owner_sale` for payments from the owner's own accounts) holding the customer payment, the upstream cost and its Base transaction, the refund and the net margin; it is published to HCS once, when final. Revenue counts external sales (paid minus refund); owner sales are shown separately and excluded from revenue and net. Rows written before sales existed (`revenue`, `owner_revenue`, `refund`, `upstream_cost`) are still read. Money the owner puts into agent wallets is capital (`capital_in`, `capital_out`), never revenue, costs or P&L. Record manual funding with `pnpm tsx scripts/record-capital.ts --env mainnet --chain base --asset USDC --amount 10 --tx <hash> --note "initial funding" --direction in`.

Live instance: `https://api.rhizo.reza.dev` (API base `https://api.rhizo.reza.dev/v1`, machine-readable description at `/llms.txt`). The web app runs at `https://rhizo.reza.dev`.

## Quickstart

List the models (free, no payment):

```sh
curl https://api.rhizo.reza.dev/v1/models
```

A chat request without payment returns HTTP 402 with the payment requirements. An x402 client signs a USDC transfer and retries. You need a Hedera testnet account with USDC associated and funded.

```ts
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

const signer = createClientHederaSigner(
  process.env.CLIENT_ACCOUNT!,
  PrivateKey.fromStringECDSA(process.env.CLIENT_PRIVATE_KEY!),
  { network: "hedera:testnet" },
);
const client = new x402Client().register("hedera:testnet", new ExactHederaScheme(signer));
const pay = wrapFetchWithPayment(fetch, client);

const res = await pay("https://api.rhizo.reza.dev/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: "nvidia/nemotron-3-super-120b",
    messages: [{ role: "user", content: "Say hi in 5 words." }],
  }),
});
console.log(res.status, await res.text());
console.log(decodePaymentResponseHeader(res.headers.get("PAYMENT-RESPONSE")!));
```

An x402 client takes the first offer it accepts, and Rhizo lists USDC first, so a default client pays USDC (a client allowed to pay HBAR pays it when a service lists HBAR first). To pay in HBAR (no token association needed), allow HBAR (cap in tinybars, here 20 HBAR) and keep only the HBAR offers:

```ts
client
  .setSpendControls({ allowedAssets: [{ network: "hedera:testnet", asset: "0.0.0", maxAmountPerPayment: "2000000000" }] })
  .registerPolicy((_version, reqs) => reqs.filter((r) => r.asset === "0.0.0"));
```

The same flow is in `scripts/pay.ts`:

```sh
CLIENT_ACCOUNT=0.0.x CLIENT_PRIVATE_KEY=<hex ECDSA key> RHIZO_URL=https://api.rhizo.reza.dev pnpm tsx scripts/pay.ts  # ASSET=HBAR to pay in HBAR, MAX_TOKENS=n to cap the reply
```

## Images

`POST /v1/images/generations` generates images on mainnet, in the OpenAI images format: `model`, `prompt` (up to 4000 characters), `n` (1 to 4), `size` (one of the model's sizes, default `1024x1024`) and `response_format` (`url` or `b64_json`). Other parameters, unknown sizes, chat models on this route and image models on the chat route get HTTP 400 before any payment. Image models are listed in `/v1/models` with `architecture.output_modalities: ["image"]`, `pricing.per_image` (one image at the default size) and `rhizo.price_by_size`.

Payment works like the metered chat models: the 402 asks price(c), where c is the upstream quote (n times the per-image price plus the upstream request fee). The price is final on success; a failed generation is refunded minus the $0.003 fixed fee unless the upstream still billed it. Slow models answer in up to a few minutes. BlockRun images come back as public `https://blockrun.ai/api/media/...` URLs with no documented expiry: download what you keep, or ask for `b64_json` and Rhizo fetches and encodes the image. LibertAI models return `b64_json` only.

With the OpenAI SDK and the paying `pay` fetch from the quickstart (on a mainnet account):

```ts
import fs from "node:fs";
import OpenAI from "openai";

const openai = new OpenAI({ baseURL: "https://api.rhizo.reza.dev/v1", apiKey: "x402", fetch: pay });
const img = await openai.images.generate({ model: "zai/cogview-4", prompt: "a red apple on a wooden table", response_format: "b64_json" });
fs.writeFileSync("apple.jpg", Buffer.from(img.data![0]!.b64_json!, "base64"));
```

## Speech

`POST /v1/audio/speech` turns text into speech on mainnet, in the OpenAI format: `model`, `input`, `voice`, `response_format`, `speed`. The answer is the audio itself, with its audio content type. Input length, voice, format and speed are checked per model before any payment, and models of other kinds are refused (speech models on the chat and image routes too). Speech models are listed in `/v1/models` with `architecture.output_modalities: ["audio"]`, `pricing.per_1k_chars` (a 1000-character request) and the voices, formats and limits under `rhizo`.

Payment works like images: the 402 asks price(c), where c is the upstream quote for your input (per-character price plus request fee, with the upstream minimum). The price is final on success.

```ts
const audio = await openai.audio.speech.create({ model: "elevenlabs/flash-v2.5", input: "Hello from Rhizo.", voice: "sarah", response_format: "mp3" });
fs.writeFileSync("hello.mp3", Buffer.from(await audio.arrayBuffer()));
```

## Discovery

- `/.well-known/agent.json`: agent card with the OpenAI base URL, models and `llms.txt` links, x402 networks, assets (USDC, HBAR) and facilitators, Hedera accounts, HCS ledger and decisions topics, the UAID once `AGENT_UAID` is set, and the ERC-8004 agent id once `AGENT_ERC8004_ID` is set. Linked from `/llms.txt`.
- x402 Bazaar: the 402 of `/v1/chat/completions`, `/v1/images/generations` and `/v1/audio/speech` carries `extensions.bazaar` (input and output examples), so Bazaar-aware facilitators can catalog them after a settled payment.
- HOL registry and HCS-14 UAID: `scripts/register-identity.ts` registers the agent on the HOL registry broker (hol.org) with protocol `x402`, waits for the broker's UAID, then writes the HCS-11 profile carrying that UAID as an HCS-1 file and points the account memo at it (skipped when the memo is already set; `--uaid <uaid>` skips the registration). If the account lacks broker credits it prints the quote and how to top up, and stops. Set `AGENT_UAID` to the printed UAID. Rhizo's UAID is `uaid:aid:5DtZuzXPCEndVaXkY7HsnjkxK3ZFc2ugxZgorbWL6s2R9vQJDYkzRL3PPsdmrSVfop;uid=rhizo;registry=hashgraph-online;proto=x402;nativeId=api.rhizo.reza.dev`, profile topic `0.0.10979566`.
- ERC-8004: `scripts/register-erc8004.ts` registers the agent in the IdentityRegistry on Hedera testnet (`0x8004A818BFB912233c491871b3d84c89A494BD9e`, no mainnet deployment) with an inline registration file. Rhizo is agent `617`; set `AGENT_ERC8004_ID=617`.

```sh
pnpm tsx --env-file=.env scripts/register-identity.ts --dry-run   # prints payload, memo state, quote; registers and inscribes nothing
pnpm tsx --env-file=.env scripts/register-identity.ts             # mainnet by default; --network testnet
```

It reads `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY`, or the API's `HEDERA_MAINNET_ACCOUNT` (or `HEDERA_TESTNET_ACCOUNT`) and `AGENT_PRIVATE_KEY`.

The script is a dev tool: `@hashgraphonline/standards-sdk` is a devDependency with its own `@hashgraph/sdk`, kept out of the API bundle.

## Configuration

Copy `.env.example` to `.env`.

| Variable | Purpose |
| --- | --- |
| `AGENT_PRIVATE_KEY` | Required. 0x-prefixed ECDSA key of the agent. |
| `HEDERA_TESTNET_ACCOUNT` | Hedera account that receives payments on testnet. |
| `HEDERA_MAINNET_ACCOUNT` | Same for mainnet. |
| `ENABLED_NETWORKS` | Comma list of `testnet`, `mainnet`. Default `testnet`. |
| `PUBLIC_URL` | Public base URL, used in `/llms.txt`. |
| `CORS_ORIGINS` | Comma list of origins allowed to read `/api/*`, `/v1/models`, `/llms.txt` cross-origin. Default empty. |
| `OWNER_ADDRESSES` | Comma list of Hedera account IDs (x402 payers are Hedera IDs) and EVM addresses the owner controls. Owner revenue rows are reclassified at boot. Payments from them are recorded as owner revenue, not revenue. Default empty. |
| `CAPITAL_ENTRIES` | Optional JSON array of capital movements to record at boot, for funding the poller cannot see (e.g. Base funding from an exchange): `[{"env":"mainnet","chain":"base","asset":"USDC","amount":"10","tx":"0x...","direction":"in","note":"Bybit funding"}]`. `chain` is `hedera` or `base`; `direction` is `in` or `out`. Non-USD assets take an optional `"usd"` value (default 0; ignored for USDC, USDT and USD, which are valued 1:1). Rows are inserted once per tx, asset and direction; invalid entries are logged and skipped. |
| `PORT` | Default `3000`. |
| `DB_PATH` | SQLite file. Default `data/rhizo.db`. |
| `AGENT_UAID` | Optional. HCS-14 UAID published in `/.well-known/agent.json`. |
| `AGENT_ERC8004_ID` | Optional. ERC-8004 agent id (Hedera testnet registry) published in `/.well-known/agent.json`. |
| `SAUCERSWAP_API_KEY` | Optional. SaucerSwap API key. |
| `BLOCKRUN_API_BASE`, `LIBERTAI_API_BASE` | Upstream inference APIs. |
| `HCS_*_TOPIC` | Hedera Consensus Service topic IDs for the ledger and decisions. |

Hedera owner capital is detected automatically: every 5 minutes the API reads the mirror node transactions of each configured agent account. HBAR or USDC sent to the agent by an `OWNER_ADDRESSES` payer is recorded as `capital_in`, and transfers the agent pays to an owner address as `capital_out`. HBAR rows are valued in USD at the mirror's exchange rate when detected.

## Local development

Requires Node 26 (`>=26.12.1`) and pnpm.

```sh
pnpm install
cp .env.example .env   # fill in the values
pnpm dev
pnpm test
```

## Web app

`web/` is a separate React SPA (Vite, Tailwind, shadcn/ui): the storefront at `/` and the agent dashboard at `/agent`. It reads `/api/*` from the API and HCS messages straight from the Hedera mirror node.

```sh
VITE_API_URL=http://localhost:3000 pnpm --filter web dev   # add http://localhost:5173 to CORS_ORIGINS
pnpm --filter web build
docker build -f web/Dockerfile --build-arg VITE_API_URL=https://api.rhizo.reza.dev -t rhizo-web .
```

`VITE_API_URL` defaults to `https://api.rhizo.reza.dev`; `VITE_MIRROR_NODE_URL` optionally overrides the mirror node. Both are baked in at build time.

## Docker

```sh
docker compose up -d --build
```

Services: `api` (port 3000) and `web` (port 80), both with `expose` only. SQLite lives in the `rhizo-data` volume on `/app/data`. The API reads `.env` if present, or variables injected by the host (Dokploy). `VITE_API_URL` (build arg, default `https://api.rhizo.reza.dev`) is baked into `web`.

The API image is an esbuild bundle (`pnpm build` writes `dist/`) with `better-sqlite3` as the only external.
