import { describe, expect, it } from "vitest";
import {
  AAVE_BUFFER_USD,
  allowedAaveDeposit,
  allowedAaveWithdraw,
  allowedBridgeToBase,
  allowedCreditBuyUsd,
  allowedEthSwap,
  allowedLpAdd,
  allowedLpRemove,
  allowedSwapHbarToUsdc,
  allowedSwapUsdcToHbar,
  BASE_USDC_FLOOR_USD,
  checkAction,
  DEFAULT_LIMITS,
} from "../../src/agent/guards.js";
import { STAKING_TOOL_DEFS, TEE_TOOL_DEFS, TOOL_DEFS } from "../../src/agent/actions.js";
import { stateText, systemPrompt } from "../../src/agent/prompt.js";
import { aave, fees, lp, state } from "./fixtures.js";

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
    expect(reason(r)).toMatch(/would leave 3\.65 HBAR after the fee, reserve is 5 HBAR/);
    expect(check({ type: "swap_hbar_to_usdc", hbar: 94, reason: "" })).toEqual({ ok: true });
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

  it("rejects a swap whose fee exceeds the share of its value", () => {
    const r = reason(check({ type: "swap_usdc_to_hbar", usdc: 0.5, reason: "" }));
    expect(r).toMatch(/swap fee ~0\.35 HBAR \(~0\.017 USD\) is 3\.5% of the 0\.5 USD swap, max 2% \(minimum swap ~0\.88 USD\); allowed now for 0\.88 to 20\.00 USDC/);
    expect(check({ type: "swap_usdc_to_hbar", usdc: 1, reason: "" })).toEqual({ ok: true });
    expect(check({ type: "swap_usdc_to_hbar", usdc: 0.5, reason: "" }, state(), { ...DEFAULT_LIMITS, maxSwapGasShare: 0.05 })).toEqual({ ok: true });
  });

  it("uses the fee estimate of the swap direction", () => {
    // 2.66 HBAR * 0.05 = 0.133 USD: 2.66% of a 5 USD USDC -> HBAR swap; the HBAR -> USDC side stays at 0.35 HBAR.
    const s = state({ fees: fees({ swap_usdc_to_hbar: 2.66 }) });
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 5, reason: "" }, s))).toMatch(/swap fee ~2\.66 HBAR \(~0\.133 USD\) is 2\.7% .* \(minimum swap ~6\.65 USD\)/);
    expect(check({ type: "swap_usdc_to_hbar", usdc: 7, reason: "" }, s)).toEqual({ ok: true });
    expect(check({ type: "swap_hbar_to_usdc", hbar: 20, reason: "" }, s)).toEqual({ ok: true });
  });

  describe("below the HBAR reserve", () => {
    const low = (over = {}) => state({ hedera: { hbar: 3, usdc: 30 }, fees: fees({ swap_usdc_to_hbar: 2.66 }), ...over });

    it("allows USDC -> HBAR whatever its fee share when it nets HBAR", () => {
      // 0.5 USDC buys 10 HBAR at 0.05 USD; the fee is 26.6% of the swap value.
      expect(check({ type: "swap_usdc_to_hbar", usdc: 0.5, reason: "" }, low())).toEqual({ ok: true });
    });

    it("still requires more HBAR received than the fee", () => {
      expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 0.1, reason: "" }, low()))).toMatch(/would receive ~2 HBAR for a fee of ~2\.66 HBAR/);
    });

    it("still applies the price guard", () => {
      const s = low({ prices: { chainlinkHbarUsd: 0.05, chainlinkUpdatedAt: null, saucerHbarUsd: 0.0515, deviation: 0.03 } });
      expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 0.5, reason: "" }, s))).toMatch(/deviates 3%/);
    });

    it("rejects when the account cannot pay the fee", () => {
      expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 1, reason: "" }, low({ hedera: { hbar: 2, usdc: 30 } })))).toMatch(/fee ~2\.66 HBAR exceeds the 2 HBAR/);
    });

    it("keeps the fee share limit for HBAR -> USDC", () => {
      expect(check({ type: "swap_hbar_to_usdc", hbar: 1, reason: "" }, low()).ok).toBe(false);
    });
  });

  it("caps swaps per day", () => {
    const s = state({ counters: { swapsToday: 4, bridgesToday: 0, creditBuysToday: 0, lastStakeAt: null, lastAaveSupplyAt: null, lastAaveWithdrawAt: null, lastEthSwapAt: null } });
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
    const recent = state({ counters: { swapsToday: 0, bridgesToday: 0, creditBuysToday: 0, lastStakeAt: "2026-12-04T01:00:00.000Z", lastAaveSupplyAt: null, lastAaveWithdrawAt: null, lastEthSwapAt: null } });
    expect(reason(check({ type: "stake_hbar", nodeId: 5, reason: "" }, recent))).toMatch(/once per day/);
    const older = state({ counters: { swapsToday: 0, bridgesToday: 0, creditBuysToday: 0, lastStakeAt: "2026-12-03T11:00:00.000Z", lastAaveSupplyAt: null, lastAaveWithdrawAt: null, lastEthSwapAt: null } });
    expect(check({ type: "stake_hbar", nodeId: 5, reason: "" }, older)).toEqual({ ok: true });
  });

  describe("bridge_to_base", () => {
    // Fixture: 100 HBAR, 30 USDC, quote 61.3 HBAR = 3.07 USD, runway 8.3 days.
    const rich = (over = {}) => state({ hedera: { hbar: 200, usdc: 500 }, baseRunwayDays: 1, ...over });
    const bridge = (usdc: number) => ({ type: "bridge_to_base" as const, usdc, reason: "" });

    it("accepts a large bridge with short runway, enough USDC and HBAR for the fee", () => {
      expect(check(bridge(400), rich())).toEqual({ ok: true });
    });

    it("rejects a fee share above 3% counting the Hedera gas, and says the minimum amount", () => {
      // 3.07 USD native + 1 HBAR gas (0.05 USD) = 3.12 USD fixed.
      expect(reason(check(bridge(10), rich()))).toMatch(/fee 61\.3 HBAR \+ ~1 HBAR gas \(~3\.12 USD\) \+ 0\.5% is 31\.7% of 10 USDC, max 3% \(minimum ~124\.8 USDC\); allowed now for 124\.80 to 500\.00 USDC/);
      expect(reason(check(bridge(400), rich({ fees: fees({ bridge_to_base: 200 }), hedera: { hbar: 500, usdc: 500 } })))).toMatch(/max 3%/);
    });

    it("allows at most one bridge per UTC day", () => {
      expect(reason(check(bridge(400), rich({ counters: { swapsToday: 0, bridgesToday: 1, lastStakeAt: null } })))).toMatch(/1 bridge today, max 1 per UTC day/);
    });

    it("mentions in-flight USDC when the runway is long enough", () => {
      expect(reason(check(bridge(400), rich({ baseRunwayDays: 5, bridgeInFlightUsdc: 398 })))).toMatch(/Base runway 5 days \(counting 398 USDC in flight\) >= 3 days/);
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

  describe("buy_compute_credits", () => {
    const buy = (usd: number) => ({ type: "buy_compute_credits" as const, usd, reason: "" });
    const tee = (over: Parameters<typeof state>[0] = {}) =>
      state({ base: { usdc: 10, eth: null }, compute: { credits: 3_000_000, costPerHour: 41_666, runwayDays: 3 }, ...over });

    it("accepts a buy within the limits", () => {
      expect(check(buy(2), tee())).toEqual({ ok: true });
    });

    it("caps the buy size", () => {
      expect(reason(check(buy(6), tee()))).toMatch(/6 USD exceeds max 5 USD/);
    });

    it("allows one buy per UTC day", () => {
      expect(reason(check(buy(2), tee({ counters: { swapsToday: 0, bridgesToday: 0, creditBuysToday: 1, lastStakeAt: null, lastAaveSupplyAt: null, lastAaveWithdrawAt: null, lastEthSwapAt: null } })))).toMatch(/1 credit buy today, max 1/);
    });

    it("buys only when runway is short", () => {
      expect(reason(check(buy(2), tee({ compute: { credits: 1e7, costPerHour: 41_666, runwayDays: 10 } })))).toMatch(/runway 10 days >= 7 days/);
    });

    it("rejects when compute runway is unknown", () => {
      expect(reason(check(buy(2), tee({ compute: null })))).toMatch(/compute runway unknown/);
      expect(reason(check(buy(2), tee({ compute: { credits: 0, costPerHour: 0, runwayDays: null } })))).toMatch(/compute runway unknown/);
    });

    it("keeps USDC on Base after the buy", () => {
      expect(reason(check(buy(2.5), tee({ base: { usdc: 3, eth: null } })))).toMatch(/exceeds the 2 USD allowed now \(Base USDC 3\.00 - \$1\.00 floor/);
      expect(reason(check(buy(2), tee({ base: null })))).toMatch(/Base USDC balance unknown/);
    });

    it("rejects a bad amount or one below the endpoint minimum", () => {
      expect(check(buy(0), tee()).ok).toBe(false);
      expect(check(buy(Number.NaN), tee()).ok).toBe(false);
      expect(reason(check(buy(0.001), tee()))).toMatch(/minimum 0\.005 USD/);
    });
  });
});

describe("allowedCreditBuyUsd", () => {
  const tee = (over: Parameters<typeof state>[0] = {}) =>
    state({ base: { usdc: 1.1, eth: null }, compute: { credits: 3_000_000, costPerHour: 56_000, runwayDays: 2.2 }, ...over });
  const counters = (creditBuysToday: number) => ({ ...state().counters, creditBuysToday });

  it("allows what the Base floor leaves", () => {
    expect(allowedCreditBuyUsd(tee())).toMatchObject({ maxUsd: 0.1 });
    expect(allowedCreditBuyUsd(tee({ base: { usdc: 50, eth: null } }))).toMatchObject({ maxUsd: 5 });
  });

  it("is not allowed with enough runway, after a buy today, or with dust above the floor", () => {
    expect(allowedCreditBuyUsd(tee({ compute: { credits: 1e7, costPerHour: 41_666, runwayDays: 7 } }))).toHaveProperty("reason", expect.stringMatching(/runway 7 days >= 7/));
    expect(allowedCreditBuyUsd(tee({ counters: counters(1) }))).toHaveProperty("reason", expect.stringMatching(/credit buy today/));
    expect(allowedCreditBuyUsd(tee({ base: { usdc: 1.003, eth: null } }))).toHaveProperty("reason");
  });

  it("is not allowed with unknown compute or Base balance", () => {
    expect(allowedCreditBuyUsd(tee({ compute: null }))).toHaveProperty("reason", "compute runway unknown");
    expect(allowedCreditBuyUsd(tee({ base: null }))).toHaveProperty("reason", "Base USDC balance unknown");
  });

  it("the tee state text states the maximum, or why no buy is allowed", () => {
    expect(stateText(tee(), DEFAULT_LIMITS, true)).toContain("below the 7-day threshold: buy credits now, up to $0.10 (Base USDC 1.10 - $1.00 floor, max $5 per buy)");
    expect(stateText(tee({ counters: counters(1) }), DEFAULT_LIMITS, true)).toContain("credit buy not allowed now: 1 credit buy today");
  });

  it("the guard rejects above the allowed amount and accepts it", () => {
    const buy = (usd: number) => ({ type: "buy_compute_credits" as const, usd, reason: "" });
    expect(reason(check(buy(5), tee()))).toMatch(/exceeds the 0\.1 USD allowed now/);
    expect(check(buy(0.1), tee())).toEqual({ ok: true });
  });
});

describe("swap and bridge allowances", () => {
  // Mainnet first cycle: 25.4276 HBAR, no USDC, swap fee 0.408 HBAR, Base runway 156 days.
  const live = (over: Parameters<typeof state>[0] = {}) =>
    state({ hedera: { hbar: 25.4276, usdc: 0 }, fees: fees({ swap_hbar_to_usdc: 0.408 }), baseRunwayDays: 156, ...over });

  it("live case: HBAR -> USDC is not worth it, the bridge is not needed", () => {
    expect(allowedSwapHbarToUsdc(live())).toEqual({ reason: "fee share 2.04% > 2% even at the full 20.01 HBAR spendable", verdict: "not worth it" });
    expect(allowedBridgeToBase(live())).toEqual({ reason: "Base runway 156 days >= 3 days", verdict: "not needed" });
    expect(reason(check({ type: "swap_hbar_to_usdc", hbar: 20, reason: "" }, live()))).toBe("fee share 2.04% > 2% even at the full 20.01 HBAR spendable");
  });

  it("states the HBAR -> USDC range when allowed and the guard accepts exactly it", () => {
    const s = live({ hedera: { hbar: 40, usdc: 0 } });
    expect(allowedSwapHbarToUsdc(s)).toMatchObject({ min: 20.4, max: 34.59 });
    expect(check({ type: "swap_hbar_to_usdc", hbar: 20.4, reason: "" }, s)).toEqual({ ok: true });
    expect(check({ type: "swap_hbar_to_usdc", hbar: 34.59, reason: "" }, s)).toEqual({ ok: true });
    expect(reason(check({ type: "swap_hbar_to_usdc", hbar: 20, reason: "" }, s))).toMatch(/is 2\.04% of the 20 HBAR swap, max 2%; allowed now for 20\.40 to 34\.59 HBAR \(fee ~0\.408 HBAR/);
    expect(reason(check({ type: "swap_hbar_to_usdc", hbar: 35, reason: "" }, s))).toMatch(/would leave 4\.59 HBAR after the fee, reserve is 5 HBAR; allowed now for 20\.40 to 34\.59 HBAR/);
    expect(allowedSwapHbarToUsdc(state({ hedera: { hbar: 1000, usdc: 0 } }))).toMatchObject({ min: 17.5, max: 400 });
  });

  it("USDC -> HBAR: fee share range, and below the reserve only requires netting HBAR", () => {
    expect(allowedSwapUsdcToHbar(state())).toMatchObject({ min: 0.88, max: 20 });
    const low = state({ hedera: { hbar: 3, usdc: 30 }, fees: fees({ swap_usdc_to_hbar: 2.66 }) });
    const a = allowedSwapUsdcToHbar(low);
    expect(a).toMatchObject({ min: 0.14, max: 20, basis: expect.stringMatching(/below the 5 HBAR reserve/) });
    expect(check({ type: "swap_usdc_to_hbar", usdc: 0.14, reason: "" }, low)).toEqual({ ok: true });
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 0.13, reason: "" }, low))).toMatch(/would receive ~2\.6 HBAR for a fee of ~2\.66 HBAR; allowed now for 0\.14 to 20\.00 USDC/);
    expect(allowedSwapUsdcToHbar(state({ hedera: { hbar: 100, usdc: 0 } }))).toEqual({ reason: "no USDC on Hedera", verdict: "not allowed" });
  });

  it("is not allowed with an unknown price or after the daily swap count", () => {
    const noPx = state({ prices: { chainlinkHbarUsd: null, chainlinkUpdatedAt: null, saucerHbarUsd: 0.05, deviation: null } });
    expect(allowedSwapHbarToUsdc(noPx)).toHaveProperty("reason", "no fresh Chainlink HBAR/USD price");
    expect(allowedSwapUsdcToHbar(noPx)).toHaveProperty("reason", "no fresh Chainlink HBAR/USD price");
    const busy = state({ counters: { swapsToday: 4, bridgesToday: 0, creditBuysToday: 0, lastStakeAt: null, lastAaveSupplyAt: null, lastAaveWithdrawAt: null, lastEthSwapAt: null } });
    expect(allowedSwapHbarToUsdc(busy)).toHaveProperty("reason", "4 swaps today, max 4");
  });

  it("bridge: range from the native fee, not worth it when Hedera USDC is below the minimum", () => {
    const rich = state({ hedera: { hbar: 200, usdc: 500 }, baseRunwayDays: 1 });
    expect(allowedBridgeToBase(rich)).toMatchObject({ min: 124.8, max: 500 });
    const poor = state({ hedera: { hbar: 200, usdc: 100 }, baseRunwayDays: 1 });
    expect(allowedBridgeToBase(poor)).toMatchObject({ verdict: "not worth it", reason: expect.stringMatching(/3\.6% of the full 100 USDC on Hedera, max 3% \(minimum ~124\.8 USDC\)/) });
  });

  it("the mainnet state text has one line per action and no minimum amount phrasing", () => {
    const text = stateText(live());
    expect(text).toContain("Swap HBAR->USDC: not worth it now: fee share 2.04% > 2% even at the full 20.01 HBAR spendable");
    expect(text).toContain("Swap USDC->HBAR: not allowed now: no USDC on Hedera");
    expect(text).toContain("Bridge to Base: not needed now: Base runway 156 days >= 3 days");
    expect(text).toContain("Bridge Hedera->Base native fee (quoted 2026-12-04T12:00:00.000Z): 61.3 HBAR, plus gas and 0.5% of the amount");
    expect(text).not.toMatch(/needs at least/);
    expect(stateText(state({ hedera: { hbar: 40, usdc: 0 } }))).toMatch(/^Swap HBAR->USDC: allowed now for 17\.50 to 34\.65 HBAR \(fee ~0\.35 HBAR ≤ 2%, reserve 5 HBAR, max \$20 per swap\)$/m);
    expect(systemPrompt(DEFAULT_LIMITS)).toContain("Only call a swap, bridge, Aave or liquidity tool when the state says it is allowed now, with an amount inside the stated range; otherwise do not consider it.");
  });
});

