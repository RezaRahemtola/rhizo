import { beforeEach, describe, expect, it } from "vitest";
import { observe, type ObserveDeps } from "../../src/agent/observe.js";
import { openDb, type Db } from "../../src/db/index.js";
import { insertDecision } from "../../src/db/decisions.js";
import { insertEntry } from "../../src/db/ledger.js";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const SQRT = 0x2def5a895875d8842e99d1207dn;
let db: Db;
beforeEach(() => {
  db = openDb(":memory:");
});

function deps(over: Partial<ObserveDeps> = {}): ObserveDeps {
  return {
    db,
    account: "0.0.1",
    readAccount: async () => ({ account: "0.0.1", evmAddress: "0x00000000000000000000000000000000000000aa", hbar: 40, usdcAtomic: 12_500_000n, stakedNodeId: 3, pendingRewardHbar: 0.5, declineReward: false, stakePeriodStart: null }),
    readNodes: async () => [
      { nodeId: 3, description: "a", rewardRateStart: 4000, stakeHbar: 5, maxStakeHbar: 10 },
      { nodeId: 7, description: "b", rewardRateStart: 4961, stakeHbar: 9, maxStakeHbar: 10 },
      { nodeId: 8, description: "c", rewardRateStart: 4961, stakeHbar: 4, maxStakeHbar: 10 },
    ],
    readPool: async () => ({ sqrtPriceX96: SQRT, liquidity: 1n }),
    chainlink: async () => ({ price: 0.0474, updatedAt: NOW / 1000 - 600 }),
    readBase: async () => ({ usdc: "3.0", eth: "0.001" }),
    quoteBridgeFee: async () => 6_130_000_000n,
    gasUsd24h: () => 0.02,
    now: () => NOW,
    ...over,
  };
}

describe("observe", () => {
  it("builds prices, runway, staking and the bridge quote", async () => {
    const t = (h: number) => new Date(NOW - h * 3600_000).toISOString();
    insertEntry(db, { ts: t(1), env: "mainnet", kind: "agent_inference_cost", chain: "base", asset: "USDC", amount: "-0.3", usdValue: -0.3 });
    insertEntry(db, { ts: t(30), env: "mainnet", kind: "upstream_cost", chain: "base", asset: "USDC", amount: "-0.6", usdValue: -0.6 });
    insertEntry(db, { ts: t(2), env: "mainnet", kind: "revenue", chain: "hedera", asset: "USDC", amount: "1", usdValue: 1 });
    insertDecision(db, { cycleId: "c", ts: t(1), env: "mainnet", action: "swap_usdc_to_hbar", outcome: "executed: x" });
    insertDecision(db, { cycleId: "c", ts: t(1), env: "mainnet", action: "swap_usdc_to_hbar", outcome: "dry run: not executed" });
    const s = await observe(deps());
    expect(s.prices.saucerHbarUsd).toBeCloseTo(0.0474, 4);
    expect(s.prices.deviation!).toBeLessThan(0.01);
    expect(s.avgDailyBaseSpendUsd).toBeCloseTo(0.3, 6);
    expect(s.baseRunwayDays).toBe(10);
    expect(s.pnl24h).toMatchObject({ revenueUsd: 1, inferenceUsd: 0.3, upstreamUsd: 0, gasUsd: 0.02 });
    expect(s.staking).toMatchObject({ stakedNodeId: 3, pendingRewardHbar: 0.5 });
    expect(s.bestNodeId).toBe(8);
    expect(s.bridge).toMatchObject({ amountUsdc: 12.5, feeHbar: 61.3 });
    expect(s.counters.swapsToday).toBe(1);
    expect(s.errors).toEqual([]);
  });

  it("records failed reads as errors and keeps going", async () => {
    const s = await observe(
      deps({
        chainlink: async () => {
          throw new Error("stale");
        },
      }),
    );
    expect(s.prices.chainlinkHbarUsd).toBeNull();
    expect(s.errors[0]).toMatch(/chainlink HBAR\/USD: stale/);
    expect(s.bridge).toBeNull();
  });

  it("quotes the bridge at most once a day", async () => {
    let n = 0;
    const cache = {};
    const d = deps({ bridgeCache: cache, quoteBridgeFee: async () => (n++, 6_130_000_000n) });
    await observe(d);
    await observe(d);
    expect(n).toBe(1);
  });
});
