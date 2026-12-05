import { beforeEach, describe, expect, it } from "vitest";
import { observe, type ObserveDeps } from "../../src/agent/observe.js";
import { checkAction, DEFAULT_LIMITS } from "../../src/agent/guards.js";
import { stateText, systemPrompt } from "../../src/agent/prompt.js";
import { cachedAsync } from "../../src/agent/runtime.js";
import { fees } from "./fixtures.js";
import { openDb, type Db } from "../../src/db/index.js";
import { insertDecision } from "../../src/db/decisions.js";
import { insertEntry } from "../../src/db/ledger.js";
import { AAVE_POOL, aaveRoundTripGasUsd, baseTxUsd } from "../../src/base/aave.js";
import { ETH_SWAP_GAS } from "../../src/base/eth-swap.js";
import { SAUCER_V1 } from "../../src/treasury/saucerswap-v1.js";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const SQRT = 0x2def5a895875d8842e99d1207dn;
let db: Db;
beforeEach(() => {
  db = openDb(":memory:");
});

function deps(over: Partial<ObserveDeps> = {}): ObserveDeps {
  return {
    db,
    env: "mainnet",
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

  it("uses the per-action fee estimate, else defaults, and states it in one line", async () => {
    const def = await observe(deps());
    expect(def.fees.swap_usdc_to_hbar).toMatchObject({ gas: 900_000, gasSource: "default" });
    const failed = await observe(
      deps({
        estimateFees: async () => {
          throw new Error("down");
        },
      }),
    );
    expect(failed.fees.swap_hbar_to_usdc.gasSource).toBe("default");
    const s = await observe(deps({ estimateFees: async () => fees({ swap_hbar_to_usdc: 0.32, swap_usdc_to_hbar: 2.66, bridge_to_base: 1.65 }) }));
    expect(s.fees.swap_usdc_to_hbar.hbar).toBe(2.66);
    const text = stateText(s);
    expect(text).toMatch(/Est\. fees: swap HBAR->USDC 0\.32 HBAR \(\$0\.015\), swap USDC->HBAR 2\.66 HBAR \(\$0\.126\) incl\. approve, bridge 1\.65 HBAR \(\$0\.078\) \+ native fee/);
    expect(text.split("\n").filter((l) => l.startsWith("Est. fees"))).toHaveLength(1);
    expect(systemPrompt(DEFAULT_LIMITS)).toMatch(/estimated fee of the swap must be at most 2% of the swap value/);
    expect(systemPrompt(DEFAULT_LIMITS)).toMatch(/at least 5 HBAR always stays/);
    expect(systemPrompt(DEFAULT_LIMITS)).toMatch(/below the 5 HBAR reserve, swap_usdc_to_hbar is allowed whatever its fee share/);
    expect(systemPrompt(DEFAULT_LIMITS)).toMatch(/at most 1 per UTC day; USDC bridged in the last 6 hours counts as already on Base/);
  });

  it("counts the bridge's Hedera gas in the fee share", async () => {
    // 61.3 HBAR native + 1.65 HBAR gas at 0.0474 = 2.9838 USD on 12.5 USDC, + 0.5%.
    const s = await observe(deps({ estimateFees: async () => fees({ bridge_to_base: 1.65 }) }));
    expect(s.bridge!.feeShare).toBeCloseTo(2.98383 / 12.5 + 0.005, 4);
  });

  it("counts USDC bridged in the last 6 hours as in flight to Base", async () => {
    const t = (h: number) => new Date(NOW - h * 3600_000).toISOString();
    insertEntry(db, { ts: t(1), env: "mainnet", kind: "agent_inference_cost", chain: "base", asset: "USDC", amount: "-0.9", usdValue: -0.9 });
    insertEntry(db, { ts: t(2), env: "mainnet", kind: "bridge", chain: "hedera", asset: "USDC", amount: "-200.000000", usdValue: -3 });
    insertEntry(db, { ts: t(7), env: "mainnet", kind: "bridge", chain: "hedera", asset: "USDC", amount: "-100.000000", usdValue: -3 });
    insertEntry(db, { ts: t(1), env: "testnet", kind: "bridge", chain: "hedera", asset: "USDC", amount: "-50.000000", usdValue: -3 });
    const s = await observe(deps());
    expect(s.bridgeInFlightUsdc).toBe(199);
    // (3 + 199) / 0.3 per day
    expect(s.baseRunwayDays).toBeCloseTo(673.3, 1);
    expect(stateText(s)).toMatch(/Base balances: 3 USDC, 0\.001 ETH; in flight to Base: 199 USDC/);
    expect(stateText(await observe(deps({ now: () => NOW + 6 * 3600_000 })))).not.toMatch(/in flight/);
  });

  it("counts today's executed bridges", async () => {
    insertDecision(db, { cycleId: "c", ts: new Date(NOW - 3600_000).toISOString(), env: "mainnet", action: "bridge_to_base", outcome: "executed: x" });
    insertDecision(db, { cycleId: "c", ts: new Date(NOW - 13 * 3600_000).toISOString(), env: "mainnet", action: "bridge_to_base", outcome: "executed: y" });
    insertDecision(db, { cycleId: "c", ts: new Date(NOW - 3600_000).toISOString(), env: "mainnet", action: "bridge_to_base", outcome: "rejected by guard" });
    expect((await observe(deps())).counters.bridgesToday).toBe(1);
  });

  it("counts today's executed and failed credit buys", async () => {
    insertDecision(db, { cycleId: "c", ts: new Date(NOW - 3600_000).toISOString(), env: "mainnet", action: "buy_compute_credits", outcome: "executed: x" });
    insertDecision(db, { cycleId: "c", ts: new Date(NOW - 13 * 3600_000).toISOString(), env: "mainnet", action: "buy_compute_credits", outcome: "executed: y" });
    insertDecision(db, { cycleId: "c", ts: new Date(NOW - 3600_000).toISOString(), env: "mainnet", action: "buy_compute_credits", outcome: "rejected by guard" });
    expect((await observe(deps())).counters.creditBuysToday).toBe(1);
    insertDecision(db, { cycleId: "c", ts: new Date(NOW - 3600_000).toISOString(), env: "mainnet", action: "buy_compute_credits", outcome: "failed: credits endpoint answered 500" });
    const s = await observe(deps({ readCompute: async () => ({ credits: 3_000_000, costPerHour: 41_666, runwayDays: 3 }), readBase: async () => ({ usdc: "10", eth: null }) }));
    expect(s.counters.creditBuysToday).toBe(2);
    expect(checkAction({ type: "buy_compute_credits", usd: 2, reason: "" }, s, DEFAULT_LIMITS, NOW)).toMatchObject({ ok: false, reason: expect.stringMatching(/credit buy today/) });
  });

  it("reads compute credits where wired, and shows them in the tee state text", async () => {
    expect((await observe(deps())).compute).toBeNull();
    const s = await observe(deps({ readCompute: async () => ({ credits: 20_000_000, costPerHour: 57_000, runwayDays: 14.6 }) }));
    expect(s.compute).toEqual({ credits: 20_000_000, costPerHour: 57_000, runwayDays: 14.6 });
    const text = stateText(s, DEFAULT_LIMITS, true);
    expect(text).toMatch(/Compute \(Aleph credits\): balance \$20, cost \$1\.368\/day, runway 14\.6 days/);
    expect(text).toMatch(/Base balances: 3 USDC/);
    expect(text).toMatch(/Today: 0 credit buys attempted/);
  });

  it("shows compute as unknown when the Aleph read fails", async () => {
    const s = await observe(
      deps({
        readCompute: async () => {
          throw new Error("aleph down");
        },
      }),
    );
    expect(s.compute).toBeNull();
    expect(s.errors.join()).toMatch(/aleph compute: aleph down/);
    expect(stateText(s, DEFAULT_LIMITS, true)).toMatch(/Compute \(Aleph credits\): unknown/);
  });

  it("caches a successful async read for its ttl only", async () => {
    let t = 0;
    let n = 0;
    const f = cachedAsync(async () => ++n, 1000, () => t);
    expect(await f()).toBe(1);
    t = 999;
    expect(await f()).toBe(1);
    t = 1000;
    expect(await f()).toBe(2);
    let fail = true;
    const g = cachedAsync(async () => {
      if (fail) throw new Error("x");
      return 5;
    }, 1000, () => 0);
    await expect(g()).rejects.toThrow();
    fail = false;
    expect(await g()).toBe(5);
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

describe("per-network counters", () => {
  it("counts only the network's own decisions and ledger rows", async () => {
    const t = new Date(NOW - 3600_000).toISOString();
    insertDecision(db, { cycleId: "c", ts: t, env: "mainnet", action: "stake_hbar", outcome: "executed: x" });
    insertDecision(db, { cycleId: "c", ts: t, env: "mainnet", action: "swap_usdc_to_hbar", outcome: "executed: x" });
    insertEntry(db, { ts: t, env: "mainnet", kind: "revenue", chain: "hedera", asset: "USDC", amount: "1", usdValue: 1 });
    const s = await observe(deps({ env: "testnet", readPool: undefined, readBase: undefined, quoteBridgeFee: undefined }));
    expect(s.env).toBe("testnet");
    expect(s.counters).toEqual({ swapsToday: 0, bridgesToday: 0, creditBuysToday: 0, lastStakeAt: null, lastAaveSupplyAt: null, lastAaveWithdrawAt: null, lastEthSwapAt: null });
    expect(s.pnl24h.revenueUsd).toBe(0);
    expect(s.bridge).toBeNull();
    expect(s.prices.saucerHbarUsd).toBeNull();
    const m = await observe(deps());
    expect(m.counters).toMatchObject({ swapsToday: 1, lastStakeAt: t });
  });
});

describe("Base DeFi and LP observation", () => {
  const t = (h: number) => new Date(NOW - h * 3600_000).toISOString();
  const flags = { active: true, frozen: false, paused: false };
  const baseDefi = async () => ({ position: { aTokenAtomic: 20_100_000n, apr: 0.029, flags }, gasPriceWei: 6_000_000n, ethUsd: 3000 });
  const readLp = async () => ({
    pair: { usdcAtomic: 1_000_000_000n, tinybar: 2_000_000_000_000n, lpSupply: 50_000n },
    position: { lpAtomic: 100n, usdcAtomic: 2_000_000n, tinybar: 4_000_000_000n, associated: true },
  });

  it("fills Aave with realized plus unrealized earnings, ETH/USD, Base gas and the LP position", async () => {
    insertEntry(db, { ts: t(48), env: "mainnet", kind: "transfer", chain: "base", asset: "USDC", amount: "-20", usdValue: -20, counterparty: AAVE_POOL });
    insertEntry(db, { ts: t(24), env: "mainnet", kind: "yield", chain: "base", asset: "USDC", amount: "0.05", usdValue: 0.05, counterparty: AAVE_POOL });
    insertEntry(db, { ts: t(10), env: "mainnet", kind: "transfer", chain: "hedera", asset: "USDC", amount: "-2", usdValue: -2, counterparty: SAUCER_V1.mainnet.pair });
    insertEntry(db, { ts: t(10), env: "mainnet", kind: "transfer", chain: "hedera", asset: "HBAR", amount: "-40", usdValue: -1.9, counterparty: SAUCER_V1.mainnet.pair });
    const s = await observe(deps({ readBaseDefi: baseDefi, readLp }));
    expect(s.errors).toEqual([]);
    expect(s.aave).toEqual({ principalUsd: 20, valueUsd: 20.1, earnedUsd: 0.15, apr: 0.029, flags });
    expect(s.ethUsd).toBe(3000);
    expect(s.baseGas!.gasPriceGwei).toBeCloseTo(0.006, 9);
    expect(s.baseGas!.aaveRoundTripUsd).toBeCloseTo(aaveRoundTripGasUsd(6_000_000n, 3000), 9);
    expect(s.baseGas!.ethSwapUsd).toBeCloseTo(baseTxUsd(ETH_SWAP_GAS.approve, 6_000_000n, 3000) + baseTxUsd(ETH_SWAP_GAS.swap, 6_000_000n, 3000), 9);
    expect(s.lp).toEqual({ lpAtomic: "100", usdc: 2, hbar: 40, valueUsd: 3.896, basisUsd: 3.9, pairHbarUsd: 0.05, associated: true });
  });

  it("with no booked principal, shows the aToken value as principal and only realized interest as earned", async () => {
    insertEntry(db, { ts: t(24), env: "mainnet", kind: "yield", chain: "base", asset: "USDC", amount: "0.05", usdValue: 0.05, counterparty: AAVE_POOL });
    const s = await observe(deps({ readBaseDefi: baseDefi }));
    expect(s.aave).toEqual({ principalUsd: 20.1, valueUsd: 20.1, earnedUsd: 0.05, apr: 0.029, flags });
  });

  it("leaves Aave, ETH/USD, Base gas and LP null when their reads fail", async () => {
    const s = await observe(
      deps({
        readBaseDefi: async () => {
          throw new Error("rpc down");
        },
        readLp: async () => {
          throw new Error("mirror down");
        },
      }),
    );
    expect(s.aave).toBeNull();
    expect(s.ethUsd).toBeNull();
    expect(s.baseGas).toBeNull();
    expect(s.lp).toBeNull();
    expect(s.errors).toEqual(expect.arrayContaining(["base defi: rpc down", "saucerswap v1 lp: mirror down"]));
  });

  it("averages every Base USDC outflow of the last 7 days, compute included", async () => {
    insertEntry(db, { ts: t(48), env: "mainnet", kind: "upstream_cost", chain: "base", asset: "USDC", amount: "-0.7", usdValue: -0.7 });
    insertEntry(db, { ts: t(120), env: "mainnet", kind: "compute_cost", chain: "base", asset: "USDC", amount: "-1.4", usdValue: -1.4 });
    insertEntry(db, { ts: t(24), env: "mainnet", kind: "agent_inference_cost", chain: "base", asset: "USDC", amount: "-0.7", usdValue: -0.7 });
    insertEntry(db, { ts: t(200), env: "mainnet", kind: "compute_cost", chain: "base", asset: "USDC", amount: "-5", usdValue: -5 });
    const s = await observe(deps());
    expect(s.baseSpendPerDayUsd).toBeCloseTo(0.4, 6);
  });

  it("takes the latest executed or failed Aave supply and ETH swap", async () => {
    insertDecision(db, { cycleId: "c", ts: t(30), env: "mainnet", action: "aave_supply", outcome: "executed: x" });
    insertDecision(db, { cycleId: "c", ts: t(5), env: "mainnet", action: "aave_supply", outcome: "failed: reverted" });
    insertDecision(db, { cycleId: "c", ts: t(1), env: "mainnet", action: "aave_supply", outcome: "dry run: not executed" });
    insertDecision(db, { cycleId: "c", ts: t(2), env: "mainnet", action: "swap_usdc_to_eth", outcome: "executed: y" });
    const s = await observe(deps());
    expect(s.counters).toMatchObject({ lastAaveSupplyAt: t(5), lastEthSwapAt: t(2), lastAaveWithdrawAt: null });
  });

  it("counts yield rows of the last 24 h as revenue", async () => {
    insertEntry(db, { ts: t(2), env: "mainnet", kind: "yield", chain: "base", asset: "USDC", amount: "0.05", usdValue: 0.05, counterparty: AAVE_POOL });
    insertEntry(db, { ts: t(3), env: "mainnet", kind: "yield", chain: "hedera", asset: "USDC", amount: "-0.01", usdValue: -0.01 });
    const s = await observe(deps({ gasUsd24h: () => 0 }));
    expect(s.pnl24h.revenueUsd).toBeCloseTo(0.04, 6);
    expect(s.pnl24h.netUsd).toBeCloseTo(0.04, 6);
  });
});
