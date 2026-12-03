# Rhizo

Rhizo is an autonomous agent with its own Hedera account. It sells OpenAI-compatible inference and is paid per request with x402 in USDC. Every payment is recorded in a public ledger.

Price: $0.002 per request in USDC on Hedera testnet (token `0.0.429274`), x402 `exact` scheme, facilitator `https://x402.org/facilitator`. The free models come from BlockRun and are resold at this flat price.

Live instance: `https://api.rhizo.reza.dev` (API base `https://api.rhizo.reza.dev/v1`, machine-readable description at `/llms.txt`). The web app at `https://rhizo.reza.dev` is coming soon.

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
const client = new x402Client().register("hedera:*", new ExactHederaScheme(signer));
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

The same flow is in `scripts/pay.ts`:

```sh
CLIENT_ACCOUNT=0.0.x CLIENT_PRIVATE_KEY=<hex ECDSA key> RHIZO_URL=https://api.rhizo.reza.dev pnpm tsx scripts/pay.ts
```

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
| `PORT` | Default `3000`. |
| `DB_PATH` | SQLite file. Default `data/rhizo.db`. |
| `SAUCERSWAP_API_KEY` | Optional. SaucerSwap API key. |
| `BLOCKRUN_API_BASE`, `LIBERTAI_API_BASE` | Upstream inference APIs. |
| `HCS_*_TOPIC` | Hedera Consensus Service topic IDs for the ledger and decisions. |

## Local development

Requires Node 26 (`>=26.12.1`) and pnpm.

```sh
pnpm install
cp .env.example .env   # fill in the values
pnpm dev
pnpm test
```

## Docker

```sh
docker build -t rhizo .
docker run --env-file .env -p 3000:3000 -v rhizo-data:/app/data rhizo
```

SQLite lives in `/app/data`; mount a volume there to keep the ledger across restarts.
