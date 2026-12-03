import type { Env } from "./config.js";

// Hedera transaction IDs look like 0.0.123@1700000000.123456789; HashScan wants 0.0.123-1700000000-123456789.
export function hashscanTx(env: Env, txId: string): string {
  const [account, ts] = txId.split("@");
  const id = ts ? `${account}-${ts.replace(".", "-")}` : txId;
  return `https://hashscan.io/${env}/transaction/${id}`;
}

export function basescanTx(hash: string): string {
  return `https://basescan.org/tx/${hash}`;
}

export function hyperliquidTx(hash: string): string {
  return `https://app.hyperliquid.xyz/explorer/tx/${hash}`;
}
