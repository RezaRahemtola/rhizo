import { createPublicClient, http, parseAbi, type PublicClient } from "viem";

export const HASHIO_MAINNET = "https://mainnet.hashio.io/api";

const FEEDS = {
  "HBAR/USD": { address: "0xAF685FB45C12b92b5054ccb9313e135525F9b5d5", maxAgeSec: 2 * 3600 },
  "USDC/USD": { address: "0x2b358642c7C37b6e400911e4FE41770424a7349F", maxAgeSec: 26 * 3600 },
} as const;

export type Feed = keyof typeof FEEDS;

const ABI = parseAbi(["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)"]);
// Both Hedera feeds report 8 decimals.
const DECIMALS = 8;

export type ChainlinkReader = (feed: Feed) => Promise<{ price: number; updatedAt: number }>;

export function hederaEvmClient(rpcUrl = HASHIO_MAINNET): Pick<PublicClient, "readContract"> {
  return createPublicClient({ transport: http(rpcUrl) });
}

/** Rejects a non-positive answer or one older than the feed's heartbeat allowance. */
export function createChainlinkReader(client: Pick<PublicClient, "readContract"> = hederaEvmClient(), now: () => number = Date.now): ChainlinkReader {
  return async (feed) => {
    const f = FEEDS[feed];
    const [, answer, , updatedAt] = (await client.readContract({ address: f.address, abi: ABI, functionName: "latestRoundData" })) as readonly [
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
    ];
    const price = Number(answer) / 10 ** DECIMALS;
    const ts = Number(updatedAt);
    if (!(price > 0)) throw new Error(`chainlink ${feed} answer is not positive`);
    if (now() / 1000 - ts > f.maxAgeSec) throw new Error(`chainlink ${feed} is stale (updated ${new Date(ts * 1000).toISOString()})`);
    return { price, updatedAt: ts };
  };
}
