import { encodeFunctionData, erc20Abi, parseAbi, type PublicClient } from "viem";

/**
 * EtaBridge (LayerZero V2 OApp) on Hedera mainnet, 0.0.9258734. Source verified on Sourcify (chain 295, exact match):
 * lock and release, so the Base side pays out from its own USDC balance.
 */
export const ETA_BRIDGE = "0xdc038e291d83e218c7bdf549059412ed7ed9133e" as const;
export const ETA_BRIDGE_ID = "0.0.9258734";
/** Its Base peer (`peers(30184)`), which releases the USDC on Base. */
export const ETA_BRIDGE_BASE = "0xce320bf7e7e29d22b8cf211f3af6a717537a8e2e" as const;
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;
export const BASE_EID = 30184;
// OptionsBuilder.addExecutorLzReceiveOption(140000, 0): type 3, executor worker 1, 17 bytes, lzReceive (1), uint128 gas.
export const LZ_OPTIONS = "0x0003010011010000000000000000000000000002" + "22e0";
/** Taken from the bridged amount on top of the native fee (`feeBasisPoints` 50). */
export const BRIDGE_PCT_FEE = 0.005;
/** Executor backstop for the Hedera fees of approve (~1.06 HBAR) + bridgeTokens (~330k gas), kept on top of the native fee. */
export const BRIDGE_GAS_HBAR = 1.7;

export const BRIDGE_ABI = parseAbi([
  "function quote(string symbol, uint256 amount, address receiver, uint32 targetChainId, bytes _options) view returns (uint256 nativeFee)",
  "struct MessagingFee { uint256 nativeFee; uint256 lzTokenFee; }",
  "struct MessagingReceipt { bytes32 guid; uint64 nonce; MessagingFee fee; }",
  "function bridgeTokens(string symbol, uint256 amount, address receiver, uint32 targetChainId, bytes _options) payable returns (MessagingReceipt receipt)",
]);

export type BridgeQuote = { amountUsdc: number; feeHbar: number; feeUsd: number; feeShare: number; at: string };

/** Native fee in tinybars (the Hedera EVM's native unit, as for msg.value). */
export async function quoteBridgeFeeTinybar(client: Pick<PublicClient, "readContract">, usdcAtomic: bigint, receiver: `0x${string}`): Promise<bigint> {
  return (await client.readContract({
    address: ETA_BRIDGE,
    abi: BRIDGE_ABI,
    functionName: "quote",
    args: ["USDC", usdcAtomic, receiver, BASE_EID, LZ_OPTIONS as `0x${string}`],
  })) as bigint;
}

/** `bridgeTokens("USDC", amount, receiver, Base, options)`; the call pulls `amount` with transferFrom and must carry the quoted fee as value. */
export function bridgeCalldata(usdcAtomic: bigint, receiver: `0x${string}`): `0x${string}` {
  return encodeFunctionData({ abi: BRIDGE_ABI, functionName: "bridgeTokens", args: ["USDC", usdcAtomic, receiver, BASE_EID, LZ_OPTIONS as `0x${string}`] });
}

/** USDC the Base peer can release, atomic. */
export async function baseBridgeLiquidity(base: Pick<PublicClient, "readContract">): Promise<bigint> {
  return (await base.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: "balanceOf", args: [ETA_BRIDGE_BASE] })) as bigint;
}

export function bridgeEconomics(amountUsd: number, feeUsd: number): { feeShare: number } {
  if (!(amountUsd > 0)) return { feeShare: Infinity };
  return { feeShare: (feeUsd + amountUsd * BRIDGE_PCT_FEE) / amountUsd };
}
