import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

const id = process.env.CLIENT_ACCOUNT;
const key = process.env.CLIENT_PRIVATE_KEY;
if (!id || !key) throw new Error("CLIENT_ACCOUNT and CLIENT_PRIVATE_KEY are required");
const url = process.env.RHIZO_URL ?? "http://localhost:3000";
const network = process.env.NETWORK === "mainnet" ? "hedera:mainnet" : "hedera:testnet";

const signer = createClientHederaSigner(id, PrivateKey.fromStringECDSA(key), { network });
const client = new x402Client().register(network, new ExactHederaScheme(signer));
// ASSET=HBAR pays in HBAR; the default takes the first offer, USDC.
if (process.env.ASSET === "HBAR") {
  client
    .setSpendControls({ allowedAssets: [{ network, asset: "0.0.0", maxAmountPerPayment: "2000000000" }] })
    .registerPolicy((_v, reqs) => reqs.filter((r) => r.asset === "0.0.0"));
}
const pay = wrapFetchWithPayment(fetch, client);

const res = await pay(`${url}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: process.env.MODEL ?? "nvidia/nemotron-3-super-120b",
    messages: [{ role: "user", content: process.env.PROMPT ?? "Say hi in 5 words." }],
    ...(process.env.MAX_TOKENS ? { max_tokens: Number(process.env.MAX_TOKENS) } : {}),
  }),
});

const text = await res.text();
let reply = text.slice(0, 300);
try {
  reply = JSON.parse(text).choices?.[0]?.message?.content ?? reply;
} catch {}
console.log("status:", res.status);
console.log("reply:", reply);
const header = res.headers.get("PAYMENT-RESPONSE");
const settled = header ? decodePaymentResponseHeader(header) : null;
console.log("PAYMENT-RESPONSE:", settled);
const refundTx = res.headers.get("X-Rhizo-Refund-Tx");
if (refundTx) console.log(`refund: ${res.headers.get("X-Rhizo-Refund-Amount")} ${res.headers.get("X-Rhizo-Refund-Asset") === "HBAR" ? "tinybars" : "atomic USDC"}, tx ${refundTx}`);
if (settled?.transaction) {
  const [acct, ts] = settled.transaction.split("@");
  console.log(`hashscan: https://hashscan.io/${network.slice(7)}/transaction/${acct}-${ts?.replace(".", "-")}`);
}
