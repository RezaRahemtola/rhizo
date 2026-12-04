import { createPermit2ApprovalTx, getPermit2AllowanceReadParams } from "@x402/evm/upto/client";
import { decodeFunctionData, erc20Abi, getAddress, maxUint256 } from "viem";
import { BASE_NETWORK, BASE_USDC } from "../src/base/x402client.js";
import { baseAccount } from "../src/base/wallet.js";
import { loadConfig } from "../src/config.js";

// One-time ERC-20 approval of Base USDC to Permit2, required by `upto` payments.
const CANONICAL_PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const PROBE_URL = process.env.PROBE_URL ?? "https://api.libertai.io/v1/chat/completions";
const PROBE_MODEL = process.env.PROBE_MODEL ?? "glm-5.3-flash";

const cfg = loadConfig(process.env);
const { address, publicClient, walletClient } = baseAccount(cfg);

const res = await fetch(PROBE_URL, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: PROBE_MODEL, messages: [{ role: "user", content: "hi" }], max_tokens: 16 }),
});
if (res.status !== 402) throw new Error(`expected a 402 from ${PROBE_URL}, got ${res.status}`);
const required = (await res.json()) as { accepts?: Array<Record<string, any>> };
const upto = required.accepts?.find(
  (a) => a.scheme === "upto" && a.network === BASE_NETWORK && String(a.asset).toLowerCase() === BASE_USDC.toLowerCase(),
);
if (!upto) throw new Error("the 402 offers no upto requirement for Base USDC");
if (upto.extra?.assetTransferMethod !== undefined && upto.extra.assetTransferMethod !== "permit2") {
  throw new Error(`unexpected asset transfer method: ${upto.extra.assetTransferMethod}`);
}

const tx = createPermit2ApprovalTx(BASE_USDC);
const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data: tx.data });
if (functionName !== "approve") throw new Error(`approval calldata calls ${functionName}, not approve`);
const [spender, amount] = args as [string, bigint];
if (getAddress(spender) !== getAddress(CANONICAL_PERMIT2)) throw new Error(`spender ${spender} is not the canonical Permit2`);
if (getAddress(tx.to) !== getAddress(BASE_USDC)) throw new Error(`approval target ${tx.to} is not Base USDC`);

const allowance = (await publicClient.readContract(
  getPermit2AllowanceReadParams({ tokenAddress: BASE_USDC, ownerAddress: address }),
)) as bigint;
console.log(`owner ${address} USDC allowance to Permit2: ${allowance}`);
if (allowance >= maxUint256 / 2n) {
  console.log("already approved, nothing to do");
  process.exit(0);
}

const hash = await walletClient.sendTransaction({ to: tx.to, data: tx.data, value: 0n });
const receipt = await publicClient.waitForTransactionReceipt({ hash });
console.log(`approved Permit2 for ${amount === maxUint256 ? "max" : amount} USDC: ${receipt.status} https://basescan.org/tx/${hash}`);