describe("Base DeFi and LP allowances", () => {
  const counters = (over: Partial<ReturnType<typeof state>["counters"]> = {}) => ({ ...state().counters, ...over });
  const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString();
  const verdict = (a: ReturnType<typeof allowedLpAdd>) => ("reason" in a ? `${a.verdict}: ${a.reason}` : "");

  it("floor is $2", () => {
    expect(BASE_USDC_FLOOR_USD).toBe(2);
  });

  it("deposit = min(50, wallet - max(30d spend, 2 + 2))", () => {
    const a = allowedAaveDeposit(state({ base: { usdc: 40, eth: 0.001 }, baseSpendPerDayUsd: 0.1, aave: aave() }));
    expect(a).toMatchObject({ max: 36 });
    expect(allowedAaveDeposit(state({ base: { usdc: 200, eth: 0.001 }, baseSpendPerDayUsd: 0.1, aave: aave() }))).toMatchObject({ max: 50 });
  });

  it("no spend: deposit room = wallet - (floor + buffer)", () => {
    expect(allowedAaveDeposit(state({ base: { usdc: 20, eth: 0.001 }, baseSpendPerDayUsd: 0, aave: aave() }))).toMatchObject({ max: 16 });
    expect(verdict(allowedAaveDeposit(state({ base: { usdc: 4, eth: 0.001 }, baseSpendPerDayUsd: 0, aave: aave() })))).toMatch(/^not needed: /);
  });

  it("deposit below break-even is not worth it", () => {
    // 0.02 USD round trip at 2.9% APR over 30 days breaks even at ~8.39 USD.
    const ok = allowedAaveDeposit(state({ base: { usdc: 20, eth: 0.001 }, baseSpendPerDayUsd: 0, aave: aave() }));
    expect(ok).toMatchObject({ min: 8.4 });
    expect(verdict(allowedAaveDeposit(state({ base: { usdc: 10, eth: 0.001 }, baseSpendPerDayUsd: 0, aave: aave() })))).toMatch(/^not worth it: /);
  });

  it("one deposit per 24h", () => {
    const s = (h: number) => state({ base: { usdc: 20, eth: 0.001 }, aave: aave(), baseSpendPerDayUsd: 0, counters: counters({ lastAaveSupplyAt: hoursAgo(h) }) });
    expect(verdict(allowedAaveDeposit(s(23)))).toMatch(/^not allowed: .*24 h/);
    expect(allowedAaveDeposit(s(25))).toMatchObject({ max: 16 });
  });

  it("paused/frozen reserve blocks deposit", () => {
    const s = (flags: { active: boolean; frozen: boolean; paused: boolean }) => state({ base: { usdc: 20, eth: 0.001 }, baseSpendPerDayUsd: 0, aave: aave({ flags }) });
    expect(verdict(allowedAaveDeposit(s({ active: true, frozen: false, paused: true })))).toMatch(/not allowed: .*paused/);
    expect(verdict(allowedAaveDeposit(s({ active: true, frozen: true, paused: false })))).toMatch(/not allowed: .*frozen/);
    expect(verdict(allowedAaveDeposit(s({ active: false, frozen: false, paused: false })))).toMatch(/not allowed: .*not active/);
  });

  it("withdraw only below 20d, back to 30d, capped by aToken", () => {
    // spend 0.5/day: 20 d = 10, 30 d = 15 (above the 4 USD floor + buffer, so the target is 15).
    const s = (usdc: number, valueUsd = 50, h?: number) =>
      state({ base: { usdc, eth: 0.001 }, baseSpendPerDayUsd: 0.5, aave: aave({ valueUsd }), counters: counters({ lastAaveWithdrawAt: h === undefined ? null : hoursAgo(h) }) });
    expect(verdict(allowedAaveWithdraw(s(11)))).toMatch(/^not needed: /);
    expect(allowedAaveWithdraw(s(8))).toMatchObject({ min: 0.01, max: 7 });
    expect(allowedAaveWithdraw(s(8, 3))).toMatchObject({ max: 3 });
    expect(verdict(allowedAaveWithdraw(s(8, 0)))).toMatch(/nothing supplied/);
    expect(verdict(allowedAaveWithdraw(s(8, 50, 23)))).toMatch(/^not allowed: .*24 h/);
    expect(allowedAaveWithdraw(s(8, 50, 25))).toMatchObject({ max: 7 });
    // No spend: below the 2 USD floor, back to floor + buffer.
    expect(allowedAaveWithdraw(state({ base: { usdc: 1, eth: 0.001 }, baseSpendPerDayUsd: 0, aave: aave() }))).toMatchObject({ max: 3 });
    expect(verdict(allowedAaveWithdraw(state({ base: { usdc: 2, eth: 0.001 }, baseSpendPerDayUsd: 0, aave: aave() })))).toMatch(/^not needed: /);
  });

  it("small spend: deposit and withdraw keep floor + buffer on Base", () => {
    expect(AAVE_BUFFER_USD).toBe(2);
    // spend 0.01/day: 30 d = 0.3, below the 2 USD floor.
    const dep = allowedAaveDeposit(state({ base: { usdc: 20, eth: 0.001 }, baseSpendPerDayUsd: 0.01, aave: aave() }));
    expect(dep).toMatchObject({ max: 16 });
    expect(verdict(allowedAaveWithdraw(state({ base: { usdc: 3.95, eth: 0.001 }, baseSpendPerDayUsd: 0.01, aave: aave() })))).toMatch(/^not needed: /);
    expect(allowedAaveWithdraw(state({ base: { usdc: 1.9, eth: 0.001 }, baseSpendPerDayUsd: 0.01, aave: aave() }))).toMatchObject({ max: 2.1 });
  });

  it("the guard enforces the Aave ranges with the allowance in the message", () => {
    const s = state({ base: { usdc: 40, eth: 0.001 }, baseSpendPerDayUsd: 0.1, aave: aave() });
    expect(check({ type: "aave_supply", usd: 36, reason: "" }, s)).toEqual({ ok: true });
    expect(reason(check({ type: "aave_supply", usd: 37, reason: "" }, s))).toMatch(/; allowed now for 8\.40 to 36\.00 USD/);
    expect(reason(check({ type: "aave_supply", usd: 0, reason: "" }, s))).toMatch(/positive/);
    const w = state({ base: { usdc: 8, eth: 0.001 }, baseSpendPerDayUsd: 0.5, aave: aave({ valueUsd: 50 }) });
    expect(check({ type: "aave_withdraw", usd: 7, reason: "" }, w)).toEqual({ ok: true });
    expect(reason(check({ type: "aave_withdraw", usd: 8, reason: "" }, w))).toMatch(/; allowed now for 0\.01 to 7\.00 USD/);
  });

  it("eth swap: not needed at $0.30 ETH, allowed 0.10..1 at $0.20, once per 24h", () => {
    expect(verdict(allowedEthSwap(state({ base: { usdc: 5, eth: 0.0001 } })))).toMatch(/^not needed: /);
    const low = (h?: number, usdc = 5) => state({ base: { usdc, eth: 0.2 / 3000 }, counters: counters({ lastEthSwapAt: h === undefined ? null : hoursAgo(h) }) });
    expect(allowedEthSwap(low())).toMatchObject({ min: 0.1, max: 1 });
    expect(allowedEthSwap(low(undefined, 0.5))).toMatchObject({ min: 0.1, max: 0.5 });
    expect(verdict(allowedEthSwap(low(23)))).toMatch(/^not allowed: .*24 h/);
    expect(allowedEthSwap(low(25))).toMatchObject({ max: 1 });
    expect(check({ type: "swap_usdc_to_eth", usd: 1, reason: "" }, low())).toEqual({ ok: true });
    expect(reason(check({ type: "swap_usdc_to_eth", usd: 2, reason: "" }, low()))).toMatch(/; allowed now for 0\.10 to 1\.00 USD/);
  });

  it("no ETH for gas blocks Aave and the eth swap", () => {
    const s = state({ base: { usdc: 10, eth: 0 }, baseSpendPerDayUsd: 0.2, aave: aave({ valueUsd: 50 }) });
    expect(verdict(allowedAaveDeposit({ ...s, base: { usdc: 40, eth: 0 }, baseSpendPerDayUsd: 0 }))).toMatch(/^not allowed: no ETH for gas/);
    expect(verdict(allowedAaveWithdraw(s))).toMatch(/^not allowed: no ETH for gas/);
    expect(verdict(allowedEthSwap(s))).toMatch(/^not allowed: no ETH for gas/);
    expect(reason(check({ type: "aave_withdraw", usd: 1, reason: "" }, s))).toMatch(/no ETH for gas/);
  });

  it("null aave/ethUsd read blocks the Base actions", () => {
    const s = state({ base: { usdc: 40, eth: 0.001 }, baseSpendPerDayUsd: 0, aave: null });
    expect(verdict(allowedAaveDeposit(s))).toMatch(/^not allowed: /);
    expect(verdict(allowedAaveWithdraw(s))).toMatch(/^not allowed: /);
    const noPx = state({ base: { usdc: 5, eth: 0 }, ethUsd: null, aave: aave() });
    expect(verdict(allowedAaveDeposit(noPx))).toMatch(/^not allowed: .*ETH\/USD/);
    expect(verdict(allowedAaveWithdraw(noPx))).toMatch(/^not allowed: .*ETH\/USD/);
    expect(verdict(allowedEthSwap(noPx))).toMatch(/^not allowed: .*ETH\/USD/);
    expect(verdict(allowedEthSwap(state({ base: { usdc: 5, eth: 0 }, baseGas: null })))).toMatch(/^not allowed: .*gas/);
    expect(check({ type: "aave_supply", usd: 10, reason: "" }, s).ok).toBe(false);
  });

  it("Base gas price above the max blocks the Base actions", () => {
    const s = state({ base: { usdc: 20, eth: 0 }, baseSpendPerDayUsd: 0, aave: aave(), baseGas: { gasPriceGwei: 0.06, aaveRoundTripUsd: 0.02, ethSwapUsd: 0.01 } });
    expect(verdict(allowedAaveDeposit(s))).toMatch(/gwei/);
    expect(verdict(allowedEthSwap(s))).toMatch(/gwei/);
  });

  it("LP add is not worth it at Rhizo scale", () => {
    // 1.5 + 1.6 HBAR round trip = 0.155 USD; 2x that over 30 days at 5.6% on both sides needs ~33.7 USDC.
    const a = allowedLpAdd(state({ hedera: { hbar: 100, usdc: 30 }, lp: lp() }));
    expect(verdict(a)).toMatch(/^not worth it: /);
    expect(verdict(allowedLpAdd(state({ hedera: { hbar: 5000, usdc: 1000 }, lp: lp() })))).toMatch(/^not worth it: /);
    expect(reason(check({ type: "saucerswap_add_liquidity", usd: 1, reason: "" }))).toMatch(/not worth it|LP/);
  });

  it("LP add range when the position would be large enough", () => {
    const l = { ...DEFAULT_LIMITS, lpMaxUsd: 100 };
    const s = state({ hedera: { hbar: 5000, usdc: 1000 }, lp: lp() });
    expect(allowedLpAdd(s, l)).toMatchObject({ min: 33.68, max: 100 });
    expect(checkAction({ type: "saucerswap_add_liquidity", usd: 50, reason: "" }, s, l, NOW)).toEqual({ ok: true });
    // HBAR above the reserve after gas caps the USDC side: (20 - 1.5 - 5) HBAR * 0.05 = 0.675.
    expect(allowedLpAdd(state({ hedera: { hbar: 20, usdc: 1000 }, lp: lp() }), l)).toMatchObject({ verdict: "not worth it" });
    expect(verdict(allowedLpAdd(state({ hedera: { hbar: 5000, usdc: 1 }, lp: lp() }), l))).toMatch(/^not allowed: .*1 USDC reserve/);
    expect(verdict(allowedLpAdd(state({ hedera: { hbar: 5000, usdc: 1000 }, lp: lp({ pairHbarUsd: 0.06 }) }), l))).toMatch(/^not allowed: .*deviates/);
    expect(verdict(allowedLpAdd(state({ lp: null }), l))).toMatch(/^not allowed: /);
  });

  it("LP remove allows 0 < share <= 1 only with a position", () => {
    expect(verdict(allowedLpRemove(state({ lp: lp() })))).toMatch(/no LP position/);
    expect(verdict(allowedLpRemove(state({ lp: null })))).toMatch(/^not allowed: /);
    const held = state({ lp: lp({ lpAtomic: "12345", usdc: 2, hbar: 40, valueUsd: 4, basisUsd: 4, associated: true }) });
    expect(allowedLpRemove(held)).toMatchObject({ min: 0.01, max: 1 });
    const rm = (share: number) => check({ type: "saucerswap_remove_liquidity", share, reason: "" }, held);
    expect(rm(0.5)).toEqual({ ok: true });
    expect(rm(1)).toEqual({ ok: true });
    expect(rm(0).ok).toBe(false);
    expect(reason(rm(1.1))).toMatch(/; allowed now for 0\.01 to 1\.00 share/);
    expect(check({ type: "saucerswap_remove_liquidity", share: 0.5, reason: "" }, state({ lp: lp() })).ok).toBe(false);
  });

  it("TEE tools = stake, credits, aave_supply, aave_withdraw, swap_usdc_to_eth, hold; no LP", () => {
    expect(TEE_TOOL_DEFS.map((t) => t.name)).toEqual(["stake_hbar", "buy_compute_credits", "aave_supply", "aave_withdraw", "swap_usdc_to_eth", "hold"]);
    expect(TOOL_DEFS.map((t) => t.name)).toEqual(expect.arrayContaining(["aave_supply", "aave_withdraw", "swap_usdc_to_eth", "saucerswap_add_liquidity", "saucerswap_remove_liquidity"]));
    expect(STAKING_TOOL_DEFS.map((t) => t.name)).toEqual(["stake_hbar", "hold"]);
  });
});

