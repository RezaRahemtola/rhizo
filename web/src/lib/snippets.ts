function hbarOptIn(network: string): string {
  return `
// Pays in USDC by default. To pay in HBAR instead, uncomment:
// client
//   .setSpendControls({
//     allowedAssets: [{ network: "hedera:${network}", asset: "0.0.0", maxAmountPerPayment: "2000000000" }], // 0.0.0 = HBAR, cap 20 HBAR in tinybars
//   })
//   .registerPolicy((_version, offers) => offers.filter((offer) => offer.asset === "0.0.0"));`;
}

export function tsSnippet(apiUrl: string, network: string, model: string): string {
  return `import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

// A funded Hedera account pays for each request.
const signer = createClientHederaSigner(
  process.env.CLIENT_ACCOUNT!,
  PrivateKey.fromStringECDSA(process.env.CLIENT_PRIVATE_KEY!),
  { network: "hedera:${network}" },
);
const client = new x402Client().register("hedera:${network}", new ExactHederaScheme(signer));${hbarOptIn(network)}

const pay = wrapFetchWithPayment(fetch, client);

const res = await pay("${apiUrl}/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: "${model}",
    messages: [{ role: "user", content: "Say hi in 5 words." }],
  }),
});
console.log(res.status, await res.text());
console.log(decodePaymentResponseHeader(res.headers.get("PAYMENT-RESPONSE")!));
`;
}

export function openaiSnippet(apiUrl: string, network: string, model: string): string {
  return `import OpenAI from "openai";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

// A funded Hedera account pays for each request.
const signer = createClientHederaSigner(
  process.env.CLIENT_ACCOUNT!,
  PrivateKey.fromStringECDSA(process.env.CLIENT_PRIVATE_KEY!),
  { network: "hedera:${network}" },
);
const client = new x402Client().register("hedera:${network}", new ExactHederaScheme(signer));${hbarOptIn(network)}

const payingFetch = wrapFetchWithPayment(fetch, client);

const openai = new OpenAI({ baseURL: "${apiUrl}/v1", apiKey: "x402", fetch: payingFetch });
const completion = await openai.chat.completions.create({
  model: "${model}",
  messages: [{ role: "user", content: "Say hi in 5 words." }],
});
console.log(completion.choices[0].message.content);
`;
}

export const openaiInstallSnippet = "pnpm add openai @x402/fetch @x402/hedera";

export const installSnippet = "pnpm add @x402/fetch @x402/hedera";

export function curlSnippet(apiUrl: string, model: string): string {
  return `# List models and prices (free)
curl ${apiUrl}/v1/models

# Without payment, a chat request returns HTTP 402 with the price
curl -i ${apiUrl}/v1/chat/completions \\
  -H "content-type: application/json" \\
  -d '{"model":"${model}","messages":[{"role":"user","content":"hi"}]}'
`;
}

const USDC_SPEND = `// A purchase costs up to $5.25,
// above the client's default $1 cap.
client.setSpendControls({ maxAmountPerPayment: "$5.25" });`;

const HBAR_SPEND = `// HBAR (asset 0.0.0) is opt-in:
// cap 100 HBAR per payment, in tinybars.
client
  .setSpendControls({
    maxAmountPerPayment: "$5.25",
    allowedAssets: [{ network: "hedera:mainnet", asset: "0.0.0", maxAmountPerPayment: "10000000000" }],
  })
  .registerPolicy((_version, offers) => offers.filter((offer) => offer.asset === "0.0.0"));`;

export const computeEnvSnippet = `# Hedera mainnet account that pays
CLIENT_ACCOUNT=0.0.1234567
# Its private key (ECDSA)
CLIENT_PRIVATE_KEY=0x…
# Optional: the address to top up.
# Default: the EVM address of that key.
ALEPH_ADDRESS=0x…`;

export function computeTsSnippet(apiUrl: string, asset: "usdc" | "hbar"): string {
  return `import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

const key = PrivateKey.fromStringECDSA(process.env.CLIENT_PRIVATE_KEY!);
// By default the agent tops up its own key's EVM address.
const ADDRESS = process.env.ALEPH_ADDRESS ?? \`0x\${key.publicKey.toEvmAddress()}\`;
const MIN_DAYS = 7;
const TOP_UP_USD = 1;

const signer = createClientHederaSigner(process.env.CLIENT_ACCOUNT!, key, { network: "hedera:mainnet" });
const client = new x402Client().register("hedera:mainnet", new ExactHederaScheme(signer));
${asset === "usdc" ? USDC_SPEND : HBAR_SPEND}

const pay = wrapFetchWithPayment(fetch, client);

// Free: credits, cost and runway of the address.
const read = await fetch(\`${apiUrl}/compute/balance?address=\${ADDRESS}\`);
if (!read.ok) throw new Error(\`balance: \${read.status} \${await read.text()}\`);
const balance = await read.json();
console.log(balance);

if (balance.runwayDays !== null && balance.runwayDays < MIN_DAYS) {
  const res = await pay("${apiUrl}/compute/credits", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: ADDRESS, usd: TOP_UP_USD }),
  });
  if (!res.ok) throw new Error(\`top-up: \${res.status} \${await res.text()}\`);
  console.log(await res.json());
  // The Hedera payment transaction:
  console.log(decodePaymentResponseHeader(res.headers.get("PAYMENT-RESPONSE")!));
}
`;
}

export const computeOutputSnippet = `{
  "address": "0x…",
  "usd": 1,
  "credits": 1000000,
  "messageHash": "…",
  "alephMessageUrl": "https://api2.aleph.im/api/v0/messages/…",
  "paymentTx": "0x…",
  "note": "credits arrive on the address within a few minutes"
}`;

/** `address` is null when the visitor has not checked one: the placeholder is a valid-format address. */
export function computeCurlSnippet(apiUrl: string, address: string | null): string {
  const a = address ?? "0x0000000000000000000000000000000000000000";
  const note = address ? "" : "# Replace the zero address with your EVM address\n";
  return `${note}# Credits, cost and runway (free)
curl "${apiUrl}/compute/balance?address=${a}"

# Without payment: HTTP 402 with the price
curl -i ${apiUrl}/compute/credits \\
  -H "content-type: application/json" \\
  -d '{"address":"${a}","usd":1}'
`;
}

export const alephCliSnippet = `# Install (macOS; Linux: see the CLI docs)
brew install aleph-im/homebrew-tap/aleph-cli

# Import your Hedera ECDSA key (raw hex, from stdin),
# or make a new one: aleph account create agent
aleph account import agent
aleph account use agent
aleph account show

# Once topped up: create a VM
aleph instance create my-instance \\
  --image ubuntu26 \\
  --size 1vcpu-2gb \\
  --ssh-pubkey-file ~/.ssh/id_ed25519.pub
aleph instance list

# Log in with its IP (user root on Debian images)
ssh ubuntu@<ip>
`;
