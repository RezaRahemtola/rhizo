import { beforeEach, describe, expect, it } from "vitest";
import { observe, type ObserveDeps } from "../../src/agent/observe.js";
import { DEFAULT_LIMITS } from "../../src/agent/guards.js";
import { stateText, systemPrompt } from "../../src/agent/prompt.js";
import { recordedSwapGasHbar } from "../../src/agent/runtime.js";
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
      { nodeId: 3, description: "a", rewardRateStart: 4000, stakeHbar: 5, minStakeHbar: 0, maxStakeHbar: 10 },
      { nodeId: 7, description: "b", rewardRateStart: 4961, stakeHbar: 9, minStakeHbar: 0, maxStakeHbar: 10 },
      { nodeId: 8, description: "c", rewardRateStart: 4961, stakeHbar: 4, minStakeHbar: 0, maxStakeHbar: 10 },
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

  it("uses the recorded swap gas, else 0.35 HBAR, and states it in the prompt", async () => {
    expect((await observe(deps())).swapGasHbar).toBe(0.35);
    expect((await observe(deps({ swapGasHbar: () => null }))).swapGasHbar).toBe(0.35);
    const s = await observe(deps({ swapGasHbar: () => 0.32 }));
    expect(s.swapGasHbar).toBe(0.32);
    expect(stateText(s)).toMatch(/A swap costs about 0\.32 HBAR \(~\$0\.015\) in gas/);
    expect(systemPrompt(DEFAULT_LIMITS)).toMatch(/gas of the swap must be at most 2% of the swap value/);
    expect(systemPrompt(DEFAULT_LIMITS)).toMatch(/at least 5 HBAR always stays/);
  });

  it("averages recent contract-call fees as the swap gas", () => {
    const item = (type: string, feeHbar: string, h: number) => ({ type, feeHbar, consensusTimestamp: new Date(NOW - h * 3600_000).toISOString() });
    const gas = { details: () => ({ items: [item("CONTRACTCALL", "0.3", 1), item("CONTRACTCALL", "0.4", 2), item("CONSENSUSSUBMITMESSAGE", "0.0008", 1)] }) } as any;
    expect(recordedSwapGasHbar(gas)).toBeCloseTo(0.35);
    expect(recordedSwapGasHbar({ details: () => ({ items: [] }) } as any)).toBeNull();
    expect(recordedSwapGasHbar(undefined)).toBeNull();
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
