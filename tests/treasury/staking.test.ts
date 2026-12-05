import { describe, expect, it } from "vitest";
import { stateText } from "../../src/agent/prompt.js";
import { bestNode, readLastReward, readNodes, readStakeChangeFeeHbar, readStakeNetwork, type AccountInfo, type NodeInfo } from "../../src/treasury/mirror.js";
import { stakingFacts, type StakingInput } from "../../src/treasury/staking.js";
import { state } from "../agent/fixtures.js";

const NOW = Date.parse("2026-12-04T18:00:00.000Z");
const node = (nodeId: number, over: Partial<NodeInfo> = {}): NodeInfo => ({ nodeId, description: `n${nodeId}`, rewardRateStart: 4000, stakeHbar: 5e6, minStakeHbar: 1e6, maxStakeHbar: 9e6, ...over });
const account = (over: Partial<AccountInfo> = {}): AccountInfo => ({
  account: "0.0.1",
  evmAddress: "0x00000000000000000000000000000000000000aa",
  hbar: 1000,
  usdcAtomic: 0n,
  stakedNodeId: 3,
  pendingRewardHbar: 0,
  declineReward: false,
  stakePeriodStart: "2026-11-01T00:00:00.000Z",
  ...over,
});
const facts = (over: Partial<StakingInput> = {}) =>
  stakingFacts({ account: account(), nodes: [node(3), node(7, { rewardRateStart: 4961 })], network: undefined, lastReward: null, changeFeeHbar: null, hbarUsd: 0.1, now: NOW, ...over });

describe("stakingFacts", () => {
  it("flags a node removed from the address book", () => {
    const f = facts({ nodes: [node(7)] });
    expect(f.inAddressBook).toBe(false);
    expect(f.earning).toBe(false);
    expect(f.current.yearlyHbar).toBe(0);
    expect(f.warnings).toContain("node 3 is no longer in the address book: earning nothing");
  });

  it("does not claim removal when the node list is unavailable", () => {
    const f = facts({ nodes: undefined });
    expect(f.inAddressBook).toBeNull();
    expect(f.warnings.join()).not.toMatch(/address book/);
  });

  it("flags a node below min stake and picks the best among earning nodes", () => {
    const f = facts({ nodes: [node(3, { stakeHbar: 10, rewardRateStart: 4900 }), node(7, { rewardRateStart: 4500 }), node(8, { rewardRateStart: 4961, stakeHbar: 10e6 })] });
    expect(f.warnings).toContain("node 3 is below min stake: earning nothing");
    expect(f.current.dailyHbar).toBe(0);
    expect(f.best?.nodeId).toBe(7);
    expect(f.candidates.at(-1)?.nodeId).toBeDefined();
    expect(bestNode([node(3, { stakeHbar: 10, rewardRateStart: 4900 }), node(7)])?.nodeId).toBe(7);
  });

  it("flags an account that declines rewards", () => {
    const f = facts({ account: account({ declineReward: true }) });
    expect(f.warnings).toContain("decline_reward is set: earning nothing");
    expect(f.earning).toBe(false);
    expect(f.best?.nodeId).toBe(7);
  });

  it("flags a node above max stake as diluted", () => {
    expect(facts({ nodes: [node(3, { stakeHbar: 9.5e6 })] }).warnings.join()).toMatch(/above max stake/);
  });

  it("computes eligibility as the first full UTC period after a staking change", () => {
    const fresh = facts({ account: account({ stakePeriodStart: "2026-12-04T00:00:00.000Z" }) });
    expect(fresh.eligibleFrom).toBe("2026-12-05T00:00:00.000Z");
    expect(fresh.earning).toBe(false);
    expect(fresh.warnings.join()).toMatch(/not yet eligible/);
    expect(fresh.nextEligibleFrom).toBe("2026-12-05T00:00:00.000Z");
    const old = facts();
    expect(old.earning).toBe(true);
  });

  it("treats a payout after stake_period_start as already eligible", () => {
    const f = facts({ account: account({ stakePeriodStart: "2026-12-04T00:00:00.000Z" }), lastReward: { at: "2026-12-04T01:00:00.000Z", hbar: 0.1 } });
    expect(f.eligibleFrom).toBeNull();
    expect(f.earning).toBe(true);
  });

  it("computes yearly rewards and breakeven for switching to the best node", () => {
    const f = facts({ changeFeeHbar: 0.005 });
    // 1000 HBAR * 4000 tinybar/HBAR/day = 0.04 HBAR/day; best 0.04961
    expect(f.current.dailyHbar).toBeCloseTo(0.04, 6);
    expect(f.current.yearlyHbar).toBeCloseTo(14.6, 4);
    expect(f.current.yearlyUsd).toBeCloseTo(1.46, 4);
    expect(f.bestYearly?.yearlyHbar).toBeCloseTo(18.1077, 3);
    // (0.005 fee + 0.04 forfeited day) / (0.04961 - 0.04)
    expect(f.breakevenDays).toBeCloseTo(4.7, 1);
    expect(f.changeFeeIsFallback).toBe(false);
  });

  it("falls back to 0.0046 HBAR and reports no breakeven without a gain", () => {
    const f = facts({ nodes: [node(3, { rewardRateStart: 4961 }), node(7, { rewardRateStart: 4000 })] });
    expect(f.changeFeeHbar).toBe(0.0046);
    expect(f.changeFeeIsFallback).toBe(true);
    expect(f.best?.nodeId).toBe(3);
    expect(f.breakevenDays).toBeNull();
  });

  it("warns when pending rewards approach the 365-period limit", () => {
    const f = facts({ account: account({ stakePeriodStart: "2026-01-01T00:00:00.000Z", pendingRewardHbar: 5 }) });
    expect(f.daysSincePeriodStart).toBe(337);
    expect(f.daysLeftBeforeLapse).toBe(28);
    expect(f.warnings).toContain("rewards pending for 337 days, they lapse after 365");
  });

  it("renders the Staking section for the model", () => {
    const text = stateText(
      state({ stakingFacts: facts({ nodes: [node(7)], network: { maxRewardRatePerHbar: 4961, periodFrom: "2026-12-04T00:00:00.000Z", periodTo: "2026-12-05T00:00:00.000Z" } }) }),
    );
    expect(text).toMatch(/^Staking: node 3/m);
    expect(text).toMatch(/WARNING: node 3 is no longer in the address book/);
    expect(text).toMatch(/^Best node 7: .*restarts eligibility at the next UTC day/m);
    expect(text).not.toMatch(/max reward rate/);
  });
});

