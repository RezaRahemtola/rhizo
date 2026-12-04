export function tsSnippet(apiUrl: string, network: string, model: string): string {
  return `import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

// A Hedera account with USDC associated and funded pays for each request.
const signer = createClientHederaSigner(
  process.env.CLIENT_ACCOUNT!,
  PrivateKey.fromStringECDSA(process.env.CLIENT_PRIVATE_KEY!),
  { network: "hedera:${network}" },
);
const client = new x402Client().register("hedera:${network}", new ExactHederaScheme(signer));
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

// A Hedera account with USDC associated and funded pays for each request.
const signer = createClientHederaSigner(
  process.env.CLIENT_ACCOUNT!,
  PrivateKey.fromStringECDSA(process.env.CLIENT_PRIVATE_KEY!),
  { network: "hedera:${network}" },
);
const client = new x402Client().register("hedera:${network}", new ExactHederaScheme(signer));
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

export function hbarSnippet(network: string): string {
  return `// Opt in to HBAR (clients pay USDC by default).
client
  .setSpendControls({
    allowedAssets: [
      {
        network: "hedera:${network}",
        asset: "0.0.0", // HBAR
        maxAmountPerPayment: "2000000000", // tinybars (20 HBAR)
      },
    ],
  })
  .registerPolicy((_v, reqs) =>
    reqs.filter((r) => r.asset === "0.0.0"),
  );
`;
}