describe("Base DeFi and LP state text and prompts", () => {
  const defi = (over: Parameters<typeof state>[0] = {}) => state({ base: { usdc: 40, eth: 0.001 }, baseSpendPerDayUsd: 0.1, aave: aave(), lp: lp(), ...over });

  it("mainnet state text shows Aave, Base ETH and LP lines with their allowances", () => {
    const text = stateText(defi());
    expect(text).toContain("Aave v3 (Base): principal $20, value $20.1, earned $0.1, APR 2.9%");
    expect(text).toMatch(/^Aave deposit: allowed now for 8\.40 to 36\.00 USD/m);
    expect(text).toMatch(/^Aave withdraw: not needed now: /m);
    expect(text).toMatch(/^Base ETH for gas: not needed now: Base ETH worth \$3 >= \$0\.25$/m);
    expect(text).toContain("SaucerSwap V1 LP: no position");
    expect(text).toMatch(/^LP add: not worth it now: /m);
    expect(text).toMatch(/^LP remove: not allowed now: no LP position$/m);
    expect(text).toMatch(/Base gas 0\.006 gwei: Aave round trip ~\$0\.02, ETH swap ~\$0\.01/);
  });

  it("mainnet state text shows a held LP position and unknown reads", () => {
    const held = stateText(defi({ lp: lp({ lpAtomic: "12345", usdc: 2, hbar: 40, valueUsd: 4, basisUsd: 3.9, associated: true }) }));
    expect(held).toContain("SaucerSwap V1 LP: 2 USDC + 40 HBAR (~$4, basis $3.9)");
    const unknown = stateText(defi({ aave: null, lp: null }));
    expect(unknown).toContain("Aave v3 (Base): unknown");
    expect(unknown).toContain("SaucerSwap V1 LP: unknown");
    expect(unknown).toMatch(/^Aave deposit: not allowed now: Aave reserve unknown$/m);
  });

  it("tee state text has the Aave and Base ETH lines and no LP", () => {
    const text = stateText(defi(), DEFAULT_LIMITS, true);
    expect(text).toContain("Aave v3 (Base): principal $20");
    expect(text).toMatch(/^Aave deposit: /m);
    expect(text).toMatch(/^Aave withdraw: /m);
    expect(text).toMatch(/^Base ETH for gas: /m);
    expect(text).not.toMatch(/LP/);
  });

  it("system prompts state the Base DeFi rules and the automatic upkeep", () => {
    const upkeep = "below $2 Base USDC the system withdraws from Aave back to the aave_supply level, it also withdraws on demand what a paid request needs, and below $0.10 of ETH it buys ETH, without you";
    const main = systemPrompt(DEFAULT_LIMITS);
    expect(main).toContain(upkeep);
    expect(main).toMatch(/aave_supply.*at least \$4 stays: the \$2 floor \+ \$2 buffer/);
    expect(main).toMatch(/aave_withdraw.*back up to 30 days \(at least \$4\)/);
    expect(main).toMatch(/aave_supply.*at most \$50 per deposit/);
    expect(main).toMatch(/swap_usdc_to_eth.*less than \$0\.25.*at most \$1/);
    expect(main).toMatch(/saucerswap_add_liquidity.*at most \$20/);
    const tee = systemPrompt(DEFAULT_LIMITS, 1, "tee");
    expect(tee).toContain(upkeep);
    expect(tee).toContain("There are no Hedera swaps and no bridge");
    expect(tee).toMatch(/aave_supply/);
    expect(tee).not.toMatch(/saucerswap|liquidity/);
  });
});
