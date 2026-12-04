import { parseAbi, type PublicClient } from "viem";

/** EtaBridge (LayerZero V2) on Hedera mainnet, 0.0.9258734. */
export const ETA_BRIDGE = "0xdc038e291d83e218c7bdf549059412ed7ed9133e" as const;
const BASE_EID = 30184;
// OptionsBuilder.addExecutorLzReceiveOption(140000, 0): type 3, executor worker 1, 17 bytes, lzReceive (1), uint128 gas.
export const LZ_OPTIONS = "0x0003010011010000000000000000000000000002" + "22e0";
/** Taken from the bridged amount on top of the native fee. */
export const BRIDGE_PCT_FEE = 0.005;

const ABI = parseAbi([
  "function quote(string symbol, uint256 amount, address receiver, uint32 targetChainId, bytes _options) view returns (uint256 nativeFee)",
]);

export type BridgeQuote = { amountUsdc: number; feeHbar: number; feeUsd: number; feeShare: number; at: string };

/** Native fee in tinybars (the contract quotes in tinybars, not weibars). */
export async function quoteBridgeFeeTinybar(client: Pick<PublicClient, "readContract">, usdcAtomic: bigint, receiver: `0x${string}`): Promise<bigint> {
  return (await client.readContract({
    address: ETA_BRIDGE,
    abi: ABI,
    functionName: "quote",
    args: ["USDC", usdcAtomic, receiver, BASE_EID, LZ_OPTIONS as `0x${string}`],
  })) as bigint;
}

export function bridgeEconomics(amountUsd: number, feeUsd: number): { feeShare: number } {
  if (!(amountUsd > 0)) return { feeShare: Infinity };
  return { feeShare: (feeUsd + amountUsd * BRIDGE_PCT_FEE) / amountUsd };
}
