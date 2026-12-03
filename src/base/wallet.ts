import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import type { Config } from "../config.js";

export function baseAccount(cfg: Pick<Config, "agentKey" | "baseRpcUrl">) {
  const account = privateKeyToAccount(cfg.agentKey);
  const transport = http(cfg.baseRpcUrl);
  return {
    address: account.address,
    account,
    walletClient: createWalletClient({ account, chain: base, transport }),
    publicClient: createPublicClient({ chain: base, transport }),
  };
}
