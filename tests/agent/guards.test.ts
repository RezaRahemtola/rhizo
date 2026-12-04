import { describe, expect, it } from "vitest";
import { checkAction, DEFAULT_LIMITS } from "../../src/agent/guards.js";
import { state } from "./fixtures.js";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const check = (a: Parameters<typeof checkAction>[0], s = state(), l = DEFAULT_LIMITS) => checkAction(a, s, l, NOW);
const reason = (r: ReturnType<typeof checkAction>) => (r.ok ? "" : r.reason);

describe("checkAction", () => {
  it("always accepts hold", () => {
    expect(check({ type: "hold", reason: "x" })).toEqual({ ok: true });
  });

  it("accepts a valid swap each way", () => {
    expect(check({ type: "swap_hbar_to_usdc", hbar: 50, reason: "" })).toEqual({ ok: true });
    expect(check({ type: "swap_usdc_to_hbar", usdc: 5, reason: "" })).toEqual({ ok: true });
  });

  it("keeps the HBAR reserve", () => {
    const r = check({ type: "swap_hbar_to_usdc", hbar: 96, reason: "" });
    expect(reason(r)).toMatch(/would leave 4 HBAR, reserve is 5 HBAR/);
  });

  it("rejects when SaucerSwap and Chainlink differ by more than 2%", () => {
    const s = state({ prices: { chainlinkHbarUsd: 0.05, chainlinkUpdatedAt: null, saucerHbarUsd: 0.0515, deviation: 0.03 } });
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 5, reason: "" }, s))).toMatch(/deviates 3%/);
  });

  it("rejects without a fresh Chainlink price", () => {
    const s = state({ prices: { chainlinkHbarUsd: null, chainlinkUpdatedAt: null, saucerHbarUsd: 0.05, deviation: null } });
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 5, reason: "" }, s))).toMatch(/Chainlink/);
  });

  it("caps the swap size in USD", () => {
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 25, reason: "" }))).toMatch(/exceeds max 20 USD/);
    const s = state({ hedera: { hbar: 1000, usdc: 0 } });
    expect(reason(check({ type: "swap_hbar_to_usdc", hbar: 500, reason: "" }, s))).toMatch(/25 USD exceeds/);
  });

  it("rejects a swap whose gas exceeds the share of its value", () => {
    const r = reason(check({ type: "swap_usdc_to_hbar", usdc: 0.5, reason: "" }));
    expect(r).toMatch(/swap gas ~0\.35 HBAR \(~0\.017 USD\) is 3\.5% of the 0\.5 USD swap, max 2% \(minimum swap ~0\.87 USD\)/);
    expect(check({ type: "swap_usdc_to_hbar", usdc: 1, reason: "" })).toEqual({ ok: true });
    expect(check({ type: "swap_usdc_to_hbar", usdc: 0.5, reason: "" }, state(), { ...DEFAULT_LIMITS, maxSwapGasShare: 0.05 })).toEqual({ ok: true });
  });

  it("caps swaps per day", () => {
    const s = state({ counters: { swapsToday: 4, lastStakeAt: null } });
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 1, reason: "" }, s))).toMatch(/4 swaps today/);
  });

  it("rejects selling more USDC than held and non-positive amounts", () => {
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 19.5, reason: "" }, state({ hedera: { hbar: 100, usdc: 2 } })))).toMatch(/only 2 USDC/);
    expect(check({ type: "swap_usdc_to_hbar", usdc: 0, reason: "" }).ok).toBe(false);
    expect(check({ type: "swap_hbar_to_usdc", hbar: Number.NaN, reason: "" }).ok).toBe(false);
  });

  it("refuses a slippage limit above 1%", () => {
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 1, reason: "" }, state(), { ...DEFAULT_LIMITS, slippage: 0.05 }))).toMatch(/slippage/);
  });

  it("stakes only to a listed node not already staked to, once per day", () => {
    expect(check({ type: "stake_hbar", nodeId: 3, reason: "" })).toEqual({ ok: true });
    expect(reason(check({ type: "stake_hbar", nodeId: 2, reason: "" }))).toMatch(/not in the network node list/);
    const staked = state({ staking: { stakedNodeId: 3, pendingRewardHbar: 0, declineReward: false, stakePeriodStart: null } });
    expect(reason(check({ type: "stake_hbar", nodeId: 3, reason: "" }, staked))).toMatch(/already staked/);
    const recent = state({ counters: { swapsToday: 0, lastStakeAt: "2026-12-04T01:00:00.000Z" } });
    expect(reason(check({ type: "stake_hbar", nodeId: 5, reason: "" }, recent))).toMatch(/once per day/);
    const older = state({ counters: { swapsToday: 0, lastStakeAt: "2026-12-03T11:00:00.000Z" } });
    expect(check({ type: "stake_hbar", nodeId: 5, reason: "" }, older)).toEqual({ ok: true });
  });

  describe("bridge_to_base", () => {
    // Fixture: 100 HBAR, 30 USDC, quote 61.3 HBAR = 3.07 USD, runway 8.3 days.
    const rich = (over = {}) => state({ hedera: { hbar: 200, usdc: 500 }, baseRunwayDays: 1, ...over });
    const bridge = (usdc: number) => ({ type: "bridge_to_base" as const, usdc, reason: "" });

    it("accepts a large bridge with short runway, enough USDC and HBAR for the fee", () => {
      expect(check(bridge(400), rich())).toEqual({ ok: true });
    });

    it("rejects a fee share above 3% and says the minimum amount", () => {
      expect(reason(check(bridge(10), rich()))).toMatch(/fee 61\.3 HBAR \(~3\.07 USD\) \+ 0\.5% is 31\.2% of 10 USDC, max 3% \(minimum ~123 USDC\)/);
    });

    it("rejects when Base runway is long enough or unknown", () => {
      expect(reason(check(bridge(400), rich({ baseRunwayDays: 8.3 })))).toMatch(/Base runway 8\.3 days >= 3 days/);
      expect(reason(check(bridge(400), rich({ baseRunwayDays: null })))).toMatch(/Base runway unknown/);
    });

    it("rejects more USDC than held on Hedera", () => {
      expect(reason(check(bridge(400), rich({ hedera: { hbar: 200, usdc: 300 } })))).toMatch(/only 300 USDC on Hedera/);
    });

    it("keeps the HBAR reserve after the native fee and gas", () => {
      expect(reason(check(bridge(400), rich({ hedera: { hbar: 66, usdc: 500 } })))).toMatch(/fee 61\.3 HBAR \+ ~1 HBAR gas would leave 3\.7 HBAR, reserve is 5 HBAR/);
      expect(check(bridge(400), rich({ hedera: { hbar: 68, usdc: 500 } }))).toEqual({ ok: true });
    });

    it("rejects without a quote or with a bad amount", () => {
      expect(reason(check(bridge(400), rich({ bridge: null })))).toMatch(/no bridge quote/);
      expect(check(bridge(0), rich()).ok).toBe(false);
      expect(check(bridge(Number.NaN), rich()).ok).toBe(false);
    });
  });
});