describe("mirror staking readers", () => {
  const json = (body: unknown) => (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;
  it("reads node min/max, network period, last reward and change fee", async () => {
    const nodes = await readNodes({ fetchImpl: json({ nodes: [{ node_id: 1, description: "d", reward_rate_start: 4961, stake: 3e8, min_stake: 1e8, max_stake: 9e8 }], links: { next: null } }) });
    expect(nodes[0]).toMatchObject({ nodeId: 1, rewardRateStart: 4961, stakeHbar: 3, minStakeHbar: 1, maxStakeHbar: 9 });
    const net = await readStakeNetwork({ fetchImpl: json({ max_staking_reward_rate_per_hbar: 4961, staking_period: { from: "1796342400.000000000", to: "1796428800.000000000" } }) });
    expect(net).toEqual({ maxRewardRatePerHbar: 4961, periodFrom: "2026-12-04T00:00:00.000Z", periodTo: "2026-12-05T00:00:00.000Z" });
    expect(await readLastReward("0.0.1", { fetchImpl: json({ rewards: [{ account_id: "0.0.1", amount: 12345678, timestamp: "1796342400.5" }] }) })).toEqual({ at: "2026-12-04T00:00:00.000Z", hbar: 0.12345678 });
    expect(await readLastReward("0.0.1", { fetchImpl: json({ rewards: [] }) })).toBeNull();
    const fee = await readStakeChangeFeeHbar("0.0.1", { fetchImpl: json({ transactions: [{ result: "SUCCESS", charged_tx_fee: 0 }, { result: "SUCCESS", charged_tx_fee: 462880 }] }) });
    expect(fee).toBeCloseTo(0.0046288, 8);
  });
});

describe("price line", () => {
  it("shows one HBAR/USD price and warns only when the pool deviates past the limit", () => {
    const ok = stateText(state({ prices: { ...state().prices, deviation: 0.001 } }));
    expect(ok).toMatch(/^HBAR\/USD: [\d.]+ \(Chainlink\)$/m);
    expect(ok).not.toMatch(/WARNING: SaucerSwap/);
    const off = stateText(state({ prices: { ...state().prices, deviation: 0.031 } }));
    expect(off).toMatch(/WARNING: SaucerSwap pool deviates 3\.1% from Chainlink: swaps are blocked/);
  });
});
